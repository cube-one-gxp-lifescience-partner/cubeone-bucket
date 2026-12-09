import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../router.js';
import { createPlugin } from '../server.js';

const baseURL = 'https://router.example';
const chatURL = `${baseURL}/v1/chat/completions`;
const sessionID = 'ses_turn_123';
const model = { providerID: 'cubeone-router', id: 'cubeone/auto-eu' };
const completed = [
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n',
].join('');

const makeRequest = (headers = {}) => new Request(chatURL, {
  method: 'POST',
  headers,
  body: JSON.stringify({ model: model.id, messages: [], stream: true }),
});

const makeResponse = (status = 200) => {
  const value = status === 200
    ? new Response(completed, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    : new Response('rate limited', { status });
  Object.defineProperty(value, 'url', { value: chatURL });
  return value;
};

const setup = async (getSession) => {
  const hooks = {};
  const ctx = {
    provider: { transform: async (callback) => callback({ update: () => {} }) },
    session: {
      hook: async (name, callback) => { hooks[name] = callback; },
      get: getSession,
    },
  };
  await createPlugin({
    baseURL,
    fetch: async () => new Response('{}'),
    token: () => 'test-token',
    subject: async () => 'synthetic_principal_123456789',
  }).setup(ctx);
  return hooks;
};

test('sets x-cubeone-new-turn on first primary request, omits on follow-up, and sets again on next turn', async () => {
  let busy = 1000;
  const hooks = await setup(async () => ({ id: sessionID, time: { busy } }));

  const first = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(200) };
  await hooks['http.request'](first);
  assert.equal(first.request.headers.get('x-cubeone-new-turn'), 'true');
  await hooks['http.response'](first);
  await first.response.text();

  // Follow-up tool-call step or steering message within the same execution (same time.busy).
  const followUp = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(200) };
  await hooks['http.request'](followUp);
  assert.equal(followUp.request.headers.get('x-cubeone-new-turn'), null);
  await hooks['http.response'](followUp);
  await followUp.response.text();

  // Next user turn after idle (new time.busy).
  busy = 2000;
  const nextTurn = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(200) };
  await hooks['http.request'](nextTurn);
  assert.equal(nextTurn.request.headers.get('x-cubeone-new-turn'), 'true');
  await hooks['http.response'](nextTurn);
  await nextTurn.response.text();
});

test('retries after 429 or 5xx still send x-cubeone-new-turn until a 200 response completes', async () => {
  const hooks = await setup(async () => ({ id: sessionID, time: { busy: 1000 } }));

  const rateLimited = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(429) };
  await hooks['http.request'](rateLimited);
  assert.equal(rateLimited.request.headers.get('x-cubeone-new-turn'), 'true');
  await hooks['http.response'](rateLimited);
  await rateLimited.response.text();

  const serverError = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(502) };
  await hooks['http.request'](serverError);
  assert.equal(serverError.request.headers.get('x-cubeone-new-turn'), 'true');
  await hooks['http.response'](serverError);
  await serverError.response.text();

  const succeeded = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(200) };
  await hooks['http.request'](succeeded);
  assert.equal(succeeded.request.headers.get('x-cubeone-new-turn'), 'true');
  await hooks['http.response'](succeeded);
  await succeeded.response.text();

  const afterSuccess = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(200) };
  await hooks['http.request'](afterSuccess);
  assert.equal(afterSuccess.request.headers.get('x-cubeone-new-turn'), null);
});

test('omits x-cubeone-new-turn for auxiliary kinds and subagent child sessions', async () => {
  let session = { id: sessionID, time: { busy: 1000 } };
  const hooks = await setup(async () => session);

  for (const kind of ['title', 'compaction', 'generate']) {
    const aux = { sessionID, model, kind, request: makeRequest(), response: makeResponse(200) };
    await hooks['http.request'](aux);
    assert.equal(aux.request.headers.get('x-cubeone-new-turn'), null, `kind=${kind}`);
  }

  // Subagent via x-opencode-parent-session-id header.
  const childHeader = {
    sessionID,
    model,
    kind: 'primary',
    request: makeRequest({ 'x-opencode-parent-session-id': 'ses_parent' }),
    response: makeResponse(200),
  };
  await hooks['http.request'](childHeader);
  assert.equal(childHeader.request.headers.get('x-cubeone-new-turn'), null);

  // Subagent via session.parentID.
  session = { id: 'ses_child', parentID: 'ses_parent', time: { busy: 1000 } };
  const childSession = { sessionID: 'ses_child', model, kind: 'primary', request: makeRequest(), response: makeResponse(200) };
  await hooks['http.request'](childSession);
  assert.equal(childSession.request.headers.get('x-cubeone-new-turn'), null);
});

test('strips pre-existing x-cubeone-new-turn header when newTurn is false', async () => {
  const router = createRouter({
    baseURL,
    fetch: async () => new Response('{}'),
    token: () => 'test-token',
    subject: async () => 'synthetic_principal_123456789',
  });

  const strippedDefault = await router.prepare(sessionID, makeRequest({ 'X-Cubeone-New-Turn': 'true' }), 'primary');
  assert.equal(strippedDefault.headers.get('x-cubeone-new-turn'), null);

  const strippedNonPrimary = await router.prepare(
    sessionID,
    makeRequest({ 'x-cubeone-new-turn': 'true' }),
    'title',
    { newTurn: true },
  );
  assert.equal(strippedNonPrimary.headers.get('x-cubeone-new-turn'), null);

  const keptPrimary = await router.prepare(
    sessionID,
    makeRequest(),
    'primary',
    { newTurn: true },
  );
  assert.equal(keptPrimary.headers.get('x-cubeone-new-turn'), 'true');

  // Also verify via server plugin on follow-up request carrying a spoofed header.
  const hooks = await setup(async () => ({ id: sessionID, time: { busy: 1000 } }));
  const first = { sessionID, model, kind: 'primary', request: makeRequest(), response: makeResponse(200) };
  await hooks['http.request'](first);
  await hooks['http.response'](first);
  await first.response.text();

  const spoofed = {
    sessionID,
    model,
    kind: 'primary',
    request: makeRequest({ 'x-cubeone-new-turn': 'true' }),
    response: makeResponse(200),
  };
  await hooks['http.request'](spoofed);
  assert.equal(spoofed.request.headers.get('x-cubeone-new-turn'), null);
});
