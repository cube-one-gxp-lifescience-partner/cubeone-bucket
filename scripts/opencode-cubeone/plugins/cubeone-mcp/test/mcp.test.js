import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import Module, { createRequire } from "node:module"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import plugin, { CallbackRelay, labelOf, McpRpc, unavailableNote } from "../server.js"

const servers = [
  { name: "cube-note", title: "Outline", status: { status: "connected" } },
  { name: "lab11", title: "LAB11", status: { status: "needs_auth", error: "401" }, integrationID: "mcp_1" },
  { name: "seo-audit", status: { status: "failed", error: "timeout" } },
  { name: "old", status: { status: "disabled" } },
]

test("the note names unavailable servers and the login button", () => {
  const note = unavailableNote(servers)
  assert.match(note, /LAB11 \(Anmeldung nötig\)/)
  assert.match(note, /seo-audit \(nicht erreichbar\)/)
  assert.doesNotMatch(note, /cube-note|old/)
  assert.match(note, /Schaltfläche MCP/)
  assert.equal(unavailableNote([servers[0]]), "")
  assert.equal(labelOf({ name: "cube-note", title: "Outline" }), "cube note")
  assert.match(unavailableNote([{ name: "cube-note", title: "Outline", status: { status: "needs_auth" } }]), /cube note \(Anmeldung nötig\)/)
  assert.doesNotMatch(unavailableNote([{ name: "cube-note", title: "Outline", status: { status: "needs_auth" } }]), /Outline/)
})

test("the context hook adds the note for the session's directory", async () => {
  let hook
  let asked
  let registered
  await plugin.setup({
    rpc: {
      register: async (definition, methods) => {
        if (definition.id === CallbackRelay.id) registered = { definition, methods }
      },
    },
    session: { get: async () => ({ location: { directory: "C:/p" } }), hook: async (_name, callback) => (hook = callback) },
    mcp: {
      list: async (input) => ((asked = input), { data: servers, integrations: [{ id: "redmine" }] }),
    },
  })
  assert.deepEqual(registered.definition, CallbackRelay)
  assert.deepEqual(CallbackRelay.events, {})
  await assert.rejects(registered.methods.send({ port: 0, target: "/callback?code=x" }, {}), /Invalid callback relay input/)
  const input = { sessionID: "s", system: [] }
  await hook(input)
  assert.deepEqual(asked, { location: { directory: "C:/p" } })
  // LAB11 is off by default in a new session, so it is not noted.
  assert.equal((input.system ?? []).length, 0)
})

async function setupPlugin(list) {
  const hooks = {}
  const handlers = {}
  await plugin.setup({
    session: { get: async () => ({ location: { directory: "C:/p" } }), hook: async (_name, callback) => (hooks.context = callback) },
    tool: { hook: async (name, callback) => (hooks[name] = callback) },
    mcp: { list: async () => list },
    rpc: { register: async (_contract, implementation) => Object.assign(handlers, implementation) },
  })
  return { hooks, handlers }
}

const allServers = [
  { name: "cube-git", status: { status: "connected" } },
  { name: "cube-note", status: { status: "connected" } },
  { name: "seo-audit", status: { status: "failed", error: "timeout" } },
  { name: "lab11", status: { status: "needs_auth" } },
]

test("only cube-git and cube-note are enabled in a new session, even with the redmine integration", async () => {
  const { hooks, handlers } = await setupPlugin({ data: allServers, integrations: [{ id: "redmine" }] })
  assert.deepEqual((await handlers.getEnabled({ sessionID: "s" })).enabled.sort(), ["cube-git", "cube-note"])
  const input = { sessionID: "s", system: [] }
  await hooks.context(input)
  assert.equal((input.system ?? []).length, 0)
})

test("a server the user switches on is noted and its tools run, only in that session", async () => {
  const { hooks, handlers } = await setupPlugin({ data: allServers })
  await handlers.getEnabled({ sessionID: "a" })
  await handlers.getEnabled({ sessionID: "b" })
  await handlers.setEnabled({ sessionID: "a", server: "seo-audit", enabled: true })
  const input = { sessionID: "a", system: [] }
  await hooks.context(input)
  assert.match(input.system[0].text, /seo-audit \(nicht erreichbar\)/)
  assert.doesNotMatch(input.system[0].text, /LAB11|lab11/)
  await hooks["execute.before"]({ sessionID: "a", tool: "seo-audit_seo_stand", input: {} })
  await assert.rejects(hooks["execute.before"]({ sessionID: "b", tool: "seo-audit_seo_stand", input: {} }), /^Error: Fehler: .*seo-audit/)
  await handlers.setEnabled({ sessionID: "a", server: "seo-audit", enabled: false })
  await assert.rejects(hooks["execute.before"]({ sessionID: "a", tool: "seo-audit_seo_stand", input: {} }), /seo-audit/)
})

test("tools of default servers and non-MCP tools are never blocked, bad input is rejected", async () => {
  const { hooks, handlers } = await setupPlugin({ data: allServers })
  await handlers.getEnabled({ sessionID: "s" })
  await hooks["execute.before"]({ sessionID: "s", tool: "cube-git_get_group", input: {} })
  await hooks["execute.before"]({ sessionID: "s", tool: "read", input: {} })
  await assert.rejects(handlers.setEnabled({ sessionID: "s", server: 1, enabled: true }), /invalid input/)
  await assert.rejects(handlers.getEnabled({}), /invalid input/)
})

test("a failed server list is not remembered, so the defaults apply on the next try", async () => {
  let fail = true
  const handlers = {}
  await plugin.setup({
    session: { get: async () => ({ location: { directory: "C:/p" } }), hook: async () => {} },
    mcp: { list: async () => { if (fail) throw new Error("down"); return { data: allServers } } },
    rpc: { register: async (_contract, implementation) => Object.assign(handlers, implementation) },
  })
  const warn = console.warn
  console.warn = () => {}
  try {
    assert.deepEqual((await handlers.getEnabled({ sessionID: "s" })).enabled, [])
  } finally {
    console.warn = warn
  }
  fail = false
  assert.deepEqual((await handlers.getEnabled({ sessionID: "s" })).enabled.sort(), ["cube-git", "cube-note"])
})

function loadModule() {
  const original = Module._load
  Module._load = function (request, ...rest) {
    if (request === "solid-js") {
      return {
        createSignal(value) {
          let current = value
          return [() => current, (next) => (current = next)]
        },
      }
    }
    if (request === "effect") return { Schema: { String: "String" } }
    if (request === "@opencode/plugin/gui") return { ComposerPill: "ComposerPill", Plugin: { define: (definition) => definition } }
    return original.call(this, request, ...rest)
  }
  try {
    const require = createRequire(import.meta.url)
    delete require.cache[require.resolve("../gui-experimental.cjs")]
    return require("../gui-experimental.cjs")
  } finally {
    Module._load = original
  }
}

function loadGui() {
  return loadModule().default
}

test("the pill lists each server and opens the browser for a login", async () => {
  const gui = loadGui()
  const added = []
  const toasts = []
  const opened = []
  const calls = []
  const client = {
    mcp: { list: async () => ({ data: servers }) },
    integration: {
      get: async (input) => (calls.push(["get", input.integrationID]), { data: { methods: [{ id: "m1", type: "oauth" }] } }),
      oauth: { connect: async (input) => (calls.push(["connect", input.methodID]), { data: { url: "https://lab11.cubeone.de/oauth/authorize?x" } }) },
    },
    experimental: { mcp: { connect: async () => {}, setEnabled: async (input) => (calls.push(["setEnabled", input.server, input.enabled]), {}) } },
  }
  const session = { server: { id: "sidecar", client }, directory: "C:/p" }
  const controller = new AbortController()
  const cleanup = gui.setup({
    t: (key) => gui.i18n.de[key] ?? key,
    add: (_registry, value) => added.push(value),
    toast: { show: (options) => toasts.push(options) },
    system: { openExternal: (url) => opened.push(url) },
    sessions: { current: () => session },
    signal: controller.signal,
  })
  const pill = added[0]
  assert.equal(pill.id, "cubeone-mcp")
  assert.equal(pill.show({ session }).title, "MCP-Server werden geprüft …")
  await new Promise((resolve) => setTimeout(resolve, 20))
  const view = pill.show({ session })
  assert.equal(view.label, "MCP 1/4")
  assert.equal(view.tone, "danger")
  const lab = view.rows.find((row) => row.label === "LAB11")
  assert.equal(lab.detail, "Anmeldung nötig")
  assert.equal(view.rows.find((row) => row.label === "cube note").detail, "angemeldet")
  assert.equal(view.rows.find((row) => row.label === "cube project").detail, "nicht angemeldet")
  assert.equal(toasts[0].title, "MCP-Anmeldung nötig")
  assert.equal(toasts[0].description, "LAB11")

  calls.length = 0
  lab.run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls.slice(0, 2), [["get", "mcp_1"], ["connect", "m1"]])
  assert.deepEqual(opened, ["https://lab11.cubeone.de/oauth/authorize?x"])
  controller.abort()
  cleanup()
})

test("the pill tolerates a missing input session and falls back to the current one", async () => {
  const gui = loadGui()
  const added = []
  const client = {
    mcp: { list: async () => ({ data: servers }) },
    integration: { get: async () => ({ data: { connections: [] } }) },
  }
  const session = { server: { id: "sidecar", client }, directory: "C:/p" }
  const controller = new AbortController()
  const cleanup = gui.setup({
    t: (key) => gui.i18n.de[key] ?? key,
    add: (_registry, value) => added.push(value),
    toast: { show: () => {} },
    system: { openExternal: () => {} },
    sessions: { current: () => session },
    signal: controller.signal,
  })
  const pill = added[0]
  assert.equal(pill.show(undefined).title, "MCP-Server werden geprüft …")
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(pill.show(undefined).label, "MCP 1/4")
  controller.abort()
  cleanup()
})

test("the GUI contract equals the server contract", () => {
  assert.deepEqual(loadModule().McpRpc, McpRpc)
})

test("the pill shows servers off in this chat and switches them through the plugin rpc", async () => {
  const gui = loadGui()
  const added = []
  const toasts = []
  const calls = []
  let enabled = ["cube-note"]
  let failSwitch = false
  const rpc = (contract) => {
    assert.equal(contract.id, "cubeone-mcp.mcp")
    return {
      getEnabled: async (input, options) => (calls.push(["get", input.sessionID, options.location.directory]), { enabled }),
      setEnabled: async (input) => {
        calls.push(["set", input.sessionID, input.server, input.enabled])
        if (failSwitch) throw new Error("rpc down")
        enabled = input.enabled ? [...enabled, input.server] : enabled.filter((name) => name !== input.server)
        return { enabled }
      },
    }
  }
  const client = {
    mcp: { list: async () => ({ data: servers }) },
    integration: { get: async () => ({ data: { connections: [] } }) },
    rpc,
  }
  const session = { id: "ses_1", server: { id: "sidecar", client }, directory: "C:/p" }
  const controller = new AbortController()
  const cleanup = gui.setup({
    t: (key) => gui.i18n.de[key] ?? key,
    add: (_registry, value) => added.push(value),
    toast: { show: (options) => toasts.push(options) },
    system: { openExternal: () => {} },
    sessions: { current: () => session },
    signal: controller.signal,
  })
  const pill = added[0]
  pill.show({ session })
  await new Promise((resolve) => setTimeout(resolve, 20))
  let view = pill.show({ session })
  assert.deepEqual(calls[0], ["get", "ses_1", "C:/p"])
  assert.equal(view.label, "MCP 1/2")
  const lab = view.rows.find((row) => row.label === "LAB11")
  assert.equal(lab.detail, "in diesem Chat aus")
  assert.equal(toasts.length, 0)

  lab.run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls.at(-1), ["set", "ses_1", "lab11", true])
  view = pill.show({ session })
  assert.equal(view.rows.find((row) => row.label === "LAB11").detail, "Anmeldung nötig")
  assert.equal(view.label, "MCP 1/3")

  view.rows.find((row) => row.label === "cube note").run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls.at(-1), ["set", "ses_1", "cube-note", false])
  assert.equal(pill.show({ session }).rows.find((row) => row.label === "cube note").detail, "in diesem Chat aus")

  failSwitch = true
  pill.show({ session }).rows.find((row) => row.label === "cube note").run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(toasts.at(-1).variant, "error")
  assert.equal(toasts.at(-1).description, "rpc down")
  controller.abort()
  cleanup()
})

test("the cube project row signs in with the plugin's browser method", async () => {
  const gui = loadGui()
  const added = []
  const opened = []
  const calls = []
  let connected = false
  const client = {
    mcp: { list: async () => ({ data: [] }) },
    integration: {
      get: async (input) => {
        if (input.integrationID !== "redmine") throw new Error("unknown")
        return { data: { id: "redmine", methods: [{ id: "browser", type: "oauth" }], connections: connected ? [{ id: "c1" }] : [] } }
      },
      oauth: {
        connect: async (input) => {
          calls.push([input.integrationID, input.methodID])
          connected = true
          return { data: { url: "https://project.cubeone.de/oauth/authorize?x" } }
        },
      },
    },
  }
  const session = { server: { id: "sidecar", client }, directory: "C:/p" }
  const controller = new AbortController()
  const cleanup = gui.setup({
    t: (key) => gui.i18n.de[key] ?? key,
    add: (_registry, value) => added.push(value),
    toast: { show: () => {} },
    system: { openExternal: (url) => opened.push(url) },
    sessions: { current: () => session },
    signal: controller.signal,
  })
  added[0].show({ session })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const row = added[0].show({ session }).rows.find((item) => item.label === "cube project")
  row.run()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, [["redmine", "browser"]])
  assert.deepEqual(opened, ["https://project.cubeone.de/oauth/authorize?x"])
  controller.abort()
  cleanup()
})

test("the pill uses the current session when the app renders without a session input", async () => {
  const gui = loadGui()
  const added = []
  const session = {
    server: { id: "sidecar", client: { mcp: { list: async () => ({ data: servers }) }, integration: { get: async () => ({ data: { connections: [] } }) } } },
    directory: "C:/p",
  }
  const controller = new AbortController()
  const cleanup = gui.setup({
    t: (key) => gui.i18n.de[key] ?? key,
    add: (_registry, value) => added.push(value),
    toast: { show: () => {} },
    system: { openExternal: () => {} },
    sessions: { current: () => session },
    signal: controller.signal,
  })
  const pill = added[0]
  assert.equal(pill.show({}).title, "MCP-Server werden geprüft …")
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(pill.show({}).label, "MCP 1/4")
  controller.abort()
  cleanup()
})

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

test("a remote session replays the browser's callback on the server, without a second SSH connection", async () => {
  const port = await freePort()
  const order = []
  const originalLoad = Module._load
  Module._load = function (request, ...rest) {
    if (request === "@opencode/plugin/gui/browser") return { Browser: { id: "browser" } }
    return originalLoad.call(this, request, ...rest)
  }
  const url = "https://git.cubeone.de/oauth/authorize?redirect_uri=" + encodeURIComponent(`http://127.0.0.1:${port}/callback`)
  const module = loadModule()
  let stopMain = () => {}
  try {
    const gui = module.default
    const added = []
    const relays = []
    let connected = false
    const client = {
      mcp: {
        list: async () => ({
          data: [{ name: "cube-git", title: "cube git", status: { status: connected ? "connected" : "needs_auth" }, integrationID: "mcp_git" }],
        }),
      },
      integration: {
        get: async () => ({ data: { methods: [{ id: "browser", type: "oauth" }] } }),
        oauth: { connect: async () => ({ data: { url } }) },
      },
      rpc: (definition) => {
        assert.deepEqual(definition, CallbackRelay)
        return {
          send: async (input, options) => {
            relays.push({ input, options })
            connected = true
            return 0
          },
        }
      },
      shell: { create: async () => { throw new Error("Callbacks must not use shell commands") } },
    }
    const session = {
      server: { id: "coding-vm-1", client },
      get location() { return { directory: "/home/cubeone/app" } },
    }
    const controller = new AbortController()
    let provided
    stopMain = gui.main({ provide: (token, impl) => (provided = { token, impl }) })
    assert.equal(provided.token, module.Callback)
    const cleanup = gui.setup({
      main: (token) => {
        assert.equal(token, module.Callback)
        return {
          listen: async (text) => provided.impl.listen(text),
          wait: async (id) => provided.impl.wait(id),
          release: async (id) => provided.impl.release(id),
        }
      },
      t: (key) => gui.i18n.de[key] ?? key,
      add: (_registry, value) => added.push(value),
      toast: { show: (options) => order.push(["toast", options.title]) },
      system: { openExternal: (target) => order.push(["system", target]) },
      sessions: { current: () => session },
      signal: controller.signal,
      use: () => () => ({
        status: "active",
        value: { canOpen: () => true, open: (_session, target) => order.push(["browser", target]) },
      }),
    })
    added[0].show({ session })
    await new Promise((resolve) => setTimeout(resolve, 20))
    added[0].show({ session }).rows.find((item) => item.label === "cube git").run()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(order.find((entry) => entry[0] === "browser"), ["browser", url])

    const page = await fetch(`http://127.0.0.1:${port}/callback?code=abc_123&state=xyz-9`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Anmeldung wird abgeschlossen/)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(relays.length, 1)
    assert.deepEqual(relays[0].input, { port, target: "/callback?code=abc_123&state=xyz-9" })
    assert.deepEqual(relays[0].options.location, { directory: "/home/cubeone/app" })
    assert.equal(relays[0].options.signal, controller.signal)
    await assert.rejects(fetch(`http://127.0.0.1:${port}/callback?code=again`))

    controller.abort()
    cleanup()
  } finally {
    stopMain()
    Module._load = originalLoad
  }
})

test("the local listener answers only plain GET callbacks and gives way when the port is taken", async () => {
  const module = loadModule()
  const service = module.callbackService()
  try {
  assert.equal(await service.listen("0"), "")
  assert.equal(await service.listen("70000"), "")
  const port = await freePort()
  const id = await service.listen(String(port))
  assert.ok(id)
  assert.equal(await service.listen(String(port)), "")
  assert.equal((await fetch(`http://127.0.0.1:${port}/favicon.ico`)).status, 404)
  const raw = await new Promise((resolve, reject) =>
    http.get({ host: "127.0.0.1", port, path: "/callback?x='y" }, (response) => resolve(response.statusCode)).on("error", reject),
  )
  assert.equal(raw, 404)
  const pending = service.wait(id)
  service.release(id)
  assert.equal(await pending, "")
  } finally {
    service.dispose()
  }
})

test("the GUI and server share one RPC contract and pass callbacks as data", async () => {
  const module = loadModule()
  assert.deepEqual(module.CallbackRelay, CallbackRelay)
  assert.equal(module.directoryOf({ location: { directory: "C:/current" }, directory: "C:/old" }), "C:/current")
  assert.equal(module.directoryOf({ directory: "C:/old" }), "C:/old")
  const calls = []
  const client = {
    rpc: () => ({ send: async (...args) => (calls.push(args), 0) }),
    shell: { create: async () => { throw new Error("Callbacks must not use shell commands") } },
  }
  const location = { directory: "C:/remote" }
  assert.equal(await module.relayOnServer(client, location, 44637, "/callback?code=a1&state=b2"), 0)
  assert.deepEqual(calls[0], [{ port: 44637, target: "/callback?code=a1&state=b2" }, { location, signal: undefined }])
  for (const target of ["/callback?code='x'", "/callback?code=$(id)", "callback", "/admin?code=x"]) {
    await assert.rejects(module.relayOnServer(client, location, 44637, target), /Invalid callback relay input/)
  }
  await assert.rejects(module.relayOnServer(client, location, 0, "/callback?code=x"), /Invalid callback relay input/)
  await assert.rejects(module.relayOnServer(client, {}, 44637, "/callback?code=x"), /Missing callback relay location/)
  assert.equal(calls.length, 1)
  assert.doesNotMatch(readFileSync(new URL("../gui-experimental.cjs", import.meta.url), "utf8"), /shell\.create|curl -fsS|wget -q/)
})
test("the settings switch holds the browser open until the SSH forward is listening", async () => {
  const require = createRequire(import.meta.url)
  delete require.cache[require.resolve("../gui-experimental.cjs")]
  const original = Module._load
  Module._load = function (request, ...rest) {
    if (request === "solid-js") return { createSignal: (value) => [() => value, () => {}] }
    if (request === "effect") return { Schema: { String: "String" } }
    if (request === "@opencode/plugin/gui") return { ComposerPill: "ComposerPill", Plugin: { define: (definition) => definition } }
    return original.call(this, request, ...rest)
  }
  const gui = require("../gui-experimental.cjs")
  Module._load = original
  const url = "http://127.0.0.1:44637/callback?code=1"
  assert.equal(gui.externalUrl({ _tag: "Request", tag: "FilesOpenExternal", payload: { url } }), url)
  assert.equal(gui.externalUrl({ _tag: "Request", tag: "FilesOpenBrowser", payload: { url } }), url)
  assert.equal(gui.externalUrl({ _tag: "Request", tag: "FilesSaveFile", payload: { url } }), undefined)

  let release
  const opened = []
  const guarded = gui.guardPostMessage((message) => opened.push(message.payload.url), () => new Promise((resolve) => (release = resolve)))
  guarded.call({}, { _tag: "Request", tag: "FilesOpenExternal", payload: { url } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(opened, [])
  release()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(opened, [url])

  guarded.call({}, { _tag: "Request", tag: "Other", payload: { url: "https://cubeone.de" } })
  assert.deepEqual(opened.at(-1), "https://cubeone.de")
})

test("loopbackPort reads the redirect port and ignores anything that is not a loopback", () => {
  const gui = loadModule()
  const url = "https://git.cubeone.de/oauth/authorize?redirect_uri=" + encodeURIComponent("http://127.0.0.1:46739/callback")
  assert.equal(gui.loopbackPort(url), 46739)
  assert.equal(gui.loopbackPort("http://127.0.0.1:3000/"), 3000)
  assert.equal(gui.loopbackPort("http://127.0.0.1/callback"), undefined)
  assert.equal(gui.loopbackPort("https://git.cubeone.de/oauth/authorize"), undefined)
  assert.equal(gui.loopbackPort("not a url"), undefined)
})

test("no GUI bundle requires a sibling file, because the app shares only its own modules", () => {
  const plugins = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
  for (const name of readdirSync(plugins)) {
    let source
    try {
      source = readFileSync(path.join(plugins, name, "gui-experimental.cjs"), "utf8")
    } catch {
      continue
    }
    assert.doesNotMatch(source, /require\(\s*["'`]\.{0,2}\//, name)
  }
})

for (const scenario of [
  { name: "cube project signed in", project: true, expected: "MCP 8/8", tone: "success" },
  { name: "cube project signed out", project: false, expected: "MCP 7/8", tone: "warning" },
  { name: "cube project unavailable", project: undefined, expected: "MCP 7/7", tone: "success" },
  { name: "no MCP servers, cube project signed in", project: true, empty: true, expected: "MCP 1/1", tone: "success" },
]) {
  test(`the pill count includes ${scenario.name} and excludes disabled servers`, async () => {
    const gui = loadGui()
    const added = []
    const listed = scenario.empty ? [] : [
      ...Array.from({ length: 7 }, (_, index) => ({ name: `server-${index}`, status: { status: "connected" } })),
      { name: "disabled", status: { status: "disabled" } },
    ]
    const client = {
      mcp: { list: async () => ({ data: listed }) },
      integration: { get: async () => ({ data: scenario.project === undefined ? undefined : {
        id: "redmine", connections: scenario.project ? [{ id: "c1" }] : [],
      } }) },
    }
    const session = { server: { id: "sidecar", client }, directory: "C:/p" }
    const controller = new AbortController()
    const cleanup = gui.setup({
      t: (key) => gui.i18n.de[key] ?? key,
      add: (_registry, value) => added.push(value),
      toast: { show: () => {} },
      sessions: { current: () => session },
      signal: controller.signal,
    })
    try {
      added[0].show({ session })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const view = added[0].show({ session })
      assert.equal(view.label, scenario.expected)
      assert.equal(view.tone, scenario.tone)
      assert.equal(view.rows.filter((row) => row.label === "cube project").length, scenario.project === undefined ? 0 : 1)
    } finally {
      controller.abort()
      cleanup()
    }
  })
}
