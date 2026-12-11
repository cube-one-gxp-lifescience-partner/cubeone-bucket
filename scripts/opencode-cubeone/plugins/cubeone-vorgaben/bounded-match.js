import { spawn } from 'node:child_process';
import { matchGlobTokens, compileGlob, projectPath } from './vorgaben.js';

const MAX_CHILDREN = 4;
const DEADLINE_MS = 2000;
const TEXT_LIMIT = 200_000;
const PATH_LIMIT = 4096;
const MAX_FILES = 128;
const INPUT_LIMIT = 3 * 1024 * 1024;
const OUTPUT_LIMIT = 256 * 1024;
const ERROR_LIMIT = 4096;
const DISPLAY_LIMIT = 4096;

// The program is static; only content regular expressions and text are supplied through stdin.
// Glob patterns never reach the child: they are checked in process with a bounded matcher.
const CHILD_SOURCE = String.raw`
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (part) => { data += part; });
process.stdin.on('end', () => {
  try {
    const { rules, text } = JSON.parse(data);
    const hits = rules.map((rule) => {
      if (!text) return false;
      const regex = new RegExp(rule.source, rule.flags);
      regex.lastIndex = rule.lastIndex;
      return regex.test(text);
    });
    process.stdout.write(JSON.stringify(hits));
  } catch {
    process.exitCode = 1;
  }
});
`;

function displayFiles(files) {
  if (!files.length) return ['(Inhalt)'];
  const shown = [];
  let size = 0;
  for (const file of files) {
    const safe = file.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => {
      const code = char.codePointAt(0).toString(16);
      return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
    });
    size += safe.length + 2;
    if (size > DISPLAY_LIMIT) return undefined;
    shown.push(safe);
  }
  return shown;
}

function contentOf(rule) {
  if (rule.content === undefined || rule.content === null) return null;
  if (typeof rule.content === 'string') return { source: rule.content, flags: 'i', lastIndex: 0 };
  if (rule.content instanceof RegExp) {
    return { source: rule.content.source, flags: rule.content.flags, lastIndex: rule.content.lastIndex };
  }
  return undefined;
}

function prepare(rules, files, text, directory) {
  if (!Array.isArray(rules) || rules.length > 256 || !Array.isArray(files) || files.length > MAX_FILES
    || typeof text !== 'string' || text.length > TEXT_LIMIT
    || (directory !== undefined && (typeof directory !== 'string' || directory.length > PATH_LIMIT))
    || files.some((file) => typeof file !== 'string' || file.length > PATH_LIMIT)) return null;
  const relatives = files.map((file) => projectPath(file, directory));
  if (relatives.some((file) => file.length > PATH_LIMIT)) return null;
  const inputs = [];
  for (const rule of rules) {
    const patterns = rule.patterns ?? rule.paths;
    if (!Array.isArray(patterns) || patterns.length > 32
      || patterns.some((pattern) => typeof pattern !== 'string' || pattern.length > 200)) return null;
    let testers;
    try {
      testers = patterns.flatMap((glob) => compileGlob(glob));
    } catch {
      // A glob that cannot be evaluated safely is invalid input, not a non-match.
      return null;
    }
    const content = contentOf(rule);
    if (content === undefined) return null;
    if (content && (content.source.length > 1000 || !Number.isSafeInteger(content.lastIndex) || content.lastIndex < 0)) return null;
    inputs.push({ testers, content });
  }
  return { inputs, relatives };
}

/** Path hits of every rule, checked in process with the bounded glob matcher. */
function pathHits(inputs, relatives) {
  return inputs.map(({ testers }) => {
    const hits = [];
    relatives.forEach((relative, index) => {
      const parts = relative.split('/').filter(Boolean);
      for (let end = parts.length; end > 0; end--) {
        const candidate = parts.slice(0, end).join('/');
        if (testers.some((tokens) => matchGlobTokens(tokens, candidate))) { hits.push(index); break; }
      }
    });
    return hits;
  });
}

function resultFromRules(hitsPerRule, rules, relatives) {
  const matched = new Map();
  for (let index = 0; index < hitsPerRule.length; index += 1) {
    const paths = hitsPerRule[index];
    if (!Array.isArray(paths) || paths.length > Math.max(1, relatives.length)
      || paths.some((value) => !Number.isInteger(value)
        || (value === -1 ? relatives.length !== 0 : value < 0 || value >= relatives.length))) return null;
    if (paths.length) {
      const shown = displayFiles(paths.map((value) => value === -1 ? '(Inhalt)' : relatives[value]));
      if (!shown) return null;
      matched.set(rules[index].id, { rule: rules[index], files: shown });
    }
  }
  return [...matched.values()];
}

/**
 * Create an independent matcher with a replaceable process boundary for tests.
 * Glob path matching runs in process with a linear-bounds matcher and starts no child process.
 * Only arbitrary content regular expressions run in a killable child process; a batch without
 * content rules never spawns one. The returned function accepts rules, files, text and project
 * directory. It resolves to the matched rules, to an empty array when nothing matches, or to null
 * when matching itself failed (invalid input, no free slot, spawn error, timeout, crash, unusable
 * output or dispose). Callers must fail open on null without inventing matches. dispose() kills
 * outstanding children and makes subsequent calls resolve to null.
 *
 * @param {Function} [start=spawn] - Child process spawn function.
 * @param {number} [deadline=2000] - Maximum milliseconds per batch after process creation.
 * @returns {Function} Asynchronous matcher with an idempotent dispose() method.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Use killable child processes for bounded matching.
 * @changelog 11.12.2026 - Fail closed with null instead of conservatively matching every rule.
 * @changelog 11.12.2026 - Match globs in process without spawning; child checks content regexes only.
 */
export function createBoundedMatcher(start = spawn, deadline = DEADLINE_MS) {
  const children = new Map();
  let disposed = false;
  const match = async (rules, files, text, directory) => {
    let prepared;
    try {
      prepared = prepare(rules, files, text, directory);
    } catch {
      // Invalid input must never turn into a match; the caller fails open without matches.
    }
    if (!prepared || disposed) return null;
    if (!rules.length) return [];
    const { inputs, relatives } = prepared;
    const hits = pathHits(inputs, relatives);
    // Content rules without a path hit still need the untrusted regular expression check.
    const pending = [];
    inputs.forEach(({ content }, index) => {
      if (content && !hits[index].length) pending.push(index);
    });
    if (!pending.length) return resultFromRules(hits, rules, relatives);
    if (children.size >= MAX_CHILDREN) return null;

    const payload = JSON.stringify({
      rules: pending.map((index) => inputs[index].content),
      text: text.slice(0, TEXT_LIMIT),
    });
    if (Buffer.byteLength(payload, 'utf8') > INPUT_LIMIT) return null;
    const isBun = Boolean(process.versions.bun);
    const args = isBun
      ? ['--no-env-file', `--config=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-e', CHILD_SOURCE]
      : ['-e', CHILD_SOURCE];
    let child;
    try {
      child = start(process.execPath, args, {
        shell: false, windowsHide: true, env: isBun ? { BUN_BE_BUN: '1' } : {},
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      return null;
    }
    return new Promise((resolve) => {
      let finished = false;
      let output = '';
      let outputBytes = 0;
      let errorBytes = 0;
      const stop = () => {
        try { child.kill('SIGKILL'); } catch { /* The close event releases the slot. */ }
      };
      const finish = (result, kill) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (kill) stop();
        resolve(result ?? null);
      };
      const timer = setTimeout(() => finish(null, true), deadline);
      children.set(child, () => {
        if (finished) stop();
        else finish(null, true);
      });
      child.once('error', () => finish(null, true));
      child.once('close', (code) => {
        children.delete(child);
        let booleans = null;
        try {
          const parsed = JSON.parse(output);
          if (Array.isArray(parsed) && parsed.length === pending.length && parsed.every((hit) => typeof hit === 'boolean')) {
            booleans = parsed;
          }
        } catch { /* An unusable output fails closed below. */ }
        const combined = hits.map((paths, index) => {
          const position = pending.indexOf(index);
          if (position !== -1 && booleans && booleans[position]) {
            return relatives.length ? relatives.map((_value, target) => target) : [-1];
          }
          return paths;
        });
        finish(code === 0 && !errorBytes && booleans ? resultFromRules(combined, rules, relatives) : null, false);
      });
      child.stdout.on('data', (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > OUTPUT_LIMIT) finish(null, true);
        else output += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        errorBytes += chunk.length;
        if (errorBytes > ERROR_LIMIT) finish(null, true);
      });
      child.stdin.on('error', () => finish(null, true));
      child.stdout.on('error', () => finish(null, true));
      child.stderr.on('error', () => finish(null, true));
      try { child.stdin.end(payload); } catch { finish(null, true); }
    });
  };
  match.dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const cancel of children.values()) cancel();
  };
  return match;
}
