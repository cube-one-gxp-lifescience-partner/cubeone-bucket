import test from 'node:test';
import assert from 'node:assert/strict';
import { parseContextLimit, CONTEXT_LIMIT_DEFAULT } from '../router.js';
import { createPlugin } from '../server.js';

const baseURL = 'https://router.example';
const chatURL = `${baseURL}/v1/chat/completions`;
const model = { providerID: 'cubeone-router', id: 'cubeone/auto-eu' };
const architect = { providerID: 'cubeone-router', id: 'cubeone/architect' };
const completed = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

test('missing, invalid and non-positive values fall back to the default', () => {
  for (const value of [undefined, null, '', ' ', 'abc', '-1', '0', '1.5', '1e5', '0x10', '99999999999999999999']) {
    assert.equal(parseContextLimit(value), CONTEXT_LIMIT_DEFAULT, String(value));
  }
});

test('valid values are used without a cap', () => {
  assert.equal(parseContextLimit('32768'), 32768);
  assert.equal(parseContextLimit(' 131072 '), 131072);
  assert.equal(parseContextLimit('200000'), 200000);
  assert.equal(parseContextLimit('1000000'), 1000000);
  assert.equal(parseContextLimit('1050000'), 1050000);
});

const setup = async () => {
  const hooks = {};
  const limits = new Map();
  const state = { reloads: 0, transform: undefined };
  const editor = {
    list: () => [model, architect, { providerID: 'other', id: 'x' }],
    update: (providerID, modelID, callback) => {
      const entry = { limit: { context: 1, output: 4096 } };
      callback(entry);
      limits.set(`${providerID}/${modelID}`, entry.limit);
    },
  };
  const ctx = {
    provider: { transform: async (callback) => callback({ update: () => {} }) },
    model: {
      transform: async (callback) => { state.transform = () => callback(editor); },
      reload: async () => { state.reloads += 1; state.transform(); },
    },
    session: { hook: async (name, callback) => { hooks[name] = callback; } },
  };
  await createPlugin({ baseURL, fetch: async () => new Response('{}'), token: () => 'test-token',
    subject: async () => 'synthetic_principal_123456789' }).setup(ctx);
  return { hooks, limits, state };
};

const run = async (hooks, header, target = model) => {
  const headers = { 'content-type': 'text/event-stream' };
  if (header !== undefined) headers['x-cubeone-context-limit'] = header;
  const response = new Response(completed, { status: 200, headers });
  Object.defineProperty(response, 'url', { value: chatURL });
  const request = new Request(chatURL, { method: 'POST', body: JSON.stringify({ model: target.id, messages: [], stream: true }) });
  const event = { sessionID: 'ses_123', model: target, kind: 'primary', request, response };
  await hooks['http.request'](event);
  await hooks['http.response'](event);
  await event.response.text();
};

test('the response header sets the model limit and reloads only on change', async () => {
  const { hooks, limits, state } = await setup();
  await run(hooks, '65536');
  assert.equal(limits.get('cubeone-router/cubeone/auto-eu').context, 65536);
  assert.equal(limits.get('cubeone-router/cubeone/auto-eu').output, 4096);
  assert.equal(state.reloads, 1);
  await run(hooks, '65536');
  assert.equal(state.reloads, 1);
  await run(hooks, '1000000');
  assert.equal(limits.get('cubeone-router/cubeone/auto-eu').context, 1000000);
  assert.equal(state.reloads, 2);
  assert.equal(limits.has('other/x'), false);
});

test('each router model keeps its own context limit from the header', async () => {
  const { hooks, limits } = await setup();
  await run(hooks, '65536');
  await run(hooks, '32768', architect);
  assert.equal(limits.get('cubeone-router/cubeone/auto-eu').context, 65536);
  assert.equal(limits.get('cubeone-router/cubeone/architect').context, 32768);
});

test('a missing header applies the default and a failing reload does not break the response', async () => {
  const { hooks, limits, state } = await setup();
  await run(hooks, undefined);
  assert.equal(limits.get('cubeone-router/cubeone/auto-eu').context, CONTEXT_LIMIT_DEFAULT);
  const reload = state.reloads;
  assert.equal(reload, 1);
});


test('the x-model-used header is exposed through router RPC', async () => {
  const hooks = {};
  const emitted = [];
  let handlers;
  const ctx = {
    provider: { transform: async (callback) => callback({ update: () => {} }) },
    model: { transform: async () => {}, reload: async () => {} },
    rpc: { register: async (_contract, registered) => {
      handlers = registered;
      return { events: { emit: async (name, data) => { emitted.push({ name, data }); } } };
    } },
    session: { hook: async (name, callback) => { hooks[name] = callback; } },
  };
  await createPlugin({ baseURL, fetch: async () => new Response('{"pin":null}'), token: () => 'test-token',
    subject: async () => 'synthetic_principal_123456789' }).setup(ctx);
  await run(hooks, undefined);
  assert.deepEqual(await handlers.getModel({ sessionID: 'ses_123' }), { model: null, revision: 1 });
  const headers = { 'content-type': 'text/event-stream', 'x-model-used': 'anthropic/claude-opus-4-5' };
  const response = new Response(completed, { status: 200, headers });
  Object.defineProperty(response, 'url', { value: chatURL });
  const request = new Request(chatURL, { method: 'POST', body: JSON.stringify({ model: model.id, messages: [], stream: true }) });
  const event = { sessionID: 'ses_123', model, kind: 'primary', request, response };
  await hooks['http.request'](event);
  await hooks['http.response'](event);
  await event.response.text();
  assert.deepEqual(await handlers.getModel({ sessionID: 'ses_123' }), { model: 'anthropic/claude-opus-4-5', revision: 2 });
  assert.deepEqual(emitted, [{ name: 'modelUpdated', data: { sessionID: 'ses_123', model: 'anthropic/claude-opus-4-5', revision: 2 } }]);
});
