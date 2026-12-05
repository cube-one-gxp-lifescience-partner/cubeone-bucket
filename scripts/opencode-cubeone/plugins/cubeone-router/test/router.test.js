import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../router.js';
import { createPlugin } from '../server.js';

const baseURL = 'https://router.example';
const chatURL = `${baseURL}/v1/chat/completions`;
const sessionID = 'ses_123';
const model = { providerID: 'cubeone-router', id: 'cubeone/auto-eu' };
const completed = [
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n',
].join('');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const request = (url = chatURL) => new Request(url, { method: 'POST', body: JSON.stringify({ model: 'cubeone/auto-eu', messages: [], stream: true }) });
const response = (body, url = chatURL) => {
  const value = new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  Object.defineProperty(value, 'url', { value: url });
  return value;
};
const setup = async (overrides = {}) => {
  const hooks = {};
  const calls = [];
  const ctx = {
    provider: { transform: async (callback) => callback({ update: () => {} }) },
    session: { hook: async (name, callback, options) => { hooks[name] = { callback, options }; } },
  };
  const fetch = async (url, options) => {
    calls.push({ url, options });
    throw new Error('unexpected pin read');
  };
  const plugin = createPlugin({ baseURL, fetch, token: () => 'test-token', subject: async () => 'synthetic_principal_123456789', ...overrides });
  const cleanup = await plugin.setup(ctx);
  return { hooks, calls, cleanup, ctx };
};

test('request scoped to router and checks URL, method and conversation before inserting ID', async () => {
  const { hooks } = await setup();
  const hook = hooks['http.request'];
  assert.deepEqual(hook.options, { providerID: 'cubeone-router' });
  const event = { sessionID, model, kind: 'primary', request: request() };
  await hook.callback(event);
  assert.equal(event.request.headers.get('x-cubeone-conversation'), 'ses_123');
  assert.equal(event.request.redirect, 'error');
  const foreign = { sessionID, model: { providerID: 'openrouter', id: 'auto' }, request: request('https://openrouter.ai/v1/chat/completions') };
  await hook.callback(foreign);
  assert.equal(foreign.request.headers.get('x-cubeone-conversation'), null);
  for (const bad of [request('https://openrouter.ai/v1/chat/completions'), request(`${chatURL}?x=1`), new Request(chatURL)]) {
    await assert.rejects(() => hook.callback({ sessionID, model, request: bad }));
  }
  await assert.rejects(() => hook.callback({ sessionID: '../x', model, request: request() }));
  const conflicting = request();
  conflicting.headers.set('x-cubeone-conversation', 'oc_someone_else');
  await assert.rejects(() => hook.callback({ sessionID, model, request: conflicting }));
});

test('base URL fails closed', () => {
  for (const base of ['http://localhost:80', 'http://127.0.0.2', 'https://user:pass@example.com', 'https://example.com/v1', 'https://example.com/?x=1', 'https://openrouter.ai', 'https://eu.api.openrouter.ai']) {
    assert.throws(() => createRouter({ baseURL: base, fetch: () => {}, token: () => '', subject: () => '' }));
  }
  assert.doesNotThrow(() => createRouter({ baseURL: 'http://127.0.0.1:8080', fetch: () => {}, token: () => '', subject: () => '' }));
});

test('response is passed byte for byte only after DONE without a pin read', async () => {
  const env = await setup();
  let source;
  const body = new ReadableStream({ start(controller) { source = controller; } });
  const event = { sessionID, model, kind: 'primary', request: request(), response: response(body) };
  await env.hooks['http.request'].callback(event);
  await env.hooks['http.response'].callback(event);
  const reader = event.response.body.getReader();
  const expected = new TextEncoder().encode(completed);
  source.enqueue(expected);
  assert.deepEqual((await reader.read()).value, expected);
  assert.equal((await reader.read()).done, true);
  await tick();
  assert.equal(env.calls.length, 0);
});

test('cancellation, faults, bad response URLs and unsuccessful GET never publish', async () => {
  const env = await setup({ fetch: async () => new Response('{}', { status: 403 }) });
  let source;
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) { source = controller; }, cancel() { cancelled = true; } });
  const event = { sessionID, model, kind: 'primary', request: request(), response: response(stream) };
  await env.hooks['http.response'].callback(event);
  await event.response.body.cancel();
  assert.equal(cancelled, true);
  const broken = new ReadableStream({ start(controller) { controller.error(new Error('broken')); } });
  const failed = { sessionID, model, kind: 'primary', request: request(), response: response(broken) };
  await env.hooks['http.response'].callback(failed);
  await assert.rejects(() => failed.response.text());
  const foreign = { sessionID, model, kind: 'primary', request: request(), response: response('x', 'https://elsewhere.example/v1/chat/completions') };
  await assert.rejects(() => env.hooks['http.response'].callback(foreign));
  const badGet = { sessionID, model, kind: 'primary', request: request(), response: response(completed) };
  await env.hooks['http.request'].callback(badGet);
  await env.hooks['http.response'].callback(badGet);
  await badGet.response.text();
  await tick();
  assert.equal(env.calls.length, 0);
});

test('pin reads require a valid authenticated router response', async () => {
  const calls = [];
  const pinURL = `${baseURL}/v1/conversations/${sessionID}/pin`;
  const reply = (body, url = pinURL) => {
    const value = new Response(body, { status: 200 });
    Object.defineProperty(value, 'url', { value: url });
    return value;
  };
  const make = (fetch) => createRouter({ baseURL, fetch, token: () => 'fake-key',
    subject: async () => 'synthetic_principal_123456789' });
  const valid = make(async (url, options) => {
    calls.push({ url, options });
    return reply(JSON.stringify({ pin: { model: 'vendor/model-1', tag: 'private' } }));
  });
  assert.deepEqual(await valid.getPin(sessionID), { model: 'vendor/model-1', tag: 'private' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, pinURL);
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers.authorization, 'Bearer fake-key');
  await assert.rejects(valid.getPin('../x'));
  assert.equal(calls.length, 1);
  assert.equal(await make(async () => reply('{"pin":null}')).getPin(sessionID), null);
  for (const fetch of [
    async () => reply(JSON.stringify({ pin: { model: 42, tag: 'x' } })),
    async () => reply('{"pin":null}', 'https://elsewhere.example/pin'),
    async () => new Response('{"pin":null}', { status: 403 }),
    async () => reply('x'.repeat(20000)),
  ]) {
    await assert.rejects(make(fetch).getPin(sessionID));
  }
});

test('stream requests are required before credentials are resolved', async () => {
  let credentialsCalled = false;
  const router = createRouter({ baseURL, fetch: async () => {},
    token: () => { credentialsCalled = true; return 'fake-key'; },
    subject: async () => 'synthetic_principal_123456789' });
  for (const stream of [false, null, 'true', undefined]) {
    const original = new Request(chatURL, { method: 'POST', body: JSON.stringify({
      model: 'cubeone/auto-eu', messages: [], stream,
    }) });
    await assert.rejects(router.prepare(sessionID, original));
  }
  assert.equal(credentialsCalled, false);
});

test('successful streams do not expose upstream headers or status text', async () => {
  const router = createRouter({ baseURL, fetch: async () => {}, token: () => 'fake-key',
    subject: async () => 'synthetic_principal_123456789' });
  const original = new Response(completed, { status: 200, statusText: 'synthetic-secret',
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-secret': 'synthetic-secret',
      'set-cookie': 'synthetic-secret', 'content-length': '123', 'cache-control': 'public' } });
  const safe = router.wrap(sessionID, original, () => {});
  assert.equal(safe.statusText, 'OK');
  assert.deepEqual([...safe.headers.entries()], [
    ['cache-control', 'no-store'], ['content-type', 'text/event-stream'],
    ['x-accel-buffering', 'no'],
  ]);
  assert.match(await safe.text(), /\[DONE\]/);
});

test('non-200 router responses preserve status and safe retry metadata without leaking response data', async () => {
  const router = createRouter({ baseURL, fetch: async () => {}, token: () => 'fake-key',
    subject: async () => 'synthetic_principal_123456789' });
  for (const status of [422, 429, 502, 503]) {
    const original = new Response('synthetic-key and synthetic-prompt', {
      status, statusText: 'synthetic-key',
      headers: { 'retry-after': '17', 'retry-after-ms': '2100', 'x-should-retry': 'true',
        'x-secret': 'synthetic-key', 'content-type': 'text/plain' },
    });
    const safe = router.wrap(sessionID, original, () => {});
    assert.equal(safe.status, status);
    assert.equal(safe.headers.get('retry-after'), '17');
    assert.equal(safe.headers.get('retry-after-ms'), '2100');
    assert.equal(safe.headers.get('x-should-retry'), [422, 503].includes(status) ? 'false' : null);
    assert.equal(safe.headers.get('x-secret'), null);
    assert.ok(!safe.statusText.includes('synthetic-key'));
    assert.ok(!(await safe.text()).includes('synthetic-key'));
  }
  const badHeaders = new Response('synthetic-key', { status: 503,
    headers: { 'retry-after': 'synthetic-key', 'retry-after-ms': 'synthetic-key' } });
  const safe = router.wrap(sessionID, badHeaders, () => {});
  assert.equal(safe.headers.get('retry-after'), null);
  assert.equal(safe.headers.get('retry-after-ms'), null);
});

test('guard bounds idle time, resets on incoming bytes and propagates cancellation', async () => {
  const router = createRouter({ baseURL, fetch: async () => {}, token: () => 'fake-key',
    subject: async () => 'synthetic_principal_123456789', streamIdleTimeout: 100 });
  let cancelled = false;
  const stalled = new ReadableStream({ cancel() { cancelled = true; } });
  const guarded = router.wrap(sessionID, response(stalled), () => {});
  await assert.rejects(guarded.text(), { message: 'Router stream incomplete' });
  assert.equal(cancelled, true);

  let source;
  const stream = new ReadableStream({ start(controller) { source = controller; } });
  const progress = router.wrap(sessionID, response(stream), () => {});
  const output = progress.text();
  source.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
  await new Promise((resolve) => setTimeout(resolve, 60));
  source.enqueue(new TextEncoder().encode(': keepalive\n\n'));
  await new Promise((resolve) => setTimeout(resolve, 60));
  source.enqueue(new TextEncoder().encode(completed));
  assert.match(await output, /\[DONE\]/);

  let aborted = false;
  const abortable = new ReadableStream({ cancel() { aborted = true; } });
  const abortedResponse = router.wrap(sessionID, response(abortable), () => {});
  await abortedResponse.body.cancel();
  assert.equal(aborted, true);
});

test('caller abort signal remains effective on the prepared request', async () => {
  const router = createRouter({ baseURL, fetch: async () => {}, token: () => 'fake-key',
    subject: async () => 'synthetic_principal_123456789' });
  const controller = new AbortController();
  const original = new Request(chatURL, { method: 'POST', signal: controller.signal,
    body: JSON.stringify({ model: 'cubeone/auto-eu', messages: [], stream: true }) });
  const prepared = await router.prepare(sessionID, original);
  assert.equal(prepared.signal.aborted, false);
  controller.abort();
  assert.equal(prepared.signal.aborted, true);
});
