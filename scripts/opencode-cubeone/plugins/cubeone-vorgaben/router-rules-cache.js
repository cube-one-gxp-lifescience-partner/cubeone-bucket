import { createHmac, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { validateRouterRules } from './router-rules.js';

const HOUR = 60 * 60 * 1000;
const KEY_PREFIX = 'router-rules/v5/';
const SUBJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{21,79}$/;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = () => { throw new Error('Router rules unavailable'); };

// Pending I/O retains only this cell; clearing it detaches callbacks from the cache instance.
const observeSettlement = (operation, cell) => {
  void operation.then((value) => cell.callback?.(true, value), () => cell.callback?.(false));
};

/**
 * Keep one complete authenticated snapshot per credential and subject. Startup reads storage and
 * attempts a download unless another instance sharing attemptState has an active or recent attempt.
 * Downloads start at least one hour apart per identity within a shared attemptState.
 * Instances using the same Map share the throttle and do not overlap downloads for that identity.
 * Waiters reread the authenticated snapshot after a shared attempt is successfully stored. A failed
 * peer read may retry on getSnapshot, no more often than ioTimeoutMs and never while an earlier read is
 * still running. Waiters and pending read callbacks detach on disposal or invalidation. An attempt
 * remains in flight until its loader and any issued write actually settle, even after a timeout or
 * disposal; an uncooperative loader or storage operation can therefore block future downloads indefinitely.
 * getSnapshot checks the credentials every time and invalidates this instance if they change or become unavailable.
 * The first getSnapshot waits for the bounded initial storage read, not the download, and then
 * rechecks credentials. Consumers must await it immediately before use and fail closed on null rules.
 *
 * The examined OpenCode v2.4.3 SQLite backend uses a single statement for each get or set; that
 * atomicity is not promised by the general storage API. A later set from a slower download can
 * overwrite a newer Router result: neither global freshness nor ordering can be guaranteed without
 * Router revisions or coordination. A timed-out set may still complete after the timeout or disposal.
 * MACs do not prevent rollback or deletion and do not encrypt rule contents. Legacy v3/v4 keys are
 * neither read nor deleted. Valid Router sets can be large; storage materializes JSON and validation,
 * authentication, and defensive copies can require substantially more memory than the ruleset.
 *
 * @param {Object} options - Injected dependencies.
 * @param {Function} options.credentials - Capture credential and subject.
 * @param {Function} options.load - Load the complete set using the captured snapshot.
 * @param {Function} [options.validateRules] - Shared synchronous validator; override only in tests.
 * @param {Object} options.storage - JSON get/set operations.
 * @param {Function} [options.monotonicNow] - Monotonic milliseconds; defaults to performance.now().
 * @param {Map} [options.attemptState] - Shared, cache-owned Map keyed by HMAC identity digest.
 * Instances sharing it must use the same monotonic clock; it is not an interprocess lock.
 * @param {Function} options.setTimeout - Timer scheduler.
 * @param {Function} options.clearTimeout - Timer cancellation.
 * @param {number} [options.ioTimeoutMs=2000] - Deadline per storage or credential operation.
 * @returns {Object} Async getSnapshot, refresh and dispose methods.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Store a single authenticated snapshot per identity.
 */
export function createRouterRulesCache({
  credentials, load, validateRules = validateRouterRules, storage, setTimeout, clearTimeout,
  monotonicNow = () => performance.now(), attemptState = new Map(), ioTimeoutMs = 2000,
}) {
  if (typeof credentials !== 'function' || typeof load !== 'function'
    || typeof validateRules !== 'function' || typeof storage?.get !== 'function'
    || typeof storage?.set !== 'function' || typeof monotonicNow !== 'function'
    || !(attemptState instanceof Map) || typeof setTimeout !== 'function' || typeof clearTimeout !== 'function'
    || !Number.isSafeInteger(ioTimeoutMs) || ioTimeoutMs < 1 || ioTimeoutMs > 60000) fail();

  const controller = new AbortController();
  let currentRules = null;
  let status = 'loading';
  let stopped = false;
  let timer;
  let pending;
  let lastAttempt;
  let unwatchSchedule;
  let unwatchFollow;
  let followedAttempt;
  let followedScope;
  let followComplete = false;
  let followPending;
  let followIO;
  let followReadCell;
  let nextFollowRead = 0;
  let identity;
  let invalidated = false;
  const deadlines = new Set();
  let finishInitialRead;
  const initialRead = new Promise((resolve) => { finishInitialRead = resolve; });
  // Settles when the first refresh has ended, whether the download worked or not.
  let finishFirstAttempt;
  const firstAttempt = new Promise((resolve) => { finishFirstAttempt = resolve; });

  const snapshot = () => ({ rules: currentRules === null ? null : structuredClone(currentRules), status });
  const unsubscribe = () => {
    unwatchFollow?.();
    unwatchSchedule?.();
    unwatchFollow = undefined;
    unwatchSchedule = undefined;
    if (followReadCell) followReadCell.callback = undefined;
    followReadCell = undefined;
    followIO = undefined;
  };
  const invalidate = () => {
    currentRules = null;
    status = 'warning';
    invalidated = true;
    controller.abort();
    unsubscribe();
    finishInitialRead();
    finishFirstAttempt();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    for (const cancel of deadlines) cancel();
  };
  const deadline = (operation) => new Promise((resolve, reject) => {
    if (stopped) { reject(new Error('Router rules unavailable')); return; }
    let done = false;
    const cell = { callback: undefined };
    const finish = (callback, value) => {
      if (done) return;
      done = true;
      cell.callback = undefined;
      clearTimeout(timeout);
      deadlines.delete(cancel);
      callback(value);
    };
    const cancel = () => finish(reject, new Error('Router rules unavailable'));
    const timeout = setTimeout(cancel, ioTimeoutMs);
    deadlines.add(cancel);
    cell.callback = (success, value) => {
      if (success) finish(resolve, value);
      else cancel();
    };
    const result = Promise.resolve().then(() => {
      if (done || stopped || invalidated) fail();
      return operation();
    });
    observeSettlement(result, cell);
  });
  const capture = async () => {
    try {
      if (stopped || invalidated) fail();
      const supplied = await deadline(() => credentials({ signal: controller.signal }));
      if (stopped || invalidated || !record(supplied) || typeof supplied.token !== 'string'
        || !supplied.token || /[^\x21-\x7e]/.test(supplied.token)
        || typeof supplied.subject !== 'string' || !SUBJECT.test(supplied.subject)) fail();
      const captured = Object.freeze({ token: supplied.token, subject: supplied.subject });
      const scope = createHmac('sha256', captured.token)
        .update('cubeone-router-rules/v5\0').update(captured.subject).digest('hex');
      if (identity !== undefined && identity !== scope) fail();
      identity = scope;
      return captured;
    } catch {
      if (!stopped) invalidate();
      return fail();
    }
  };
  const validate = (value) => {
    const validated = validateRules(structuredClone(value));
    if (!Array.isArray(validated)) fail();
    return structuredClone(validated);
  };
  const signature = (secret, scope, rules) => createHmac('sha256', secret)
    .update('cubeone-router-rules-entry/v5\0')
    .update(JSON.stringify([scope, rules])).digest('hex');
  const readStored = async (key, secret, trackRead) => {
    const item = await deadline(() => {
      const operation = Promise.resolve(storage.get(key));
      if (trackRead) trackRead(operation);
      return operation;
    });
    if (item === undefined) return null;
    if (!record(item) || Object.keys(item).length !== 4 || item.version !== 5
      || item.identity !== identity || !Object.hasOwn(item, 'rules')
      || typeof item.mac !== 'string' || !/^[0-9a-f]{64}$/.test(item.mac)) fail();
    const rules = validate(item.rules);
    const expected = Buffer.from(signature(secret, identity, rules), 'hex');
    if (!timingSafeEqual(expected, Buffer.from(item.mac, 'hex'))) fail();
    return rules;
  };
  const watchAttempt = (attempt, callback) => {
    const notify = () => { attempt.waiters.delete(notify); callback(); };
    attempt.waiters.add(notify);
    return () => attempt.waiters.delete(notify);
  };
  const readFollowed = () => {
    const attempt = followedAttempt;
    const scope = followedScope;
    if (stopped || invalidated || !attempt || attempt.inFlight || !attempt.stored
      || followComplete || attemptState.get(scope) !== attempt) return undefined;
    if (followPending) return followPending;
    if (followIO || monotonicNow() < nextFollowRead) return undefined;
    nextFollowRead = monotonicNow() + ioTimeoutMs;
    const previousRules = currentRules;
    const pendingRead = (async () => {
      try {
        const captured = await capture();
        if (stopped || invalidated || identity !== scope) return;
        const cached = await readStored(`${KEY_PREFIX}${scope}`, captured.token, (operation) => {
          followIO = operation;
          const cell = { callback: () => {
            if (followIO === operation) {
              followIO = undefined;
              followReadCell = undefined;
            }
            cell.callback = undefined;
            if (followedAttempt !== attempt) void readFollowed();
          } };
          followReadCell = cell;
          observeSettlement(operation, cell);
        });
        if (stopped || invalidated) return;
        await capture();
        if (stopped || invalidated || identity !== scope || attemptState.get(scope) !== attempt
          || currentRules !== previousRules || cached === null) return;
        currentRules = cached;
        status = 'warning';
        followComplete = true;
      } catch {
        // Keep any previously validated rules if authentication or storage fails.
      }
    })();
    followPending = pendingRead;
    void pendingRead.then(() => {
      if (followPending === pendingRead) followPending = undefined;
      if (followedAttempt !== attempt) void readFollowed();
    });
    return pendingRead;
  };
  const followAttempt = (attempt, scope) => {
    if (followedAttempt === attempt) return;
    unwatchFollow?.();
    followedAttempt = attempt;
    followedScope = scope;
    followComplete = false;
    nextFollowRead = 0;
    if (attempt.inFlight) {
      unwatchFollow = watchAttempt(attempt, () => {
        unwatchFollow = undefined;
        void readFollowed();
      });
    } else {
      unwatchFollow = undefined;
      void readFollowed();
    }
  };
  const schedule = () => {
    if (stopped || invalidated) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    unwatchSchedule?.();
    unwatchSchedule = undefined;
    const attempt = attemptState.get(identity);
    const latest = attempt?.lastStarted ?? lastAttempt;
    const delay = Math.max(0, Math.ceil(HOUR - (monotonicNow() - latest)));
    if (delay === 0 && attempt?.inFlight) {
      unwatchSchedule = watchAttempt(attempt, () => {
        unwatchSchedule = undefined;
        schedule();
      });
      return;
    }
    timer = setTimeout(() => { timer = undefined; void refresh(); }, delay);
  };
  const refresh = () => {
    if (stopped || invalidated || pending) return;
    if (lastAttempt !== undefined && monotonicNow() - lastAttempt < HOUR) {
      if (timer === undefined) schedule();
      return;
    }
    lastAttempt = monotonicNow();
    pending = (async () => {
      try {
        const captured = await capture();
        if (stopped || invalidated) return;
        const key = `${KEY_PREFIX}${identity}`;
        try {
          const cached = await readStored(key, captured.token);
          if (stopped || invalidated) return;
          if (cached !== null && currentRules === null) currentRules = cached;
        } catch {
          // A failed or invalid read cannot replace a previously validated local snapshot.
        }
        if (stopped || invalidated) return;
        status = 'warning';
        finishInitialRead();
        const started = monotonicNow();
        if (!Number.isFinite(started) || started < 0) fail();
        const previous = attemptState.get(identity);
        if (previous && (previous.inFlight || started - previous.lastStarted < HOUR)) {
          lastAttempt = previous.lastStarted;
          followAttempt(previous, identity);
          return;
        }
        const attempt = { lastStarted: started, inFlight: true, stored: false, waiters: new Set() };
        attemptState.set(identity, attempt);
        lastAttempt = started;
        let writeFinished;
        try {
          const downloaded = await load(captured, { signal: controller.signal });
          if (stopped || invalidated) return;
          const rules = validate(downloaded);
          if (stopped || invalidated) return;
          currentRules = rules;
          const item = { version: 5, identity, rules, mac: signature(captured.token, identity, rules) };
          await deadline(() => {
            const write = Promise.resolve(storage.set(key, structuredClone(item)));
            writeFinished = write.then(() => true, () => false);
            return write;
          });
          if (!stopped && !invalidated) status = 'ready';
        } finally {
          // A deadline does not cancel storage I/O; keep the shared attempt locked until it settles.
          attempt.stored = writeFinished ? await writeFinished : false;
          attempt.inFlight = false;
          for (const notify of [...attempt.waiters]) {
            try { notify(); } catch { /* One waiter must not prevent notification of others. */ }
          }
        }
      } catch {
        if (!stopped) status = 'warning';
      } finally {
        finishInitialRead();
        finishFirstAttempt();
        pending = undefined;
        if (!stopped) schedule();
      }
    })();
  };
  // An invalidated instance never recovers; callers rebuild the cache when they see this status.
  const unavailable = () => ({ rules: null, status: 'warning' });
  const getSnapshot = async () => {
    try {
      await initialRead;
      await capture();
      if (stopped || invalidated) return unavailable();
      const peerRead = readFollowed();
      if (peerRead && currentRules === null) {
        await peerRead;
        await capture();
      }
      if (stopped || invalidated) return unavailable();
      return snapshot();
    } catch {
      return unavailable();
    }
  };

  void refresh();
  return {
    getSnapshot,
    refresh,
    firstAttempt: () => firstAttempt,
    isInvalidated: () => invalidated && !stopped,
    dispose() {
      stopped = true;
      currentRules = null;
      controller.abort();
      unsubscribe();
      finishInitialRead();
      finishFirstAttempt();
      if (timer !== undefined) clearTimeout(timer);
      for (const cancel of deadlines) cancel();
      timer = undefined;
    },
  };
}
