import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRouterRules } from '../router-rules.js';

const principal = 'a'.repeat(22);
const rule = {
  name: 'python', title: 'Python Coding Standards', paths: ['**/*.py'],
  content: 'import\\s+fastapi', optional: false, path: '/v1/rules/python.md',
};
const markdown = `---\ntitel: "Python Coding Standards"\npfade:\n  - "**/*.py"\ninhalt: "import\\\\s+fastapi"\noptional: false\n---\nRule text`;
const simple = { name: 'plain', title: 'Plain', paths: [], content: null,
  optional: true, path: '/v1/rules/plain.md' };
const options = (fetch) => ({ fetch, token: () => 'fake-token', subject: async () => principal });
const json = (body, init = {}) => new Response(body, { headers: { 'content-type': 'application/json' }, ...init });
const md = (body = markdown, optional = 'false', init = {}) => new Response(body, {
  headers: { 'content-type': 'text/markdown; charset=utf-8', 'x-cubeone-rule-optional': optional }, ...init,
});

function mock(list = [rule], response = () => md()) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return url.endsWith('/v1/rules') ? json(JSON.stringify({ rules: list })) : response(url);
  };
  return { calls, fetch };
}

test('lists first, then downloads all supplied paths and returns validated in-memory rules', async () => {
  const network = mock([rule, simple], (url) => url.endsWith('/plain.md')
    ? md('# Plain\n\nBody', 'true') : md());
  const result = await loadRouterRules(options(network.fetch));
  assert.deepEqual(result, [
    { ...rule, markdown },
    { ...simple, markdown: '# Plain\n\nBody' },
  ]);
  assert.deepEqual(network.calls.map(({ url }) => url), [
    'https://router.cubeone.de/v1/rules',
    'https://router.cubeone.de/v1/rules/python.md',
    'https://router.cubeone.de/v1/rules/plain.md',
  ]);
  for (const { init } of network.calls) {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer fake-token');
    assert.equal(init.headers['x-cubeone-subject'], principal);
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test('rejects ambiguous or unsafe listings before downloading any rule', async () => {
  const badLists = [
    [rule, rule], [{ ...rule, name: '../bad' }], [{ ...rule, name: 'Python' }],
    [{ ...rule, path: '/v1/rules/python.md?x=1' }],
    [{ ...rule, path: 'https://evil.invalid/v1/rules/python.md' }],
    [{ ...rule, path: 'https://router.cubeone.de/v1/rules/python.md' }],
    [{ ...rule, path: '//evil.invalid/v1/rules/python.md' }],
    [{ ...rule, path: '/v1/rules/%70ython.md' }],
    [{ ...rule, path: '/v1/rules/python.md#fragment' }],
    [{ ...rule, path: '/v1/rules/../python.md' }],
    [{ ...rule, path: '/v1/rules/other.md' }],
    [{ ...rule, optional: 'false' }], [{ ...rule, paths: Array(33).fill('x') }],
    [{ ...rule, paths: ['x'.repeat(201)] }], [{ ...rule, content: 'x'.repeat(1001) }],
    [{ ...rule, content: '[' }], Array(257).fill(rule),
  ];
  for (const list of badLists) {
    const network = mock(list);
    await assert.rejects(loadRouterRules(options(network.fetch)), /^Error: Router rules unavailable$/);
    assert.equal(network.calls.length, 1);
  }
});

test('rejects malformed, duplicate-key or non-JSON listing responses', async () => {
  for (const body of ['bad', '{"rules":[],"rules":[]}', '{"rules":[{"name":"x","name":"y"}]}']) {
    let calls = 0;
    await assert.rejects(loadRouterRules(options(async () => { calls += 1; return json(body); })),
      /^Error: Router rules unavailable$/);
    assert.equal(calls, 1);
  }
});

test('rejects mismatched or malformed rule metadata and missing bodies', async () => {
  const cases = [
    md(markdown, 'true'), md(markdown, 'FALSE'), md(markdown, 'false', { status: 404 }),
    md(markdown, 'false', { headers: { 'content-type': 'text/plain', 'x-cubeone-rule-optional': 'false' } }),
    md(markdown.replace('Python Coding Standards', 'Other')),
    md(markdown.replace('**/*.py', '**/*.js')),
    md(markdown.replace('false\n---', 'true\n---')),
    md(markdown.replace('import\\\\s+fastapi', 'other')),
    md(markdown.replace('titel:', 'titel: invalid\ntitel:')),
    md(markdown.replace('"**/*.py"', '"broken\\q"')),
    md(markdown.replace('Rule text', '')),
    md('x'.repeat(256 * 1024 + 1)),
  ];
  for (const response of cases) {
    const network = mock([rule], () => response);
    await assert.rejects(loadRouterRules(options(network.fetch)), /^Error: Router rules unavailable$/);
  }
  const network = mock([simple], () => md('# \n\nBody', 'true'));
  await assert.rejects(loadRouterRules(options(network.fetch)), /^Error: Router rules unavailable$/);
});

test('does not leak upstream errors, secrets or rule text', async () => {
  const secret = 'fake-secret-do-not-log';
  await assert.rejects(loadRouterRules({ ...options(async () => { throw new Error(secret); }), token: () => secret }),
    (error) => error.message === 'Router rules unavailable' && !error.stack.includes(secret));
});

test('enforces origin, redirects, response URLs and credential validity', async () => {
  for (const baseURL of ['http://router.cubeone.de', 'https://router.cubeone.de/path',
    'https://evil.invalid/?secret=x', 'https://router.cubeone.de#x']) {
    await assert.rejects(loadRouterRules({ ...options(globalThis.fetch), baseURL }), /Router rules unavailable/);
  }
  await assert.rejects(loadRouterRules({ ...options(async () => json('{}')), token: () => 'bad\nsecret' }),
    /Router rules unavailable/);
  const moved = new Response('{"rules":[]}', { headers: { 'content-type': 'application/json' } });
  Object.defineProperty(moved, 'redirected', { value: true });
  await assert.rejects(loadRouterRules(options(async () => moved)), /Router rules unavailable/);
  const network = mock([]);
  assert.deepEqual(await loadRouterRules({ ...options(network.fetch), baseURL: 'https://router.cubeone.de' }), []);
});

test('limits concurrent downloads and enforces timeout even with an uncooperative fetch', async () => {
  const list = Array.from({ length: 10 }, (_, index) => ({
    name: `r${index}`, title: `R${index}`, paths: [], content: null, optional: true,
    path: `/v1/rules/r${index}.md`,
  }));
  let active = 0;
  let peak = 0;
  const network = mock(list, async (url) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    const entry = list.find((item) => url.endsWith(item.path));
    return md(`# ${entry.title}\n\nBody`, 'true');
  });
  assert.equal((await loadRouterRules(options(network.fetch))).length, 10);
  assert.ok(peak <= 4);
  await assert.rejects(loadRouterRules({ ...options(() => new Promise(() => {})), timeoutMs: 20 }),
    /Router rules unavailable/);
});
