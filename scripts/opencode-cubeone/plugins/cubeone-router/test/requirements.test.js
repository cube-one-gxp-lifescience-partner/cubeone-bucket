import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../router.js';
import { createPlugin } from '../server.js';
import { parsePrincipal } from '../principal.js';
import { resolveRouterKey } from '../key.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const id = 'synthetic_principal_123456789';
const chat = 'https://router.cubeone.de/v1/chat/completions';
const router = () => createRouter({ baseURL: 'https://router.cubeone.de', fetch: async () => new Response('{"pin":null}'), token: () => 'fake-key', subject: async () => id });
const req = (body) => new Request(chat, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const body = { model: 'cubeone/auto-eu', messages: [], stream: true };
const bytes = (text) => new TextEncoder().encode(text);
const response = (text) => {
  const result = new Response(text, { headers: { 'content-type': 'text/event-stream' } });
  Object.defineProperty(result, 'url', { value: chat });
  return result;
};

test('principal is exact, ambiguous and unsupported SSH features fail closed', () => {
  assert.equal(parsePrincipal(`Host test\n  SetEnv CUBEONE_PRINCIPAL=${id}\n`), id);
  for (const text of ['', `SetEnv CUBEONE_PRINCIPAL=${id}\nSetEnv CUBEONE_PRINCIPAL=${id}`, `Include other\nSetEnv CUBEONE_PRINCIPAL=${id}`, `Match all\nSetEnv CUBEONE_PRINCIPAL=${id}`, 'SetEnv CUBEONE_PRINCIPAL=${other}', 'SetEnv CUBEONE_PRINCIPAL=bad']) {
    assert.throws(() => parsePrincipal(text));
  }
});

test('all request kinds are isolated correctly and unsupported fields are removed', async () => {
  const instance = router();
  for (const kind of ['primary', 'compaction', 'generate', 'title']) {
    const result = await instance.prepare('ses_123', req({ ...body, provider: 'bad', models: ['bad'], store: false, max_tokens: 999999 }), kind);
    const sent = await result.json();
    assert.equal(result.headers.get('x-cubeone-subject'), id);
    assert.equal(result.headers.get('authorization'), 'Bearer fake-key');
    assert.equal(result.headers.get('x-cubeone-conversation'), kind === 'title' ? 'title_ses_123' : 'ses_123');
    assert.equal(sent.max_tokens, 65536);
    assert.equal(sent.provider, undefined);
    assert.equal(sent.models, undefined);
    assert.equal(sent.store, undefined);
  }
});

test('the auto model and the seven subagent model IDs are accepted, everything else is not', async () => {
  const roles = ['architect', 'developer', 'explore', 'general', 'quick', 'researcher', 'reviewer'];
  for (const model of ['cubeone/auto-eu', ...roles.map((role) => `cubeone/${role}`)]) {
    const sent = await (await router().prepare('ses_123', req({ ...body, model }))).json();
    assert.equal(sent.model, model);
  }
  for (const model of ['cubeone/orchestrator', 'cubeone/ask', 'cubeone/nope', 'architect', '']) {
    await assert.rejects(router().prepare('ses_123', req({ ...body, model })));
  }
});

test('tool parameter schemas lose only the JSON Schema dialect marker', async () => {
  const parameters = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { a: { type: 'string' } } };
  const tools = [
    { type: 'function', function: { name: 'one', strict: false, parameters } },
    { type: 'function', function: { name: 'two', parameters: { type: 'object' } } },
  ];
  const result = await router().prepare('ses_123', req({ ...body, tools }));
  const sent = await result.json();
  assert.deepEqual(sent.tools, [
    { type: 'function', function: { name: 'one', strict: false, parameters: { type: 'object', properties: { a: { type: 'string' } } } } },
    tools[1],
  ]);
  await assert.rejects(router().prepare('ses_123', req({ ...body, tools: {} })));
});

test('more than 100 tools are rejected with a readable reason and failures show the status', async () => {
  const tool = (n) => ({ type: 'function', function: { name: `t${n}`, parameters: { type: 'object' } } });
  const tools = Array.from({ length: 100 }, (_, n) => tool(n));
  await router().prepare('ses_123', req({ ...body, tools }));
  await assert.rejects(router().prepare('ses_123', req({ ...body, tools: [...tools, tool(100)] })),
    /at most 100 tools, this request has 101/);
  const failed = router().wrap('ses_123', Object.defineProperty(new Response('x', { status: 422 }), 'url', { value: chat }), () => {});
  assert.match(await failed.text(), /Router request failed \(HTTP 422\)/);
});

test('every variant is mapped to one reasoning effort so thinking stays readable', async () => {
  for (const extra of [{}, { reasoning_effort: 'high' }, { reasoning: { effort: 'medium' } }]) {
    const sent = await (await router().prepare('ses_123', req({ ...body, ...extra }))).json();
    assert.equal(sent.reasoning_effort, 'low');
    assert.equal(sent.reasoning, undefined);
  }
  await assert.rejects(router().prepare('ses_123', req({ ...body, reasoning: {}, reasoning_effort: 'low' })));
});

test('history loses the reasoning fields that the router rejects', async () => {
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'a', reasoning_text: 'why', reasoning_opaque: 'blob' },
    { role: 'assistant', content: 'b', reasoning_text: 'x', reasoning_content: 'kept', reasoning_details: [] },
    { role: 'assistant', content: 'c', reasoning_opaque: 'blob' },
  ];
  const sent = await (await router().prepare('ses_123', req({ ...body, messages }))).json();
  assert.deepEqual(sent.messages, [
    messages[0],
    { role: 'assistant', content: 'a', reasoning_content: 'why' },
    { role: 'assistant', content: 'b', reasoning_content: 'kept', reasoning_details: [] },
    { role: 'assistant', content: 'c' },
  ]);
});

test('the router key comes from the environment first and then from the user key file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'router-key-'));
  try {
    await mkdir(join(root, 'opencode'));
    const environment = { XDG_CONFIG_HOME: root };
    const home = () => join(root, 'missing');
    const registry = () => undefined;
    assert.equal(resolveRouterKey({ environment, home, registry }), undefined);
    await writeFile(join(root, 'opencode', 'router.key'), 'file-key\n');
    assert.equal(resolveRouterKey({ environment, home, registry }), 'file-key');
    assert.equal(resolveRouterKey({ environment, home, registry: () => 'reg-key' }), 'reg-key');
    assert.equal(resolveRouterKey({
      environment: { ...environment, MODEL_ROUTER_KEY: 'env-key' }, home, registry: () => 'reg-key',
    }), 'env-key');
    await mkdir(join(root, 'home', '.config', 'opencode'), { recursive: true });
    await writeFile(join(root, 'home', '.config', 'opencode', 'router.key'), 'home-key');
    assert.equal(resolveRouterKey({ environment, home: () => join(root, 'home'), registry }), 'home-key');
    await writeFile(join(root, 'opencode', 'router.key'), 'x'.repeat(5000));
    assert.equal(resolveRouterKey({ environment, home, registry }), undefined);
    await writeFile(join(root, 'opencode', 'router.key'), ' \n');
    assert.equal(resolveRouterKey({ environment, home, registry }), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the tool limit reason reaches the user while other failures stay generic', async () => {
  const plugin = createPlugin({ fetch: async () => new Response(''), token: () => 'fake-key',
    subject: async () => id });
  const hooks = {};
  await plugin.setup({ provider: { transform: async () => {} },
    session: { hook: async (name, handler) => { hooks[name] = handler; } } });
  const tool = (n) => ({ type: 'function', function: { name: `t${n}`, parameters: { type: 'object' } } });
  const event = (value) => ({ model: { providerID: 'cubeone-router', id: 'cubeone/auto-eu' },
    sessionID: 'ses_123', kind: 'primary', request: req(value) });
  await assert.rejects(hooks['http.request'](event({ ...body, tools: Array.from({ length: 101 }, (_, n) => tool(n)) })),
    /at most 100 tools/);
  await assert.rejects(hooks['http.request'](event({ ...body, stream: false })), /^Error: Router operation unavailable$/);
  const role = { ...event({ ...body, model: 'cubeone/developer' }) };
  role.model = { providerID: 'cubeone-router', id: 'cubeone/developer' };
  await hooks['http.request'](role);
  assert.equal((await role.request.json()).model, 'cubeone/developer');
  const unknown = event({ ...body, model: 'cubeone/orchestrator' });
  unknown.model = { providerID: 'cubeone-router', id: 'cubeone/orchestrator' };
  await assert.rejects(hooks['http.request'](unknown), /^Error: Router operation unavailable$/);
});

test('stream tools and finish are not exposed before a complete DONE event', async () => {
  const instance = router();
  let controller;
  const stream = new ReadableStream({ start(value) { controller = value; } });
  const raw = response(stream);
  const guarded = instance.wrap('ses_123', raw, () => {});
  const reader = guarded.body.getReader();
  const pending = reader.read();
  let complete = false;
  pending.then(() => { complete = true; });
  controller.enqueue(bytes('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"x","function":{"name":"test","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(complete, false);
  controller.enqueue(bytes('data: [DO'));
  controller.enqueue(bytes('NE]\n\n'));
  controller.close();
  const first = await pending;
  assert.equal(first.done, false);
  const text = new TextDecoder().decode(first.value);
  assert.match(text, /tool_calls/);
  assert.match(text, /\[DONE\]/);
});

test('EOF after finish_reason without DONE fails without emitting tool bytes', async () => {
  const instance = router();
  const guarded = instance.wrap('ses_123', response('data: {"choices":[{"delta":{"tool_calls":[]},"finish_reason":"tool_calls"}]}\n\n'), () => {});
  await assert.rejects(() => guarded.text());
});

test('error frames and incomplete or invalid finish reasons never complete a stream', async () => {
  const instance = router();
  const finish = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
  const done = 'data: [DONE]\n\n';
  const invalid = [
    done,
    `data: {"error":{"message":"synthetic-secret"}}\n\n${done}`,
    `data: {"error":{"message":"synthetic-secret"}}\r\r${finish}${done}`,
    `event: error\n\n${finish}${done}`,
    `event: error\ndata: {"message":"synthetic-secret"}\n\n${finish}${done}`,
    `data: {"choices":[{"finish_reason":null}]}\n\n${done}`,
    `data: {"choices":[{"finish_reason":"network_error"}]}\n\n${done}`,
    `data: {"choices":[{"finish_reason":"content_filter"}]}\n\n${done}`,
    `data: {"choices":[{"finish_reason":"bogus"}]}\n\n${done}`,
    `data: not-json\n\n${finish}${done}`,
    `${finish}data: {"error":{"message":"synthetic-secret"}}\n\n${done}`,
    `${finish}${done}data: {"error":{"message":"synthetic-secret"}}\n\n`,
    `${finish}${finish}${finish}${done}`,
    `data: {"choices":[{"index":1,"finish_reason":"stop"}]}\n\n${done}`,
    `data: {"choices":[{"delta":42,"finish_reason":"stop"}]}\n\n${done}`,
    `data: {"choices":[{"delta":{"tool_calls":"bad"},"finish_reason":"tool_calls"}]}\n\n${done}`,
  ];
  for (const input of invalid) {
    let completed = false;
    let failed = false;
    const guarded = instance.wrap('ses_123', response(input),
      () => { completed = true; }, () => { failed = true; });
    await assert.rejects(guarded.text(), { message: 'Router stream incomplete' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(completed, false);
    assert.equal(failed, true);
  }
});

test('native-invalid SSE payloads cannot confirm a pin',
  { todo: 'Requires native consumer validation before pin confirmation' }, async () => {
    const input = [
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":"bad"}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const guarded = router().wrap('ses_123', response(input), () => {});
    await assert.rejects(guarded.text());
  });

test('fragmented UTF-8 and SSE lines retain their data through a valid finish and DONE', async () => {
  const instance = router();
  const text = [
    ': keepalive\r\n\r\n',
    'data: {"choices":[{"index":0,"delta":{"content":"Grüße"},"finish_reason":null}]}\r\n\r\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\r\n\r\n',
    'data: {"choices":[],"usage":{"total_tokens":1}}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ].join('');
  const encoded = bytes(text);
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  let completed = false;
  const guarded = instance.wrap('ses_123', response(stream), () => { completed = true; });
  const output = await guarded.text();
  assert.equal(output, text.replace(': keepalive\r\n\r\n', '').replaceAll('\r\n', '\n'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, true);
});

test('retry policy vetoes 503 for the router and allows retry on 422', async () => {
  const hooks = {};
  const ctx = { options: {}, location: { directory: '/fake' }, provider: { transform: async (cb) => cb({ update: () => {} }) }, session: { hook: async (name, cb) => { hooks[name] = cb; }, get: async () => ({ id: 'ses_123', location: { directory: '/fake' } }) }, rpc: { register: async () => ({ events: { emit: async () => {} } }) } };
  await createPlugin({ fetch: async () => new Response('{}'), token: () => 'fake-key', subject: async () => id }).setup(ctx);
  const event503 = { model: { providerID: 'cubeone-router', id: 'cubeone/auto-eu' }, error: { status: 503 }, decision: { retry: true, delay: 0 } };
  await hooks.retry(event503);
  assert.deepEqual(event503.decision, { retry: false });
  const event422 = { model: { providerID: 'cubeone-router', id: 'cubeone/auto-eu' }, error: { status: 422 }, decision: { retry: true, delay: 0 } };
  await hooks.retry(event422);
  assert.deepEqual(event422.decision, { retry: true, delay: 0 });
});
