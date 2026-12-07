import { spawn } from 'node:child_process';
import { projectPath } from './vorgaben.js';

const MAX_CHILDREN = 4;
const DEADLINE_MS = 2000;
const TEXT_LIMIT = 200_000;
const PATH_LIMIT = 4096;
const MAX_FILES = 128;
const INPUT_LIMIT = 3 * 1024 * 1024;
const OUTPUT_LIMIT = 256 * 1024;
const ERROR_LIMIT = 4096;
const DISPLAY_LIMIT = 4096;
const FILES_UNAVAILABLE = '(Dateiliste zu lang oder ungültig)';

// The program is static; patterns, paths and text are supplied only through stdin.
const CHILD_SOURCE = String.raw`
function globToRegExp(glob) {
  let out = '';
  let depth = 0;
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      const slash = glob[index + 2] === '/';
      out += slash ? '(?:.*/)?' : '.*';
      index += slash ? 2 : 1;
    } else if (char === '*') out += '[^/]*';
    else if (char === '?') out += '[^/]';
    else if (char === '{') { out += '(?:'; depth++; }
    else if (char === '}' && depth) { out += ')'; depth--; }
    else if (char === ',' && depth) out += '|';
    else out += char.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$', 'i');
}
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (part) => { data += part; });
process.stdin.on('end', () => {
  try {
    const { rules, relatives, text } = JSON.parse(data);
    const hits = rules.map((rule) => {
      const matchers = rule.patterns.map(globToRegExp);
      const paths = [];
      relatives.forEach((relative, index) => {
        const parts = relative.split('/').filter(Boolean);
        for (let end = parts.length; end > 0; end--) {
          const candidate = parts.slice(0, end).join('/');
          if (matchers.some((matcher) => matcher.test(candidate))) { paths.push(index); break; }
        }
      });
      if (!paths.length && rule.content !== null && text) {
        const regex = new RegExp(rule.content.source, rule.content.flags);
        regex.lastIndex = rule.content.lastIndex;
        if (regex.test(text)) {
          if (relatives.length) paths.push(...relatives.map((_, index) => index));
          else paths.push(-1);
        }
      }
      return paths;
    });
    process.stdout.write(JSON.stringify(hits));
  } catch {
    process.exitCode = 1;
  }
});
`;

function displayFiles(files) {
  if (!files.length) return ['(Inhalt)'];
  if (files.length > MAX_FILES) return [FILES_UNAVAILABLE];
  const shown = [];
  let size = 0;
  for (const file of files) {
    if (typeof file !== 'string' || file.length > PATH_LIMIT) return [FILES_UNAVAILABLE];
    const safe = file.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => {
      const code = char.codePointAt(0).toString(16);
      return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
    });
    size += safe.length + 2;
    if (size > DISPLAY_LIMIT) return [FILES_UNAVAILABLE];
    shown.push(safe);
  }
  return shown;
}

function allMatches(rules, files) {
  const matched = new Map();
  const shown = displayFiles(files);
  for (const rule of rules) matched.set(rule.id, { rule, files: [...shown] });
  return [...matched.values()];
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
    let content = null;
    if (rule.content !== undefined && rule.content !== null) {
      if (typeof rule.content === 'string') content = { source: rule.content, flags: 'i', lastIndex: 0 };
      else if (rule.content instanceof RegExp) {
        content = { source: rule.content.source, flags: rule.content.flags, lastIndex: rule.content.lastIndex };
      } else return null;
      if (content.source.length > 1000 || !Number.isSafeInteger(content.lastIndex) || content.lastIndex < 0) return null;
    }
    inputs.push({ patterns, content });
  }
  const data = JSON.stringify({ rules: inputs, relatives, text });
  if (Buffer.byteLength(data, 'utf8') > INPUT_LIMIT) return null;
  return { data, relatives };
}

function resultFromOutput(output, rules, relatives) {
  try {
    const hits = JSON.parse(output);
    if (!Array.isArray(hits) || hits.length !== rules.length) return null;
    const matched = new Map();
    for (let index = 0; index < hits.length; index += 1) {
      const paths = hits[index];
      if (!Array.isArray(paths) || paths.length > Math.max(1, relatives.length)
        || paths.some((value) => !Number.isInteger(value)
          || (value === -1 ? relatives.length !== 0 : value < 0 || value >= relatives.length))) return null;
      if (paths.length) matched.set(rules[index].id, {
        rule: rules[index], files: displayFiles(paths.map((value) => value === -1 ? '(Inhalt)' : relatives[value])),
      });
    }
    return [...matched.values()];
  } catch {
    return null;
  }
}

/**
 * Create an independent matcher with a replaceable process boundary for tests.
 * The returned function accepts rules, files, text and project directory. Its dispose()
 * kills outstanding children and makes subsequent calls conservatively match every rule.
 *
 * @param {Function} [start=spawn] - Child process spawn function.
 * @param {number} [deadline=2000] - Maximum milliseconds per batch after process creation.
 * @returns {Function} Asynchronous matcher with an idempotent dispose() method.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Use killable child processes for bounded matching.
 */
export function createBoundedMatcher(start = spawn, deadline = DEADLINE_MS) {
  const children = new Map();
  let disposed = false;
  const match = async (rules, files, text, directory) => {
    let input;
    try {
      input = prepare(rules, files, text, directory);
    } catch {
      // Invalid input is indistinguishable from an unknown match.
    }
    const fallbackFiles = input?.relatives ?? (Array.isArray(files) ? files : []);
    const fallback = () => allMatches(rules, fallbackFiles);
    if (!input || disposed || children.size >= MAX_CHILDREN) return fallback();
    if (!rules.length) return [];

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
      return fallback();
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
        resolve(result ?? fallback());
      };
      const timer = setTimeout(() => finish(null, true), deadline);
      children.set(child, () => {
        if (finished) stop();
        else finish(null, true);
      });
      child.once('error', () => finish(null, true));
      child.once('close', (code) => {
        children.delete(child);
        finish(code === 0 && !errorBytes ? resultFromOutput(output, rules, input.relatives) : null, false);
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
      try { child.stdin.end(input.data); } catch { finish(null, true); }
    });
  };
  match.dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const cancel of children.values()) cancel();
  };
  return match;
}
