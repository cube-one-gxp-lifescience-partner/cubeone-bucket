import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRouterRules } from '../router-rules.js';

const principal = 'p'.repeat(22);
const entry = (name) => ({ name, title: name, paths: [], content: null, optional: false,
  path: `/v1/rules/${name}.md` });
const settings = (fetch) => ({ fetch, token: () => 'test-key', subject: () => principal });
const listing = (rules) => new Response(JSON.stringify({ rules }), {
  headers: { 'content-type': 'application/json; charset="utf-8"' },
});
const markdown = (name) => new Response(`# ${name}\n\nBody`, {
  headers: { 'content-type': 'TEXT/MARKDOWN; charset="UTF-8"', 'x-cubeone-rule-optional': 'false' },
});

test('rejects bad listing response metadata, invalid UTF-8 and oversize streams', async () => {
  const invalid = [
    new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } }),
    new Response('{}', { headers: { 'content-type': 'text/plain' } }),
    new Response(new Uint8Array([0xff]), { headers: { 'content-type': 'application/json' } }),
    new Response('x'.repeat(16 * 1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }),
  ];
  for (const response of invalid) {
    let calls = 0;
    await assert.rejects(loadRouterRules(settings(async () => { calls += 1; return response; })),
      /Router rules unavailable/);
    assert.equal(calls, 1);
  }
});

test('accepts frontmatter without paths or content when only the other matcher exists', async () => {
  const entries = [
    { ...entry('path'), paths: ['*.js'] },
    { ...entry('content'), content: '\\d+' },
  ];
  const fetch = async (url) => {
    if (url.endsWith('/v1/rules')) return listing(entries);
    const text = url.endsWith('/path.md')
      ? '---\ntitel: "path"\npfade:\n  - "*.js"\noptional: false\n---\nbody'
      : '---\ntitel: "content"\ninhalt: "\\\\d+"\noptional: false\n---\nbody';
    return new Response(text, { headers: { 'content-type': 'text/markdown',
      'x-cubeone-rule-optional': 'false' } });
  };
  const rules = await loadRouterRules(settings(fetch));
  assert.deepEqual(rules.map(({ name }) => name), ['path', 'content']);
});

test('accepts matching JSON frontmatter for an always rule and rejects mismatched fields', async () => {
  const item = { ...entry('always'), title: 'A "quoted" title', optional: true };
  const source = '---\ntitel: "A \\\"quoted\\\" title"\noptional: true\n---\nbody';
  const fetchRule = (body) => async (url) => url.endsWith('/v1/rules') ? listing([item])
    : new Response(body, { headers: { 'content-type': 'text/markdown; charset=utf-8',
      'x-cubeone-rule-optional': 'true' } });
  assert.deepEqual(await loadRouterRules(settings(fetchRule(source))), [{ ...item, markdown: source }]);
  const withEmptyPaths = source.replace('optional:', 'pfade:\noptional:');
  assert.deepEqual(await loadRouterRules(settings(fetchRule(withEmptyPaths))),
    [{ ...item, markdown: withEmptyPaths }]);
  const windowsSource = `\uFEFF${source.replace(/\n/g, '\r\n')}`;
  assert.deepEqual(await loadRouterRules(settings(fetchRule(windowsSource))),
    [{ ...item, markdown: windowsSource.replace(/^\uFEFF/, '') }]);
  for (const invalid of [
    source.replace('quoted', 'changed'),
    source.replace('optional: true', 'optional: false'),
    source.replace('optional: true\n', ''),
    source.replace('optional: true', 'pfade:\n  - "*.js"\noptional: true'),
    source.replace('optional: true', 'inhalt: "x"\noptional: true'),
    source.replace('titel:', 'titel: "duplicate"\ntitel:'),
    source.replace('body', ''),
  ]) {
    await assert.rejects(loadRouterRules(settings(fetchRule(invalid))), /Router rules unavailable/);
  }
});

test('accepts independent nonempty plain headings and listing titles', async () => {
  const cases = [
    { title: 'General', heading: 'General' },
    { title: 'General', heading: 'General - additional context' },
    { title: 'fallback', heading: 'Specific standard' },
  ];
  for (const { title, heading } of cases) {
    const item = { ...entry('fallback'), title };
    const fetchRule = (body) => async (url) => url.endsWith('/v1/rules') ? listing([item])
      : new Response(body, { headers: { 'content-type': 'text/markdown; charset=utf-8',
        'x-cubeone-rule-optional': 'false' } });
    const source = `# ${heading}\n\nBody`;
    assert.deepEqual(await loadRouterRules(settings(fetchRule(source))), [{ ...item, markdown: source }]);
  }
});

test('rejects empty, missing or invalid plain headings and titles', async () => {
  const item = entry('fallback');
  for (const source of ['# \n\nBody', '#    \n\nBody', '# bad\u0000title\n\nBody', 'Body', '## Title\n\nBody']) {
    const fetchRule = async (url) => url.endsWith('/v1/rules') ? listing([item])
      : new Response(source, { headers: { 'content-type': 'text/markdown',
        'x-cubeone-rule-optional': 'false' } });
    await assert.rejects(loadRouterRules(settings(fetchRule)), /^Error: Router rules unavailable$/);
  }
  for (const title of ['', '  ', 'bad\u0000title']) {
    await assert.rejects(loadRouterRules(settings(async () => listing([{ ...item, title }]))),
      /^Error: Router rules unavailable$/);
  }
});

test('rejects every alternate origin before retrieving credentials or calling a fetch wrapper', async () => {
  const invalid = [
    'https://mock.invalid', 'https://127.0.0.1', 'https://169.254.169.254',
    'https://router.cubeone.de.evil.invalid', 'https://router.cubeone.de@evil.invalid',
    'https://router.cubeone.de:444', 'https://router.cubeone.de/',
    'https://router.cubeone.de?x=1', 'https://router.cubeone.de#fragment',
  ];
  for (const baseURL of invalid) {
    let calls = 0;
    const wrapper = async () => { calls += 1; throw new Error('must not fetch'); };
    const token = () => { calls += 1; return 'test-key'; };
    const subject = () => { calls += 1; return principal; };
    await assert.rejects(loadRouterRules({ fetch: wrapper, token, subject, baseURL }),
      /Router rules unavailable/);
    assert.equal(calls, 0);
  }
});

test('failed download stops scheduling more work and never returns a partial ruleset', async () => {
  const rules = Array.from({ length: 20 }, (_, index) => entry(`r${index}`));
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/v1/rules')) return listing(rules);
    if (url.endsWith('/r0.md')) return new Response('invalid', { status: 500 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    return markdown('unused');
  };
  await assert.rejects(loadRouterRules(settings(fetch)), /Router rules unavailable/);
  assert.ok(calls.length <= 5);
  const count = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, count);
});

test('timeouts cover a stalled response body and errors conceal its contents', async () => {
  let cancelled = false;
  const fetch = async (url) => {
    if (url.endsWith('/v1/rules')) return listing([entry('x')]);
    return new Response(new ReadableStream({
      pull() { return new Promise(() => {}); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/markdown', 'x-cubeone-rule-optional': 'false' } });
  };
  await assert.rejects(loadRouterRules({ ...settings(fetch), timeoutMs: 20 }), /Router rules unavailable/);
  assert.equal(cancelled, true);
});

test('accepts quoted media type parameters including escaped characters and semicolons', async () => {
  const response = new Response('{"rules":[]}', { headers: {
    'content-type': 'application/json; note="a;b\\\"c"; charset="UTF-8"',
  } });
  assert.deepEqual(await loadRouterRules(settings(async () => response)), []);
});

test('rejects altered URLs and unsupported media type parameters', async () => {
  const moved = listing([]);
  Object.defineProperty(moved, 'url', { value: 'https://evil.invalid/v1/rules' });
  await assert.rejects(loadRouterRules(settings(async () => moved)), /Router rules unavailable/);
  const nonUtf = new Response('{"rules":[]}', { headers: { 'content-type': 'application/json; charset=latin1' } });
  await assert.rejects(loadRouterRules(settings(async () => nonUtf)), /Router rules unavailable/);
});
