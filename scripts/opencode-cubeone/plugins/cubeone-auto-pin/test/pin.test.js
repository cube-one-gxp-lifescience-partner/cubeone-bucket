import assert from "node:assert/strict"
import test from "node:test"
import plugin from "../server.js"
import { EU_ENDPOINTS, PolicyError, enforceEuProvider, pinRequestBody, readRoutedModel, routedModel, secureRequest } from "../pin.js"

const ALLOWED = ["anthropic/claude-sonnet-5.5", "openai/gpt-6.1-sol", "mistralai/mistral-medium-3-5"]
const PROVIDER = { zdr: true, data_collection: "deny", only: ["google-vertex/europe"], allow_fallbacks: false }

function autoBody() {
  return {
    model: "openrouter/auto",
    messages: [{ role: "user", content: "hi" }],
    provider: structuredClone(PROVIDER),
    plugins: [{ id: "auto-router", allowed_models: [...ALLOWED] }, { id: "web" }],
  }
}

function post(body) {
  return new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer x" },
    body: JSON.stringify(body),
  })
}

function sse(chunks) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

test("routedModel reads the routed slug and ignores the router id", () => {
  assert.equal(routedModel('data: {"id":"x","model":"anthropic/claude-sonnet-5.5","choices":[]}'), "anthropic/claude-sonnet-5.5")
  assert.equal(routedModel('{"model":"openrouter/auto"}'), undefined)
  assert.equal(routedModel(': OPENROUTER PROCESSING\n\n'), undefined)
  assert.equal(routedModel('{"model":"not a slug"}'), undefined)
  assert.equal(routedModel(undefined), undefined)
})

test("pinRequestBody swaps the router for the slug and keeps provider and other plugins", () => {
  const body = autoBody()
  assert.equal(pinRequestBody(body, "anthropic/claude-sonnet-5.5"), true)
  assert.equal(body.model, "anthropic/claude-sonnet-5.5")
  assert.deepEqual(body.plugins, [{ id: "web" }])
  assert.deepEqual(body.provider, PROVIDER)
  assert.equal(body.messages.length, 1)
})

test("pinRequestBody drops an empty plugin list", () => {
  const body = autoBody()
  body.plugins = [body.plugins[0]]
  assert.equal(pinRequestBody(body, "openai/gpt-6.1-sol"), true)
  assert.equal("plugins" in body, false)
})

test("pinRequestBody accepts a dated variant of an allowed model", () => {
  const body = autoBody()
  assert.equal(pinRequestBody(body, "anthropic/claude-sonnet-5.5-20261001"), true)
  assert.equal(body.model, "anthropic/claude-sonnet-5.5-20261001")
})

test("pinRequestBody refuses a model the router may not choose and non-router bodies", () => {
  const body = autoBody()
  assert.equal(pinRequestBody(body, "anthropic/claude-opus-5.5"), false)
  assert.equal(body.model, "openrouter/auto")
  assert.equal(pinRequestBody({ model: "other/model", plugins: [] }, "openai/gpt-6.1-sol"), false)
  assert.equal(pinRequestBody({ model: "openrouter/auto" }, "openai/gpt-6.1-sol"), false)
  assert.equal(pinRequestBody(null, "openai/gpt-6.1-sol"), false)
})

const EU_POLICY = { zdr: true, data_collection: "deny", only: [...EU_ENDPOINTS], allow_fallbacks: false }

test("the EU endpoint list is exact and regional", () => {
  assert.deepEqual(EU_ENDPOINTS, ["amazon-bedrock/eu-west-1", "azure/eu", "google-vertex/europe", "mistral/eu", "mistral/nvfp4/eu"])
  for (const global of ["azure", "google-vertex/global", "amazon-bedrock/global", "openai", "google-vertex", "amazon-bedrock"]) {
    assert.equal(EU_ENDPOINTS.includes(global), false)
  }
})

test("enforceEuProvider adds the full EU filter when the provider block is missing", () => {
  const body = { model: "openrouter/auto", messages: [] }
  enforceEuProvider(body)
  assert.deepEqual(body.provider, EU_POLICY)
})

test("enforceEuProvider tightens a weak provider block and keeps the other fields", () => {
  const body = { provider: { zdr: false, data_collection: "allow", allow_fallbacks: true, sort: "price", max_price: { prompt: 5 }, ignore: ["x"] } }
  enforceEuProvider(body)
  assert.deepEqual(body.provider, { ...EU_POLICY, sort: "price", max_price: { prompt: 5 }, ignore: ["x"] })
})

test("enforceEuProvider keeps a stricter EU subset in the caller's order and drops global tags", () => {
  const body = { provider: { only: ["google-vertex/europe", "azure", "azure/eu", "google-vertex/global"], order: ["azure/eu", "openai"] } }
  enforceEuProvider(body)
  assert.deepEqual(body.provider.only, ["google-vertex/europe", "azure/eu"])
  assert.deepEqual(body.provider.order, ["azure/eu"])
})

test("enforceEuProvider refuses filters it cannot make EU-only", () => {
  for (const provider of [
    { only: ["azure", "amazon-bedrock/global"] },
    { only: [] },
    { only: "azure/eu" },
    { only: [1] },
    { order: ["openai"] },
    { only: ["azure/eu"], order: ["mistral/eu"] },
    "eu",
    [],
  ]) {
    assert.throws(() => enforceEuProvider({ provider }), PolicyError)
  }
  assert.throws(() => enforceEuProvider(null), PolicyError)
  assert.throws(() => enforceEuProvider([]), PolicyError)
})

test("secureRequest enforces the filter, pins, keeps headers and body fields and drops the stale length", async () => {
  const request = post({ ...autoBody(), stream: true, tools: [{ type: "function" }], usage: { include: true } })
  request.headers.set("content-length", "1")
  const secured = await secureRequest(request, "openai/gpt-6.1-sol")
  assert.notEqual(secured, request)
  assert.equal(secured.url, request.url)
  const body = await secured.json()
  assert.equal(body.model, "openai/gpt-6.1-sol")
  assert.deepEqual(body.provider, { ...EU_POLICY, only: ["google-vertex/europe"] })
  assert.equal(body.stream, true)
  assert.deepEqual(body.tools, [{ type: "function" }])
  assert.deepEqual(body.usage, { include: true })
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }])
  assert.equal(secured.headers.get("authorization"), "Bearer x")
  assert.equal(secured.headers.get("content-type"), "application/json")
  assert.equal(secured.headers.has("content-length"), false)
})

test("secureRequest without a pin keeps the auto router and its allow-list", async () => {
  const secured = await secureRequest(post(autoBody()))
  const body = await secured.json()
  assert.equal(body.model, "openrouter/auto")
  assert.deepEqual(body.plugins[0], { id: "auto-router", allowed_models: ALLOWED })
})

test("secureRequest blocks requests it cannot check", async () => {
  const blocked = [
    new Request("https://openrouter.ai/api/v1/models"),
    new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "{nope" }),
    new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "[]" }),
    new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST" }),
    new Request("https://evil.example/api/v1/chat/completions", { method: "POST", body: "{}" }),
    new Request("http://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "{}" }),
    new Request("https://openrouter.ai/api/v1/embeddings", { method: "POST", body: "{}" }),
    post({ model: "openrouter/auto", provider: { only: ["azure"] } }),
    undefined,
  ]
  for (const request of blocked) await assert.rejects(secureRequest(request, "openai/gpt-6.1-sol"), PolicyError)
})

test("a blocked request names no secret", async () => {
  const request = post({ model: "openrouter/auto", provider: { only: ["azure"] }, messages: [{ role: "user", content: "secret-prompt" }] })
  await assert.rejects(secureRequest(request), (error) => {
    assert.doesNotMatch(error.message, /Bearer|secret-prompt|openrouter\.ai/)
    return true
  })
})

test("secureRequest accepts the responses endpoint and the EU host", async () => {
  for (const url of ["https://openrouter.ai/api/v1/responses", "https://eu.openrouter.ai/api/v1/chat/completions"]) {
    const request = new Request(url, { method: "POST", body: JSON.stringify({ model: "openrouter/auto", input: [] }) })
    const body = await (await secureRequest(request)).json()
    assert.deepEqual(body.provider, EU_POLICY)
  }
})

test("readRoutedModel reads a streamed answer and leaves the body readable", async () => {
  const response = sse([': OPENROUTER PROCESSING\n\n', 'data: {"model":"anthropic/claude-sonnet-5.5","choices":[{"delta":{"content":"a"}}]}\n\n', "data: [DONE]\n\n"])
  assert.equal(await readRoutedModel(response), "anthropic/claude-sonnet-5.5")
  assert.match(await response.text(), /DONE/)
})

test("readRoutedModel reads a JSON answer and returns undefined without a model", async () => {
  const json = new Response(JSON.stringify({ model: "openai/gpt-6.1-sol", choices: [] }), { headers: { "content-type": "application/json" } })
  assert.equal(await readRoutedModel(json), "openai/gpt-6.1-sol")
  assert.equal(await readRoutedModel(new Response("{}")), undefined)
  assert.equal(await readRoutedModel(new Response(null)), undefined)
})

async function load() {
  const hooks = {}
  const storage = new Map()
  await plugin.setup({
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => void storage.set(key, value),
    },
    session: { hook: async (name, handler, options) => void (hooks[name] = { handler, options }) },
  })
  return { hooks, storage }
}

const auto = { providerID: "openrouter-zdr", id: "openrouter/auto" }

async function answer(hooks, sessionID, slug, extra = {}) {
  const event = { sessionID, kind: "primary", model: auto, response: sse([`data: {"model":"${slug}"}\n\n`]), ...extra }
  await hooks["http.response"].handler(event)
  await new Promise((resolve) => setTimeout(resolve, 20))
  return event
}

async function ask(hooks, sessionID, extra = {}) {
  const event = { sessionID, kind: "primary", model: auto, request: post(autoBody()), ...extra }
  await hooks["http.request"].handler(event)
  return (await event.request.clone().json()).model
}

test("hooks are scoped to the auto provider", async () => {
  const { hooks } = await load()
  assert.deepEqual(hooks["http.request"].options, { providerID: "openrouter-zdr" })
  assert.deepEqual(hooks["http.response"].options, { providerID: "openrouter-zdr" })
})

test("the first routed model is remembered and used for later requests of the same session", async () => {
  const { hooks, storage } = await load()
  assert.equal(await ask(hooks, "ses_1"), "openrouter/auto")
  await answer(hooks, "ses_1", "anthropic/claude-sonnet-5.5")
  assert.equal(storage.get("pin/ses_1"), "anthropic/claude-sonnet-5.5")
  await answer(hooks, "ses_1", "openai/gpt-6.1-sol")
  assert.equal(storage.get("pin/ses_1"), "anthropic/claude-sonnet-5.5")
  assert.equal(await ask(hooks, "ses_1"), "anthropic/claude-sonnet-5.5")
  assert.equal(await ask(hooks, "ses_1", { kind: "compaction" }), "anthropic/claude-sonnet-5.5")
  assert.equal(await ask(hooks, "ses_2"), "openrouter/auto")
})

test("titles, other models and failed answers do not pin or get pinned", async () => {
  const { hooks, storage } = await load()
  await answer(hooks, "ses_t", "openai/gpt-6.1-sol", { kind: "title" })
  await answer(hooks, "ses_t", "openai/gpt-6.1-sol", { model: { providerID: "openrouter-zdr", id: "mistralai/mistral-large-4-0" } })
  await answer(hooks, "ses_t", "openrouter/auto")
  assert.equal(storage.size, 0)
  storage.set("pin/ses_t", "openai/gpt-6.1-sol")
  assert.equal(await ask(hooks, "ses_t", { kind: "title" }), "openrouter/auto")
  assert.equal(await ask(hooks, "ses_t", { model: { providerID: "openrouter-zdr", id: "other" } }), "openrouter/auto")
})

test("a stored pin survives a restart and a pin outside the allow-list is ignored", async () => {
  const { hooks, storage } = await load()
  storage.set("pin/ses_r", "openai/gpt-6.1-sol")
  assert.equal(await ask(hooks, "ses_r"), "openai/gpt-6.1-sol")
  storage.set("pin/ses_x", "anthropic/claude-opus-5.5")
  assert.equal(await ask(hooks, "ses_x"), "openrouter/auto")
})

async function send(hooks, sessionID, body, extra = {}) {
  const event = { sessionID, kind: "primary", model: auto, request: post(body), ...extra }
  await hooks["http.request"].handler(event)
  return event.request.clone().json()
}

test("the first auto request of every kind and cost variant already carries the EU filter", async () => {
  const { hooks } = await load()
  for (const tier of ["medium", "low", "max"]) {
    for (const kind of ["primary", "compaction", "title", "generate"]) {
      const body = autoBody()
      body.plugins[0].cost_tier = tier
      delete body.provider
      const sent = await send(hooks, `ses_${tier}`, body, { kind })
      assert.equal(sent.model, "openrouter/auto")
      assert.deepEqual(sent.provider, EU_POLICY)
      assert.equal(sent.plugins[0].cost_tier, tier)
    }
  }
})

test("pinned primary and compaction requests keep the EU filter", async () => {
  const { hooks } = await load()
  await answer(hooks, "ses_p", "anthropic/claude-sonnet-5.5")
  for (const kind of ["primary", "compaction"]) {
    const sent = await send(hooks, "ses_p", { ...autoBody(), provider: { zdr: true } }, { kind })
    assert.equal(sent.model, "anthropic/claude-sonnet-5.5")
    assert.deepEqual(sent.provider, EU_POLICY)
  }
  const title = await send(hooks, "ses_p", autoBody(), { kind: "title" })
  assert.equal(title.model, "openrouter/auto")
})

test("an auto request that cannot be made EU-only throws and is not sent", async () => {
  const { hooks } = await load()
  const usOnly = { ...autoBody(), provider: { only: ["azure", "amazon-bedrock/global"] } }
  await assert.rejects(send(hooks, "ses_u", usOnly), PolicyError)
  const broken = { sessionID: "ses_u", kind: "primary", model: auto, request: new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "{" }) }
  await assert.rejects(hooks["http.request"].handler(broken), PolicyError)
})

test("other models, the SALE provider and other providers pass untouched", async () => {
  const { hooks } = await load()
  for (const model of [
    { providerID: "openrouter-zdr", id: "~anthropic/claude-opus-latest" },
    { providerID: "openrouter-zdr-sale", id: "openrouter/auto" },
    { providerID: "azure", id: "openrouter/auto" },
  ]) {
    const request = post({ model: model.id, provider: { only: ["azure"] } })
    const event = { sessionID: "ses_o", kind: "primary", model, request }
    await hooks["http.request"].handler(event)
    assert.equal(event.request, request)
  }
})

// Mirrors the published @opencode/ai serializer (mergeJsonRecords: records merge recursively, arrays are replaced).
function mergeJsonRecords(...items) {
  const result = {}
  for (const item of items.filter((entry) => entry !== undefined)) {
    for (const [key, value] of Object.entries(item)) {
      if (value === undefined) continue
      result[key] = isPlain(result[key]) && isPlain(value) ? mergeJsonRecords(result[key], value) : value
    }
  }
  return result
}

function isPlain(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Mirrors OpenCode 2.4.3: http.body overlay, then the session http.request hooks in order (filtered by
// model.providerID, errors propagate), then the wire body; an unchanged request object sends the original body.
async function wire(registered, { adapterBody, overlay, model = auto, kind = "primary" }) {
  const bodyText = JSON.stringify(mergeJsonRecords(adapterBody, overlay))
  const original = new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer x", accept: "text/event-stream" },
    body: bodyText,
  })
  const event = { sessionID: "ses_w", kind, model, request: original }
  for (const { handler, options } of registered) {
    if (options?.providerID !== undefined && options.providerID !== model.providerID) continue
    await handler(event)
  }
  const sent = []
  const fetchStub = async (request) => {
    sent.push({ url: request.url, headers: request.headers, body: JSON.parse(await request.text()) })
    return new Response("data: [DONE]\n\n")
  }
  if (event.request === original) await fetchStub(new Request(original.url, { method: "POST", headers: original.headers, body: bodyText }))
  else await fetchStub(event.request)
  return sent[0]
}

test("wire: the final body is EU-only whether the overlay keeps, drops or weakens the provider block", async () => {
  const { hooks } = await load()
  const registered = [hooks["http.request"]]
  const adapterBody = { model: "openrouter/auto", messages: [{ role: "user", content: "hi" }], stream: true }
  const managed = { plugins: [{ id: "auto-router", allowed_models: ALLOWED }], provider: { ...EU_POLICY, sort: "price" } }
  for (const overlay of [managed, undefined, { provider: { zdr: true, data_collection: "deny" } }, { provider: { allow_fallbacks: true } }]) {
    const sent = await wire(registered, { adapterBody, overlay })
    assert.equal(sent.url, "https://openrouter.ai/api/v1/chat/completions")
    assert.equal(sent.headers.get("authorization"), "Bearer x")
    assert.equal(sent.headers.get("accept"), "text/event-stream")
    assert.equal(sent.body.stream, true)
    assert.deepEqual(sent.body.provider.only, EU_ENDPOINTS)
    assert.equal(sent.body.provider.only.includes("azure"), false)
    assert.equal(sent.body.provider.zdr, true)
    assert.equal(sent.body.provider.data_collection, "deny")
    assert.equal(sent.body.provider.allow_fallbacks, false)
  }
})

test("wire: a US-only override stops the request before anything is sent", async () => {
  const { hooks } = await load()
  const adapterBody = { model: "openrouter/auto", messages: [] }
  await assert.rejects(wire([hooks["http.request"]], { adapterBody, overlay: { provider: { only: ["azure"] } } }), PolicyError)
})

test("wire: a later hook that edits the request in place cannot drop the filter", async () => {
  const { hooks } = await load()
  const headerOnly = { handler: (event) => event.request.headers.set("x-extra", "1"), options: { providerID: "openrouter-zdr" } }
  const sent = await wire([hooks["http.request"], headerOnly], { adapterBody: { model: "openrouter/auto", messages: [] } })
  assert.deepEqual(sent.body.provider, EU_POLICY)
  assert.equal(sent.headers.get("x-extra"), "1")
})
