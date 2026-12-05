import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlugin } from '../server.js';

const baseURL = 'https://router.example';
const chatURL = `${baseURL}/v1/chat/completions`;
const model = { providerID: 'cubeone-router', id: 'cubeone/auto-eu' };
const completed = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const request = () => new Request(chatURL, {
  method: 'POST', body: JSON.stringify({ model: model.id, messages: [], stream: true }),
});
const response = (body = completed) => new Response(body, {
  headers: { 'content-type': 'text/event-stream' },
});

async function setup() {
  const hooks = {};
  let fetchCalls = 0;
  let provider;
  const ctx = {
    provider: { transform: async (callback) => callback({ update: (id, update) => {
      assert.equal(id, 'cubeone-router');
      provider = { settings: { other: 'kept' } };
      update(provider);
    } }) },
    session: {
      hook: async (name, callback, options) => { hooks[name] = { callback, options }; },
      get: () => { throw new Error('session lookup must not run'); },
    },
    get rpc() { throw new Error('RPC must not be accessed'); },
  };
  const cleanup = await createPlugin({ baseURL,
    fetch: async () => { fetchCalls += 1; throw new Error('pin read must not run'); },
    token: () => 'test-token', subject: async () => 'synthetic_principal_123456789',
  }).setup(ctx);
  return { hooks, provider, cleanup, fetchCalls: () => fetchCalls };
}

test('release exports only the server plugin', async () => {
  assert.ok((await import('cubeone-router/server')).default);
  for (const path of ['cubeone-router/rpc', 'cubeone-router/gui-experimental']) {
    await assert.rejects(import(path), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  }
});

test('setup, overlapping requests and streams do not access RPC, session lookup or pin reads', async () => {
  const env = await setup();
  assert.deepEqual(env.provider.settings, { other: 'kept', timeout: false, headerTimeout: 130000,
    chunkTimeout: false, transport: 'http', encoding: 'none' });
  const first = { sessionID: 'ses_a', model, kind: 'primary', request: request(), response: response() };
  const second = { sessionID: 'ses_a', model, kind: 'generate', request: request(), response: response() };
  const title = { sessionID: 'ses_a', model, kind: 'title', request: request(), response: response() };
  await Promise.all([first, second, title].map((event) => env.hooks['http.request'].callback(event)));
  assert.equal(first.request.headers.get('x-cubeone-conversation'), 'ses_a');
  assert.equal(second.request.headers.get('x-cubeone-conversation'), 'ses_a');
  assert.equal(title.request.headers.get('x-cubeone-conversation'), 'title_ses_a');
  for (const event of [first, second, title]) {
    assert.equal(event.request.headers.get('authorization'), 'Bearer test-token');
    assert.equal(event.request.headers.get('x-cubeone-subject'), 'synthetic_principal_123456789');
    assert.equal(event.request.redirect, 'error');
    await env.hooks['http.response'].callback(event);
    assert.equal(await event.response.text(), completed);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.fetchCalls(), 0);
  env.cleanup?.();
});

test('response guards and retry policy work without GUI or RPC', async () => {
  const env = await setup();
  const event = { sessionID: 'ses_a', model, kind: 'primary', request: request(),
    response: response('data: [DONE]\n\n') };
  await env.hooks['http.request'].callback(event);
  await env.hooks['http.response'].callback(event);
  await assert.rejects(event.response.text(), { message: 'Router stream incomplete' });
  const failure = { sessionID: 'ses_a', model, kind: 'primary', request: request(),
    response: new Response('synthetic-secret', { status: 503 }) };
  await env.hooks['http.request'].callback(failure);
  await env.hooks['http.response'].callback(failure);
  assert.equal(failure.response.status, 503);
  assert.doesNotMatch(await failure.response.text(), /synthetic-secret/);
  const retry = { model, error: { status: 503 } };
  await env.hooks.retry.callback(retry);
  assert.deepEqual(retry.decision, { retry: false });
  assert.equal(env.fetchCalls(), 0);
  env.cleanup?.();
});
