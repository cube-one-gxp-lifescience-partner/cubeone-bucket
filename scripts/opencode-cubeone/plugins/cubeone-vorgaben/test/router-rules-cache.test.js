import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRouterRulesCache } from '../router-rules-cache.js';
import { validateRouterRules } from '../router-rules.js';

const HOUR = 3600000;
const token = 'synthetic-token';
const subject = 'subject_abcdefghijklmnopqrstuv';
const identity = createHmac('sha256', token).update('cubeone-router-rules/v5\0').update(subject).digest('hex');
const key = `router-rules/v5/${identity}`;
const rule = (name = 'alpha') => ({
  name, title: 'Policy', paths: [], content: null, optional: false,
  path: `/v1/rules/${name}.md`, markdown: '# Policy\nBody',
});
const sign = (scope, rules) => createHmac('sha256', token).update('cubeone-router-rules-entry/v5\0')
  .update(JSON.stringify([scope, rules])).digest('hex');
const entry = (rules = [rule()]) => ({ version: 5, identity, rules, mac: sign(identity, rules) });
const deferred = () => {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
};
const flush = async (count = 100) => {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
};
function fakeStorage(initial = []) {
  const values = new Map(initial.map(([name, value]) => [name, structuredClone(value)]));
  const reads = [];
  const writes = [];
  const state = { readError: false, writeError: false };
  return {
    values, reads, writes, state,
    async get(name) {
      reads.push(name);
      if (state.readError) throw Error('secret read error');
      return structuredClone(values.get(name));
    },
    async set(name, value) {
      writes.push([name, structuredClone(value)]);
      if (state.writeError) throw Error('secret write error');
      values.set(name, structuredClone(value));
    },
  };
}
function fixture({ storage = fakeStorage(), load = async () => [rule('new')], validateRules, attemptState } = {}) {
  let time = 10000;
  let nextTimer = 0;
  const timers = new Map();
  const state = { token, subject, missing: false, waiting: null };
  const store = createRouterRulesCache({
    storage, load, ...(validateRules ? { validateRules } : {}),
    ...(attemptState ? { attemptState } : {}), monotonicNow: () => time,
    credentials: async () => {
      if (state.waiting) return state.waiting.promise;
      if (state.missing) throw Error('secret credential error');
      return { token: state.token, subject: state.subject };
    },
    setTimeout(callback, delay) {
      nextTimer += 1;
      timers.set(nextTimer, { callback, due: time + delay });
      return nextTimer;
    },
    clearTimeout(timer) { timers.delete(timer); },
  });
  return {
    store, storage, state, timers,
    advance(ms) {
      time += ms;
      for (const [timerId, timer] of [...timers]) {
        if (timer.due <= time && timers.delete(timerId)) timer.callback();
      }
    },
  };
}

test('startup reads a stored snapshot and always starts a download', async () => {
  const waiting = deferred();
  let calls = 0;
  const storage = fakeStorage([[key, entry()]]);
  const f = fixture({ storage, load: () => { calls += 1; return waiting.promise; } });
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule()], status: 'warning' });
  waiting.resolve([rule('new')]);
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule('new')], status: 'ready' });
  assert.deepEqual(storage.values.get(key), entry([rule('new')]));
  assert.ok(!JSON.stringify(storage.writes).includes(token));
  assert.ok(!JSON.stringify(storage.writes).includes(subject));
  f.store.dispose();
});

test('first snapshots wait for delayed storage but not an offline download', async () => {
  const read = deferred();
  const download = deferred();
  const storage = fakeStorage([[key, entry()]]);
  let loads = 0;
  const f = fixture({ storage: { ...storage, get: async () => read.promise }, load: async () => {
    loads += 1;
    await download.promise;
    throw Error('offline');
  } });
  let settled = false;
  const first = f.store.getSnapshot().then((value) => { settled = true; return value; });
  const second = f.store.getSnapshot();
  await flush();
  assert.equal(settled, false);
  assert.equal(loads, 0);
  read.resolve(entry());
  await flush();
  assert.equal(loads, 1);
  assert.deepEqual(await first, { rules: [rule()], status: 'warning' });
  assert.deepEqual(await second, { rules: [rule()], status: 'warning' });
  download.resolve();
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule()], status: 'warning' });
  f.store.dispose();
});

test('identity is rechecked after the initial storage barrier', async () => {
  const read = deferred();
  const storage = fakeStorage([[key, entry()]]);
  const f = fixture({ storage: { ...storage, get: () => read.promise }, load: async () => {
    throw Error('offline');
  } });
  const first = f.store.getSnapshot();
  await flush();
  f.state.subject = 'other_subject_abcdefghijklmnop';
  read.resolve(entry());
  assert.deepEqual(await first, { rules: null, status: 'warning' });
  assert.equal(storage.writes.length, 0);
  f.store.dispose();
});

test('disposing while the initial read is pending releases snapshot waiters', async () => {
  const read = deferred();
  const storage = fakeStorage();
  const f = fixture({ storage: { ...storage, get: () => read.promise } });
  const first = f.store.getSnapshot();
  await flush();
  f.store.dispose();
  assert.deepEqual(await first, { rules: null, status: 'warning' });
  read.resolve(entry());
  await flush();
  assert.equal(storage.writes.length, 0);
  assert.equal(f.timers.size, 0);
});

test('offline persisted snapshot remains available indefinitely and retries no sooner than one hour', async () => {
  let calls = 0;
  const f = fixture({ storage: fakeStorage([[key, entry()]]),
    load: async () => { calls += 1; throw Error('offline'); } });
  await flush();
  f.advance(HOUR - 1);
  f.store.refresh();
  assert.equal(calls, 1);
  f.advance(1);
  await flush();
  for (let count = 0; count < 25; count += 1) { f.advance(HOUR); await flush(); }
  assert.equal(calls, 27);
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule()], status: 'warning' });
  assert.equal(f.storage.writes.length, 0);
  f.store.dispose();
});

test('empty and failed downloads fail closed until a complete empty result succeeds', async () => {
  let calls = 0;
  const f = fixture({ load: async () => { calls += 1; if (calls === 1) throw Error('offline'); return []; } });
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: null, status: 'warning' });
  f.advance(HOUR);
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [], status: 'ready' });
  assert.deepEqual(f.storage.values.get(key), entry([]));
  f.store.dispose();
});

test('an in-flight load is joined and the hour is measured from the actual load start', async () => {
  const gate = deferred();
  let calls = 0;
  const f = fixture({ load: () => { calls += 1; return gate.promise; } });
  await flush();
  f.advance(2 * HOUR);
  f.store.refresh();
  assert.equal(calls, 1);
  gate.resolve([rule()]);
  await flush();
  f.advance(0);
  await flush();
  assert.equal(calls, 2);
  f.store.dispose();
});

test('slow credentials do not shorten the interval between actual download starts', async () => {
  const gate = deferred();
  const timers = new Map();
  let clock = 0;
  let counter = 0;
  const store = createRouterRulesCache({
    credentials: () => gate.promise, load: async () => [], storage: fakeStorage(), monotonicNow: () => clock,
    setTimeout: (fn, delay) => { counter += 1; timers.set(counter, { fn, delay }); return counter; },
    clearTimeout: (number) => timers.delete(number),
  });
  await flush();
  clock = HOUR - 1;
  gate.resolve({ token, subject });
  await flush();
  assert.equal([...timers.values()].at(-1).delay, HOUR);
  store.dispose();
});

test('wall clock jumps do not change the monotonic retry interval', async () => {
  const original = Date.now;
  let wall = 100000;
  Date.now = () => wall;
  const timers = new Map();
  let sequence = 0;
  let defaultCalls = 0;
  let injectedCalls = 0;
  let store;
  let f;
  try {
    store = createRouterRulesCache({
      credentials: async () => ({ token, subject }), storage: fakeStorage(),
      load: async () => { defaultCalls += 1; return []; },
      setTimeout: (fn, delay) => { sequence += 1; timers.set(sequence, { fn, delay }); return sequence; },
      clearTimeout: (number) => timers.delete(number),
    });
    f = fixture({ load: async () => { injectedCalls += 1; return []; } });
    await flush();
    assert.equal(defaultCalls, 1);
    assert.equal(injectedCalls, 1);
    wall += 10 * HOUR;
    store.refresh();
    f.store.refresh();
    await flush();
    assert.equal(defaultCalls, 1);
    assert.equal(injectedCalls, 1);
    wall -= 30 * HOUR;
    f.advance(HOUR - 0.5);
    store.refresh();
    f.store.refresh();
    await flush();
    assert.equal(defaultCalls, 1);
    assert.equal(injectedCalls, 1);
    f.advance(0.75);
    await flush();
    assert.equal(injectedCalls, 2);
    assert.deepEqual(await f.store.getSnapshot(), { rules: [], status: 'ready' });
  } finally {
    store?.dispose();
    f?.store.dispose();
    Date.now = original;
  }
});

test('shared attempt state survives credential failure and source recreation', async () => {
  const attemptState = new Map();
  const storage = fakeStorage();
  let calls = 0;
  const load = async () => { calls += 1; return [rule()]; };
  const first = fixture({ storage, load, attemptState });
  await flush();
  assert.equal(calls, 1);
  first.state.missing = true;
  assert.deepEqual(await first.store.getSnapshot(), { rules: null, status: 'warning' });
  first.store.dispose();
  const second = fixture({ storage, load, attemptState });
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule()], status: 'warning' });
  assert.deepEqual([...attemptState.keys()], [identity]);
  assert.ok(!JSON.stringify([...attemptState]).includes(token));
  assert.ok(!JSON.stringify([...attemptState]).includes(subject));
  second.advance(HOUR - 1);
  await flush();
  assert.equal(calls, 1);
  second.advance(1);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule()], status: 'ready' });
  second.store.dispose();
});

test('simultaneous instances sharing state do not start overlapping downloads', async () => {
  const attemptState = new Map();
  const storage = fakeStorage();
  const slow = deferred();
  let calls = 0;
  const first = fixture({ attemptState, storage, load: () => { calls += 1; return slow.promise; } });
  const second = fixture({ attemptState, storage, load: async () => { calls += 1; return [rule('second')]; } });
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  second.advance(HOUR);
  await flush();
  assert.equal(calls, 1);
  slow.resolve([rule()]);
  await flush();
  second.advance(0);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('second')], status: 'ready' });
  first.store.dispose(); second.store.dispose();
});

test('waiting instance adopts an authenticated shared result before the hour', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  const write = deferred();
  let calls = 0;
  const first = fixture({ attemptState, storage: { ...shared, set: async (name, value) => {
    await write.promise;
    await shared.set(name, value);
  } }, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: shared,
    load: async () => { calls += 1; return [rule('unexpected')]; } });
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  download.resolve([rule('shared')]);
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  write.resolve();
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('shared')], status: 'warning' });
  assert.equal(calls, 1);
  first.store.dispose(); second.store.dispose();
});

test('a delayed initial read cannot miss a shared attempt that already completed', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  const initialRead = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  await flush();
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 1) return initialRead.promise;
    return shared.get(name);
  } }, load: async () => { calls += 1; return []; } });
  await flush();
  download.resolve([rule('shared')]);
  await flush();
  initialRead.resolve(undefined);
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('shared')], status: 'warning' });
  assert.equal(calls, 1);
  assert.equal(reads, 2);
  first.store.dispose(); second.store.dispose();
});

test('waiting instances do not adopt failed downloads, invalid rules or failed writes', async () => {
  for (const failure of ['load', 'invalid', 'write']) {
    const attemptState = new Map();
    const shared = fakeStorage();
    const gate = deferred();
    let calls = 0;
    if (failure === 'write') shared.state.writeError = true;
    const first = fixture({ attemptState, storage: shared, load: async () => {
      calls += 1;
      await gate.promise;
      if (failure === 'load') throw Error('offline');
      return failure === 'invalid' ? [{ ...rule(), markdown: 'invalid' }] : [rule()];
    } });
    const second = fixture({ attemptState, storage: shared, load: async () => { calls += 1; return []; } });
    await flush();
    gate.resolve();
    await flush();
    assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
    assert.equal(calls, 1);
    first.store.dispose(); second.store.dispose();
  }
});

test('waiting instance rechecks credentials after its authenticated read and ignores disposed instances', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  const read = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 2) return read.promise;
    return shared.get(name);
  } }, load: async () => { calls += 1; return []; } });
  const disposed = fixture({ attemptState, storage: shared, load: async () => { calls += 1; return []; } });
  await flush();
  disposed.store.dispose();
  download.resolve([rule('shared')]);
  await flush();
  assert.equal(reads, 2);
  second.state.subject = 'other_subject_abcdefghijklmnop';
  read.resolve(entry([rule('shared')]));
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  assert.deepEqual(await disposed.store.getSnapshot(), { rules: null, status: 'warning' });
  assert.equal(calls, 1);
  first.store.dispose(); second.store.dispose();
});

test('waiter rejects a tampered result returned after a successful shared write', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 2) return { ...entry([rule('shared')]), mac: '0'.repeat(64) };
    return shared.get(name);
  } }, load: async () => { calls += 1; return []; } });
  await flush();
  download.resolve([rule('shared')]);
  await flush();
  assert.equal(reads, 2);
  assert.equal(calls, 1);
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  first.store.dispose(); second.store.dispose();
});

test('a delayed peer read cannot overwrite a newer local attempt', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  const read = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 2) return read.promise;
    return shared.get(name);
  } }, load: async () => { calls += 1; return [rule('new')]; } });
  await flush();
  download.resolve([rule('old')]);
  await flush();
  assert.equal(reads, 2);
  second.advance(HOUR);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('new')], status: 'ready' });
  read.resolve(entry([rule('old')]));
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('new')], status: 'ready' });
  first.store.dispose(); second.store.dispose();
});

test('a timed-out outstanding shared write keeps the attempt locked until it really settles', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const write = deferred();
  let calls = 0;
  const first = fixture({ attemptState, storage: { ...shared, set: async (name, value) => {
    await write.promise;
    await shared.set(name, value);
  } }, load: async () => { calls += 1; return [rule('old')]; } });
  await flush();
  first.advance(2000);
  await flush();
  assert.deepEqual(await first.store.getSnapshot(), { rules: [rule('old')], status: 'warning' });
  first.store.dispose();
  const second = fixture({ attemptState, storage: shared,
    load: async () => { calls += 1; return [rule('new')]; } });
  await flush();
  second.advance(10 * HOUR);
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  write.resolve();
  await flush();
  second.advance(0);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('new')], status: 'ready' });
  second.store.dispose();
});

test('disposing a source does not release an unfinished shared download', async () => {
  const attemptState = new Map();
  const storage = fakeStorage();
  const slow = deferred();
  let calls = 0;
  const first = fixture({ attemptState, storage, load: () => { calls += 1; return slow.promise; } });
  await flush();
  first.store.dispose();
  const second = fixture({ attemptState, storage, load: async () => { calls += 1; return [rule('second')]; } });
  await flush();
  second.advance(10 * HOUR);
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  slow.resolve([rule('stale')]);
  await flush();
  second.advance(0);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('second')], status: 'ready' });
  assert.equal(storage.writes.length, 1);
  second.store.dispose();
});

test('disposed and invalidated waiters unsubscribe while a shared loader remains locked', async () => {
  const attemptState = new Map();
  const storage = fakeStorage();
  const hanging = deferred();
  let calls = 0;
  const first = fixture({ attemptState, storage, load: () => { calls += 1; return hanging.promise; } });
  const disposed = fixture({ attemptState, storage, load: async () => { calls += 1; return []; } });
  const invalid = fixture({ attemptState, storage, load: async () => { calls += 1; return []; } });
  await flush();
  const attempt = attemptState.get(identity);
  assert.ok(attempt.waiters.size >= 2);
  disposed.advance(HOUR);
  invalid.advance(HOUR);
  await flush();
  assert.ok(attempt.waiters.size >= 4);
  disposed.store.dispose();
  invalid.state.missing = true;
  assert.deepEqual(await invalid.store.getSnapshot(), { rules: null, status: 'warning' });
  assert.equal(attempt.waiters.size, 0);
  assert.ok(attempt.inFlight);
  assert.equal(calls, 1);
  first.store.dispose(); invalid.store.dispose();
  hanging.resolve([rule()]);
  await flush();
  assert.equal(attempt.waiters.size, 0);
});

test('a successful write after timeout and disposal is verified and adopted by a waiter', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const write = deferred();
  let calls = 0;
  const first = fixture({ attemptState, storage: { ...shared, set: async (name, value) => {
    await write.promise;
    await shared.set(name, value);
  } }, load: async () => { calls += 1; return [rule('late')]; } });
  const second = fixture({ attemptState, storage: shared, load: async () => { calls += 1; return []; } });
  await flush();
  first.advance(2000);
  await flush();
  first.store.dispose();
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  write.resolve();
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('late')], status: 'warning' });
  assert.equal(calls, 1);
  second.store.dispose();
});

test('pending peer reads detach disposed and invalidated cache instances', () => {
  const moduleUrl = new URL('../router-rules-cache.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { setImmediate as nextTurn } from 'node:timers/promises';
    import { createRouterRulesCache } from ${JSON.stringify(moduleUrl)};

    const token = 'synthetic-token';
    const subject = 'subject_abcdefghijklmnopqrstuv';
    const rules = [{ name: 'alpha', title: 'Policy', paths: [], content: null, optional: false,
      path: '/v1/rules/alpha.md', markdown: '# Policy\\nBody' }];
    const attemptState = new Map();
    const hangingRead = new Promise(() => {});
    let item;
    const owner = createRouterRulesCache({
      credentials: () => ({ token, subject }), load: () => rules,
      storage: { get: () => undefined, set: (key, value) => { item = value; } },
      attemptState, monotonicNow: () => 10000, setTimeout, clearTimeout,
    });
    for (let index = 0; index < 100; index += 1) await Promise.resolve();
    assert.ok(item);
    owner.dispose();

    async function createPeer(index) {
      let reads = 0;
      let timerId = 0;
      const timers = new Map();
      const state = { subject };
      const storage = {
        get: () => { reads += 1; return reads === 1 ? item : hangingRead; },
        set: () => { throw Error('unexpected write'); },
      };
      const reference = new WeakRef(storage);
      const store = createRouterRulesCache({
        credentials: () => ({ token, subject: state.subject }),
        load: () => { throw Error('unexpected download'); }, storage, attemptState,
        monotonicNow: () => 10000,
        setTimeout: (callback, delay) => {
          timerId += 1; timers.set(timerId, { callback, delay }); return timerId;
        },
        clearTimeout: (id) => timers.delete(id),
      });
      for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
      assert.equal(reads, 2);
      assert.deepEqual(await store.getSnapshot(), { rules, status: 'warning' });
      if (index % 4 >= 2) {
        for (const timer of [...timers.values()]) {
          if (timer.delay === 2000) timer.callback();
        }
        for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
      }
      if (index % 2 === 0) {
        store.dispose();
      } else {
        state.subject = 'other_subject_abcdefghijklmnop';
        assert.deepEqual(await store.getSnapshot(), { rules: null, status: 'warning' });
      }
      return reference;
    }

    const references = [];
    for (let index = 0; index < 30; index += 1) references.push(await createPeer(index));
    for (let turn = 0; turn < 10; turn += 1) {
      await nextTurn();
      globalThis.gc();
    }
    assert.equal(references.filter((reference) => reference.deref()).length, 0);
    assert.ok(hangingRead instanceof Promise);
  `;
  const result = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('late peer reads do not revive disposed or invalidated instances', async () => {
  const attemptState = new Map();
  const shared = fakeStorage([[key, entry([rule('old')])]]);
  const download = deferred();
  let calls = 0;
  const owner = fixture({ attemptState, storage: shared, load: () => {
    calls += 1;
    return download.promise;
  } });
  const peers = Array.from({ length: 4 }, () => {
    const read = deferred();
    let reads = 0;
    const peer = fixture({ attemptState, storage: { ...shared, get: (name) => {
      reads += 1;
      return reads === 2 ? read.promise : shared.get(name);
    } }, load: () => { calls += 1; return []; } });
    return { peer, read, reads: () => reads };
  });
  await flush();
  download.resolve([rule('new')]);
  await flush();
  for (const [index, { peer, reads }] of peers.entries()) {
    assert.equal(reads(), 2);
    if (index >= 2) {
      peer.advance(2000);
      await flush();
    }
    if (index % 2 === 0) {
      peer.store.dispose();
    } else {
      peer.state.missing = true;
      assert.deepEqual(await peer.store.getSnapshot(), { rules: null, status: 'warning' });
    }
  }
  for (const { read } of peers) read.resolve(entry([rule('new')]));
  await flush();
  for (const { peer, reads } of peers) {
    assert.deepEqual(await peer.store.getSnapshot(), { rules: null, status: 'warning' });
    assert.equal(reads(), 2);
    assert.equal(peer.timers.size, 0);
    peer.store.dispose();
  }
  assert.equal(calls, 1);
  owner.store.dispose();
});

test('a transient peer read failure allows a rate-limited coalesced retry without another download', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  const retry = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 2) throw Error('temporary failure');
    if (reads === 3) { await retry.promise; }
    return shared.get(name);
  } }, load: async () => { calls += 1; return []; } });
  await flush();
  download.resolve([rule('shared')]);
  await flush();
  assert.equal(reads, 2);
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  assert.equal(reads, 2);
  second.advance(2000);
  const one = second.store.getSnapshot();
  const two = second.store.getSnapshot();
  await flush();
  assert.equal(reads, 3);
  retry.resolve();
  assert.deepEqual(await one, { rules: [rule('shared')], status: 'warning' });
  assert.deepEqual(await two, { rules: [rule('shared')], status: 'warning' });
  assert.equal(calls, 1);
  first.store.dispose(); second.store.dispose();
});

test('a retry preserves an existing last-good snapshot while the peer read is delayed', async () => {
  const attemptState = new Map();
  const shared = fakeStorage([[key, entry([rule('old')])]]);
  const download = deferred();
  const retry = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 2) throw Error('temporary');
    if (reads === 3) await retry.promise;
    return shared.get(name);
  } }, load: async () => { calls += 1; return []; } });
  await flush();
  download.resolve([rule('new')]);
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('old')], status: 'warning' });
  second.advance(2000);
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('old')], status: 'warning' });
  await flush();
  assert.equal(reads, 3);
  retry.resolve();
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('new')], status: 'warning' });
  assert.equal(calls, 1);
  first.store.dispose(); second.store.dispose();
});

test('a timed-out peer read is not duplicated until the underlying read really finishes', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  const hangingRead = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 2) return hangingRead.promise;
    return shared.get(name);
  } }, load: async () => { calls += 1; return []; } });
  await flush();
  download.resolve([rule('shared')]);
  await flush();
  assert.equal(reads, 2);
  second.advance(2000);
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  second.advance(4000);
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  assert.equal(reads, 2);
  hangingRead.resolve(entry([rule('shared')]));
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('shared')], status: 'warning' });
  assert.equal(reads, 3);
  assert.equal(calls, 1);
  first.store.dispose(); second.store.dispose();
});

test('a failed peer read retry checks identity again before adopting rules', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const download = deferred();
  const retry = deferred();
  let reads = 0;
  let calls = 0;
  const first = fixture({ attemptState, storage: shared, load: () => { calls += 1; return download.promise; } });
  const second = fixture({ attemptState, storage: { ...shared, get: async (name) => {
    reads += 1;
    if (reads === 2) throw Error('temporary');
    if (reads === 3) await retry.promise;
    return shared.get(name);
  } }, load: async () => { calls += 1; return []; } });
  await flush();
  download.resolve([rule('shared')]);
  await flush();
  second.advance(2000);
  const snapshot = second.store.getSnapshot();
  await flush();
  assert.equal(reads, 3);
  second.state.subject = 'other_subject_abcdefghijklmnop';
  retry.resolve();
  assert.deepEqual(await snapshot, { rules: null, status: 'warning' });
  assert.equal(calls, 1);
  first.store.dispose(); second.store.dispose();
});

test('a write that fails after timing out does not notify peers of a saved snapshot', async () => {
  const attemptState = new Map();
  const shared = fakeStorage();
  const write = deferred();
  let calls = 0;
  const first = fixture({ attemptState, storage: { ...shared, set: async () => {
    await write.promise;
    throw Error('late failure');
  } }, load: async () => { calls += 1; return [rule()]; } });
  const second = fixture({ attemptState, storage: shared, load: async () => { calls += 1; return []; } });
  await flush();
  first.advance(2000);
  await flush();
  first.store.dispose();
  write.resolve();
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: null, status: 'warning' });
  assert.equal(calls, 1);
  assert.equal(shared.values.size, 0);
  second.store.dispose();
});

test('shared throttling is scoped by identity', async () => {
  const attemptState = new Map();
  const storage = fakeStorage();
  let calls = 0;
  const load = async () => { calls += 1; return [rule()]; };
  const first = fixture({ storage, load, attemptState });
  const second = fixture({ storage, load, attemptState });
  second.state.subject = 'other_subject_abcdefghijklmnop';
  await flush();
  assert.equal(calls, 2);
  assert.equal(attemptState.size, 2);
  first.store.dispose(); second.store.dispose();
});

test('an early timer callback reschedules rather than losing the retry', async () => {
  let clock = 0.5;
  let nextId = 0;
  let calls = 0;
  const timers = new Map();
  const store = createRouterRulesCache({ credentials: async () => ({ token, subject }),
    storage: fakeStorage(), load: async () => { calls += 1; return []; }, monotonicNow: () => clock,
    setTimeout: (fn, delay) => { nextId += 1; timers.set(nextId, { fn, delay }); return nextId; },
    clearTimeout: (number) => timers.delete(number),
  });
  await flush();
  let [id, retry] = [...timers].at(-1);
  assert.equal(retry.delay, HOUR);
  timers.delete(id);
  clock += HOUR - 0.25;
  retry.fn();
  await flush();
  assert.equal(calls, 1);
  [id, retry] = [...timers].at(-1);
  assert.equal(retry.delay, 1);
  timers.delete(id);
  clock += 0.25;
  retry.fn();
  await flush();
  assert.equal(calls, 2);
  store.dispose();
});

test('each use checks identity and invalidates this instance on change or loss', async () => {
  for (const field of ['subject', 'token', 'missing']) {
    const f = fixture();
    await flush();
    const copy = await f.store.getSnapshot();
    copy.rules[0].markdown = 'modified';
    assert.equal((await f.store.getSnapshot()).rules[0].markdown, '# Policy\nBody');
    f.state[field] = field === 'subject' ? 'other_subject_abcdefghijklmnop'
      : field === 'token' ? 'other-token' : true;
    assert.deepEqual(await f.store.getSnapshot(), { rules: null, status: 'warning' });
    f.state[field] = field === 'subject' ? subject : field === 'token' ? token : false;
    assert.deepEqual(await f.store.getSnapshot(), { rules: null, status: 'warning' });
    f.store.dispose();
  }
});

test('different credentials use independent persisted snapshots', async () => {
  const storage = fakeStorage();
  const first = fixture({ storage, load: async () => [rule('first')] });
  await flush();
  const alternateSubject = 'other_subject_abcdefghijklmnop';
  const second = fixture({ storage, load: async () => [rule('second')] });
  second.state.subject = alternateSubject;
  await flush();
  assert.deepEqual(await first.store.getSnapshot(), { rules: [rule('first')], status: 'ready' });
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('second')], status: 'ready' });
  assert.equal(storage.values.size, 2);
  const offline = fixture({ storage, load: async () => { throw Error('offline'); } });
  offline.state.subject = alternateSubject;
  await flush();
  assert.deepEqual(await offline.store.getSnapshot(), { rules: [rule('second')], status: 'warning' });
  first.store.dispose(); second.store.dispose(); offline.store.dispose();
});

test('identity checks time out and a pending download cannot write after invalidation', async () => {
  const waiting = deferred();
  let captured;
  let signal;
  const f = fixture({ load: (creds, options) => {
    captured = creds; signal = options.signal; return waiting.promise;
  } });
  await flush();
  assert.ok(Object.isFrozen(captured));
  assert.deepEqual(captured, { token, subject });
  f.state.waiting = deferred();
  const snapshot = f.store.getSnapshot();
  await flush();
  f.advance(2000);
  assert.deepEqual(await snapshot, { rules: null, status: 'warning' });
  assert.equal(signal.aborted, true);
  waiting.resolve([rule()]);
  f.state.waiting.resolve({ token, subject });
  await flush();
  assert.equal(f.storage.writes.length, 0);
  f.store.dispose();
});

test('tampered, foreign, malformed and correctly signed invalid snapshots fail closed offline', async () => {
  const cases = [
    { ...entry(), mac: '0'.repeat(64) },
    { ...entry(), identity: '0'.repeat(64) },
    { ...entry(), version: 4 },
    { ...entry(), extra: true },
    { ...entry(), rules: [rule('changed')] },
    entry([{ ...rule(), markdown: 'missing heading' }]),
  ];
  for (const bad of cases) {
    const storage = fakeStorage([[key, bad]]);
    const f = fixture({ storage, load: async () => { throw Error('offline'); } });
    await flush();
    assert.deepEqual(await f.store.getSnapshot(), { rules: null, status: 'warning' });
    assert.deepEqual(storage.values.get(key), bad);
    assert.equal(storage.writes.length, 0);
    f.store.dispose();
  }
});

test('a successful validated download repairs a corrupt snapshot without touching legacy data', async () => {
  const legacy = [['router-rules/v3/legacy', { old: 3 }], ['router-rules/v4/legacy', { old: 4 }]];
  const storage = fakeStorage([[key, { broken: true }], ...legacy]);
  const f = fixture({ storage });
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule('new')], status: 'ready' });
  for (const [name, value] of legacy) assert.deepEqual(storage.values.get(name), value);
  assert.deepEqual(storage.reads, [key]);
  assert.deepEqual(storage.writes.map(([name]) => name), [key]);
  f.store.dispose();
});

test('get failure still allows a validated download; set failure keeps local rules and old disk data', async () => {
  const storage = fakeStorage([[key, entry()]]);
  storage.state.readError = true;
  const f = fixture({ storage });
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule('new')], status: 'ready' });
  storage.state.readError = false;
  storage.state.writeError = true;
  const g = fixture({ storage, load: async () => [rule('later')] });
  await flush();
  assert.deepEqual(await g.store.getSnapshot(), { rules: [rule('later')], status: 'warning' });
  assert.deepEqual(storage.values.get(key), entry([rule('new')]));
  storage.state.writeError = false;
  const offline = fixture({ storage, load: async () => { throw Error('offline'); } });
  await flush();
  assert.deepEqual(await offline.store.getSnapshot(), { rules: [rule('new')], status: 'warning' });
  f.store.dispose(); g.store.dispose(); offline.store.dispose();
});

test('invalid downloads preserve the last good snapshot in memory and storage', async () => {
  const storage = fakeStorage([[key, entry()]]);
  const f = fixture({ storage, load: async () => [{ ...rule(), markdown: 'invalid' }] });
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule()], status: 'warning' });
  assert.deepEqual(storage.values.get(key), entry());
  assert.equal(storage.writes.length, 0);
  f.store.dispose();
});

test('hanging get and set time out without blocking snapshots or cancelling already issued set', async () => {
  const read = deferred();
  const download = deferred();
  const storage = fakeStorage();
  const f = fixture({ storage: { ...storage, get: () => read.promise }, load: () => download.promise });
  let settled = false;
  const initial = f.store.getSnapshot().then((value) => { settled = true; return value; });
  await flush();
  assert.equal(settled, false);
  f.advance(2000);
  await flush();
  assert.deepEqual(await initial, { rules: null, status: 'warning' });
  read.resolve(entry());
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: null, status: 'warning' });
  download.resolve([rule()]);
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule()], status: 'ready' });
  f.store.dispose();

  const gate = deferred();
  const shared = fakeStorage([[key, entry()]]);
  const slowStorage = { ...shared, set: async (name, value) => { await gate.promise; await shared.set(name, value); } };
  const g = fixture({ storage: slowStorage, load: async () => [rule('late')] });
  await flush();
  g.advance(2000);
  await flush();
  assert.deepEqual(await g.store.getSnapshot(), { rules: [rule('late')], status: 'warning' });
  g.store.dispose();
  gate.resolve();
  await flush();
  assert.deepEqual(shared.values.get(key), entry([rule('late')]));
});

test('two instances keep local downloads while the last completed set determines offline recovery', async () => {
  const storage = fakeStorage();
  const slow = deferred();
  const first = fixture({ storage, load: () => slow.promise });
  await flush();
  const second = fixture({ storage, load: async () => [rule('newer')] });
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('newer')], status: 'ready' });
  slow.resolve([rule('older')]);
  await flush();
  assert.deepEqual(await first.store.getSnapshot(), { rules: [rule('older')], status: 'ready' });
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('newer')], status: 'ready' });
  assert.deepEqual(storage.values.get(key), entry([rule('older')]));
  const offline = fixture({ storage, load: async () => { throw Error('offline'); } });
  await flush();
  assert.deepEqual(await offline.store.getSnapshot(), { rules: [rule('older')], status: 'warning' });
  first.store.dispose(); second.store.dispose(); offline.store.dispose();
});

test('a timed-out set can overwrite a later instance after it has succeeded', async () => {
  const shared = fakeStorage();
  const gate = deferred();
  const slowStorage = { ...shared, set: async (name, value) => {
    await gate.promise;
    await shared.set(name, value);
  } };
  const first = fixture({ storage: slowStorage, load: async () => [rule('older')] });
  await flush();
  first.advance(2000);
  await flush();
  assert.deepEqual(await first.store.getSnapshot(), { rules: [rule('older')], status: 'warning' });
  const second = fixture({ storage: shared, load: async () => [rule('newer')] });
  await flush();
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('newer')], status: 'ready' });
  gate.resolve();
  await flush();
  assert.deepEqual(shared.values.get(key), entry([rule('older')]));
  const offline = fixture({ storage: shared, load: async () => { throw Error('offline'); } });
  await flush();
  assert.deepEqual(await offline.store.getSnapshot(), { rules: [rule('older')], status: 'warning' });
  assert.deepEqual(await second.store.getSnapshot(), { rules: [rule('newer')], status: 'ready' });
  first.store.dispose(); second.store.dispose(); offline.store.dispose();
});

test('a transient read failure preserves local last good rules when the download fails', async () => {
  const storage = fakeStorage();
  let offline = false;
  const f = fixture({ storage, load: async () => {
    if (offline) throw Error('offline');
    return [rule()];
  } });
  await flush();
  storage.state.readError = true;
  offline = true;
  f.advance(HOUR);
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: [rule()], status: 'warning' });
  const reader = fixture({ storage, load: async () => { throw Error('offline'); } });
  await flush();
  assert.deepEqual(await reader.store.getSnapshot(), { rules: null, status: 'warning' });
  storage.state.readError = false;
  reader.store.dispose();
  const restored = fixture({ storage, load: async () => { throw Error('offline'); } });
  await flush();
  assert.deepEqual(await restored.store.getSnapshot(), { rules: [rule()], status: 'warning' });
  f.store.dispose(); restored.store.dispose();
});

test('disposal aborts a pending load and cancels all timers without writing', async () => {
  const waiting = deferred();
  let signal;
  const f = fixture({ load: (_, options) => { signal = options.signal; return waiting.promise; } });
  await flush();
  f.store.dispose();
  assert.equal(signal.aborted, true);
  waiting.resolve([rule()]);
  await flush();
  assert.deepEqual(await f.store.getSnapshot(), { rules: null, status: 'warning' });
  assert.equal(f.storage.writes.length, 0);
  assert.equal(f.timers.size, 0);
});

test('formally valid large sets and 256-rule sets survive offline reload', async () => {
  const body = '# Policy\n' + 'x'.repeat(256 * 1024 - 9);
  const large = Array.from({ length: 12 }, (_, index) => ({ ...rule(`r${index}`), markdown: body }));
  const many = Array.from({ length: 256 }, (_, index) => rule(`r${index}`));
  for (const candidate of [large, many]) {
    assert.equal(validateRouterRules(candidate).length, candidate.length);
    const storage = fakeStorage();
    const writer = fixture({ storage, load: async () => candidate });
    await flush(1000);
    assert.deepEqual(await writer.store.getSnapshot(), { rules: candidate, status: 'ready' });
    const reader = fixture({ storage, load: async () => { throw Error('offline'); } });
    await flush(1000);
    assert.deepEqual(await reader.store.getSnapshot(), { rules: candidate, status: 'warning' });
    writer.store.dispose(); reader.store.dispose();
  }
});

test('failures never log secrets or rule text', async () => {
  const logs = [];
  const original = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...args) => logs.push(args);
  try {
    const f = fixture({ load: async () => { throw Error('secret and private rule text'); } });
    await flush();
    assert.equal((await f.store.getSnapshot()).status, 'warning');
    f.store.dispose();
    assert.deepEqual(logs, []);
  } finally {
    [console.log, console.warn, console.error] = original;
  }
});
