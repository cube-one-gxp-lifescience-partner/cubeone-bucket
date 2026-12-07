import { globToRegExp } from './vorgaben.js';

const ROUTER = 'https://router.cubeone.de';
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SUBJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{21,79}$/;
const RULE_LIMIT = 256 * 1024;
const LIST_LIMIT = 16 * 1024 * 1024;
const CONCURRENCY = 4;
const fail = () => { throw new Error('Router rules unavailable'); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON.parse accepts duplicate keys; reject them even when their spelling uses escapes.
function parseUniqueJson(text) {
  const value = JSON.parse(text);
  let position = 0;
  const whitespace = () => { while (/\s/.test(text[position] ?? '') && position < text.length) position += 1; };
  const string = () => {
    const start = position;
    position += 1;
    while (position < text.length) {
      const char = text[position];
      position += 1;
      if (char === '\\') position += 1;
      else if (char === '"') return JSON.parse(text.slice(start, position));
    }
    return fail();
  };
  const scan = () => {
    whitespace();
    if (text[position] === '"') { string(); return; }
    if (text[position] === '{') {
      position += 1;
      whitespace();
      const keys = new Set();
      while (text[position] !== '}') {
        whitespace();
        const key = string();
        if (keys.has(key)) fail();
        keys.add(key);
        whitespace();
        position += 1;
        scan();
        whitespace();
        if (text[position] !== ',') break;
        position += 1;
      }
      position += 1;
      return;
    }
    if (text[position] === '[') {
      position += 1;
      whitespace();
      while (text[position] !== ']') {
        scan();
        whitespace();
        if (text[position] !== ',') break;
        position += 1;
      }
      position += 1;
      return;
    }
    while (position < text.length && !/[\s,\]}]/.test(text[position])) position += 1;
  };
  scan();
  return value;
}

function validateListing(value) {
  if (!record(value) || Object.keys(value).length !== 1 || !Array.isArray(value.rules)
    || value.rules.length > 256) fail();
  const names = new Set();
  return value.rules.map((item) => {
    if (!record(item) || Object.keys(item).length !== 6
      || !['name', 'title', 'paths', 'content', 'optional', 'path'].every((key) => Object.hasOwn(item, key))
      || typeof item.name !== 'string' || !NAME.test(item.name) || names.has(item.name)
      || typeof item.title !== 'string' || !item.title.trim() || /[\x00-\x1f\x7f]/.test(item.title)
      || !Array.isArray(item.paths) || item.paths.length > 32
      || item.paths.some((path) => typeof path !== 'string' || !path || path.length > 200
        || /[\x00-\x1f\x7f]/.test(path))
      || (item.content !== null && (typeof item.content !== 'string' || item.content.length > 1000))
      || typeof item.optional !== 'boolean' || item.path !== `/v1/rules/${item.name}.md`) fail();
    names.add(item.name);
    // Syntax checks do not protect later matching against regular expression denial of service.
    if (item.content !== null) new RegExp(item.content, 'i');
    for (const path of item.paths) globToRegExp(path);
    return { name: item.name, title: item.title, paths: [...item.paths], content: item.content,
      optional: item.optional, path: item.path };
  });
}

function validateMarkdown(rule, markdown) {
  const text = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!rule.paths.length && rule.content === null && !text.startsWith('---\n')) {
    const heading = /^# ([^\n]+)\n([\s\S]*)$/.exec(text);
    if (!heading || !heading[1].trim() || /[\x00-\x1f\x7f]/.test(heading[1])
      || !heading[2].trim()) fail();
    return;
  }
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match || !match[2].trim()) fail();
  const fields = new Map();
  let collectingPaths = false;
  for (const line of match[1].split('\n')) {
    const entry = /^([a-z]+):(?:\s+(.*))?$/.exec(line);
    if (entry) {
      const [, key, value] = entry;
      if (!['titel', 'pfade', 'inhalt', 'optional'].includes(key) || fields.has(key)) fail();
      collectingPaths = key === 'pfade';
      if (collectingPaths) {
        if (value !== undefined && value !== '') fail();
        fields.set(key, []);
      } else if (key === 'optional') {
        if (value !== 'true' && value !== 'false') fail();
        fields.set(key, value === 'true');
      } else {
        if (value === undefined) fail();
        const parsed = JSON.parse(value);
        if (typeof parsed !== 'string') fail();
        fields.set(key, parsed);
      }
      continue;
    }
    const item = /^\s+-\s+(.+)$/.exec(line);
    if (!collectingPaths || !item) fail();
    const parsed = JSON.parse(item[1]);
    if (typeof parsed !== 'string') fail();
    fields.get('pfade').push(parsed);
  }
  const paths = fields.get('pfade') ?? [];
  if (fields.get('titel') !== rule.title || fields.get('optional') !== rule.optional
    || (fields.get('inhalt') ?? null) !== rule.content
    || paths.length !== rule.paths.length || paths.some((value, index) => value !== rule.paths[index])) fail();
}

/**
 * Validate a complete serialized ruleset and return independent metadata and path arrays.
 *
 * @param {Array<Object>} rules - Listing metadata and markdown for each rule.
 * @returns {Array<Object>} A defensive, validated copy in the original order.
 * @throws {Error} A sanitized error if the ruleset is invalid.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Add validation for persisted rulesets.
 */
export function validateRouterRules(rules) {
  try {
    if (!Array.isArray(rules) || rules.length > 256) fail();
    const markdowns = [];
    const listing = Array.from(rules, (rule) => {
      if (!record(rule) || Object.keys(rule).length !== 7 || !Object.hasOwn(rule, 'markdown')
        || typeof rule.markdown !== 'string' || !rule.markdown.isWellFormed()
        || Buffer.byteLength(rule.markdown, 'utf8') > RULE_LIMIT) fail();
      const { markdown, ...metadata } = rule;
      markdowns.push(markdown);
      return metadata;
    });
    const validated = validateListing({ rules: listing });
    if (Buffer.byteLength(JSON.stringify({ rules: validated }), 'utf8') > LIST_LIMIT) fail();
    return validated.map((rule, index) => {
      validateMarkdown(rule, markdowns[index]);
      return { ...rule, markdown: markdowns[index] };
    });
  } catch {
    return fail();
  }
}

function contentType(value, expected) {
  if (typeof value !== 'string') return false;
  const separator = value.indexOf(';');
  const mediaType = separator === -1 ? value : value.slice(0, separator);
  if (mediaType.trim().toLowerCase() !== expected) return false;
  if (separator === -1) return true;
  const parameter = /;[\t ]*([!#$%&'*+.^_`|~0-9a-z-]+)[\t ]*=[\t ]*("(?:[\t !#-\[\]-~]|\\[\t -~])*"|[!#$%&'*+.^_`|~0-9a-z-]+)[\t ]*/igy;
  parameter.lastIndex = separator;
  let charset = false;
  while (parameter.lastIndex < value.length) {
    const match = parameter.exec(value);
    if (!match) return false;
    if (match[1].toLowerCase() === 'charset') {
      const encoding = match[2].replace(/^"|"$/g, '').replace(/\\([\t -~])/g, '$1');
      if (charset || encoding.toLowerCase() !== 'utf-8') return false;
      charset = true;
    }
  }
  return true;
}

function untilAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('Aborted')); return; }
    const abort = () => reject(new Error('Aborted'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function request(fetch, url, headers, type, limit, timeoutMs, stopped) {
  const signal = AbortSignal.any([stopped, AbortSignal.timeout(timeoutMs)]);
  const response = await untilAbort(fetch(url, { method: 'GET', headers, redirect: 'error', signal }), signal);
  if (!response || response.status !== 200 || response.redirected || (response.url && response.url !== url)
    || !contentType(response.headers?.get('content-type'), type) || !response.body) {
    if (response?.body) void response.body.cancel().catch(() => {});
    fail();
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const part = await untilAbort(reader.read(), signal);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) fail();
      chunks.push(part.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), headers: response.headers };
}

/**
 * Fetch and validate the complete ruleset without writing to disk or publishing partial results.
 *
 * @param {Object} options - Request dependencies and optional timeout.
 * @param {Function} options.fetch - Fetch-compatible transport; tests should mock the router URL.
 * @param {Function} options.token - Sync or async MODEL_ROUTER_KEY provider.
 * @param {Function} options.subject - Sync or async existing SSH principal provider.
 * @param {string} [options.baseURL] - Must be exactly https://router.cubeone.de.
 * @param {number} [options.timeoutMs=10000] - Timeout for each request including its body.
 * @returns {Promise<Array<Object>>} Listing-order {name, title, paths, content, optional, path, markdown}.
 * @throws {Error} A sanitized error if any request or validation fails.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Initial implementation.
 */
export async function loadRouterRules({ fetch, token, subject, baseURL = ROUTER, timeoutMs = 10000 }) {
  const stopped = new AbortController();
  try {
    if (typeof fetch !== 'function' || typeof token !== 'function' || typeof subject !== 'function'
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
      || baseURL !== ROUTER) fail();
    const secret = await token();
    const principal = await subject();
    if (typeof secret !== 'string' || !secret || /[^\x21-\x7e]/.test(secret)
      || typeof principal !== 'string' || !SUBJECT.test(principal)) fail();
    const headers = { authorization: `Bearer ${secret}`, 'x-cubeone-subject': principal };
    const listing = await request(fetch, `${ROUTER}/v1/rules`, headers, 'application/json',
      LIST_LIMIT, timeoutMs, stopped.signal);
    const rules = validateListing(parseUniqueJson(listing.text));
    const output = new Array(rules.length);
    let next = 0;
    const worker = async () => {
      try {
        while (next < rules.length && !stopped.signal.aborted) {
          const index = next;
          next += 1;
          const rule = rules[index];
          const result = await request(fetch, `${ROUTER}${rule.path}`, headers, 'text/markdown',
            RULE_LIMIT, timeoutMs, stopped.signal);
          if (result.headers.get('x-cubeone-rule-optional') !== String(rule.optional)) fail();
          validateMarkdown(rule, result.text);
          output[index] = { ...rule, markdown: result.text };
        }
      } catch (error) {
        stopped.abort();
        throw error;
      }
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, rules.length) }, worker));
    if (results.some((result) => result.status === 'rejected')) fail();
    return validateRouterRules(output);
  } catch {
    stopped.abort();
    return fail();
  }
}
