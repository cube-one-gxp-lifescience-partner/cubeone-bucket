import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import Module, { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createRouterRulesRpc } from "../server.js"

function loadGui() {
  const original = Module._load
  Module._load = function (request, ...rest) {
    if (request === "solid-js") {
      return {
        createSignal(value) {
          let current = value
          return [() => current, (next) => (current = typeof next === "function" ? next(current) : next)]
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

const flush = () => new Promise((resolve) => setImmediate(resolve))
const rules = [
  { name: "oidc", title: "OIDC", optional: false },
  { name: "design", title: "Design", optional: true },
  { name: "paket", title: "Paketinstallation", optional: true },
]

// Exercise the server RPC handlers with injected rule and storage boundaries; never use user data.
function server(gui, initial = rules, options = {}) {
  let disabled = [...(options.disabled ?? [])]
  const calls = []
  const handlers = createRouterRulesRpc({
    getRules: async () => {
      if (options.failList) throw new Error("private error")
      return initial
    },
    readDisabled: async () => new Set(disabled),
    writeDisabled: async (value) => {
      disabled = [...value]
      options.save?.(disabled)
    },
  })
  const peer = {
    connected: true,
    compatible: true,
    client: {
      shell: { create: () => { throw new Error("Shell must not be used") } },
      rpc(contract) {
        assert.equal(contract, gui.RulesRpc)
        return {
          list: async (input, call) => {
            calls.push({ method: "list", input, call })
            return handlers.list(input)
          },
          setDisabled: async (input, call) => {
            calls.push({ method: "setDisabled", input, call })
            const result = await handlers.setDisabled(input)
            return options.profileFailures === undefined ? result : { ...result, profileFailures: options.profileFailures }
          },
        }
      },
    },
    calls,
    handlers,
  }
  return peer
}

function setup(gui, peers, options = {}) {
  let pill
  let current
  const toasts = []
  const cleanup = gui.default.setup({
    t: (key) => key,
    add: (_registry, value) => { pill = value },
    toast: { show: (value) => toasts.push(value) },
    signal: new AbortController().signal,
    sessions: { current: () => current },
    servers: { get: (id) => peers[id] },
    options: { router: { baseURL: "https://router.example" }, ...options },
  })
  return {
    show(session) { current = session; return pill.show({ session }) },
    toasts,
    cleanup,
  }
}

function session(id, directory = "/project") {
  return { key: id, visit: 1, server: { id }, directory, location: { directory } }
}

test("server titles are displayed unchanged and sorted without parsing rule bodies", async () => {
  const gui = loadGui()
  const peer = server(gui)
  const ui = setup(gui, { sidecar: peer })
  const current = session("sidecar")
  try {
    assert.equal(ui.show(current).rows[0].id, "loading")
    await flush()
    const rows = ui.show(current).rows
    assert.deepEqual(rows.map((row) => row.label), ["Design", "OIDC", "Paketinstallation"])
    assert.deepEqual(peer.calls[0].input, { globs: true })
    assert.deepEqual(peer.calls[0].call.location, { directory: "/project" })
  } finally { ui.cleanup() }
})

test("an old server that rejects the globs request still fills the pill from the plain list", async () => {
  const gui = loadGui()
  const calls = []
  const peer = {
    connected: true,
    compatible: true,
    client: {
      shell: { create: () => { throw new Error("Shell must not be used") } },
      rpc(contract) {
        assert.equal(contract, gui.RulesRpc)
        return {
          list: async (input) => {
            calls.push(input)
            if (input.globs === true) throw new Error("rpc.invalid_input")
            return { rules, disabled: [] }
          },
          setDisabled: async () => { throw new Error("not used here") },
        }
      },
    },
  }
  const ui = setup(gui, { sidecar: peer })
  const current = session("sidecar")
  try {
    ui.show(current); await flush()
    const view = ui.show(current)
    assert.deepEqual(view.rows.map((row) => row.id), ["design", "oidc", "paket"])
    assert.equal(view.rows.find((row) => row.id === "oidc").detail, "tier.mandatory")
    assert.deepEqual(calls, [{ globs: true }, {}])
  } finally { ui.cleanup() }
})

test("a switch keeps the shown globs even though the setDisabled reply has the legacy shape", async () => {
  const gui = loadGui()
  const globRules = [
    { name: "javascript", title: "JavaScript", optional: false, globs: ["**/*.js"] },
    { name: "design", title: "Design", optional: true, globs: ["docs/**"] },
  ]
  const peer = server(gui, globRules)
  const ui = setup(gui, { sidecar: peer })
  const current = session("sidecar")
  try {
    ui.show(current); await flush()
    ui.show(current).rows.find((row) => row.id === "design").run(); await flush()
    let view = ui.show(current)
    assert.equal(view.rows.find((row) => row.id === "design").detail, "tier.optional.off · docs/**")
    assert.equal(view.rows.find((row) => row.id === "javascript").detail, "tier.mandatory · **/*.js")
    // The next refresh asks for globs again and the server value wins over the carried-over copy.
    ui.show(current).rows.find((row) => row.id === "design").run(); await flush()
    view = ui.show(current)
    assert.equal(view.rows.find((row) => row.id === "design").detail, "tier.optional.on · docs/**")
  } finally { ui.cleanup() }
})

test("the pill shows each rule's globs next to its tier and stays readable without them", async () => {
  const gui = loadGui()
  const globRules = [
    { name: "javascript", title: "JavaScript", optional: false, globs: ["**/*.js"] },
    { name: "optional_one", title: "Optional", optional: true, globs: ["**/*.md", "docs/**"] },
    { name: "no_globs", title: "No Globs", optional: false },
    { name: "empty_globs", title: "Empty Globs", optional: true, globs: [] },
    { name: "many_globs", title: "Many", optional: false, globs: [`${"g".repeat(80)}.a`, `${"h".repeat(80)}.b`] },
  ]
  const peer = server(gui, globRules)
  const ui = setup(gui, { sidecar: peer })
  const current = session("sidecar")
  try {
    ui.show(current); await flush()
    const rows = ui.show(current).rows
    assert.equal(rows.find((row) => row.id === "javascript").detail, "tier.mandatory · **/*.js")
    assert.equal(rows.find((row) => row.id === "optional_one").detail, "tier.optional.on · **/*.md, docs/**")
    assert.equal(rows.find((row) => row.id === "no_globs").detail, "tier.mandatory")
    assert.equal(rows.find((row) => row.id === "empty_globs").detail, "tier.optional.on")
    const many = rows.find((row) => row.id === "many_globs").detail
    assert.ok(many.startsWith("tier.mandatory · "))
    assert.ok(many.length <= "tier.mandatory · ".length + 161)
    assert.ok(many.endsWith("…"))
  } finally { ui.cleanup() }
})

test("only the authoritative server list is shown, even when legacy folder options exist", async () => {
  const gui = loadGui()
  const peer = server(gui, [{ name: "server_rule", title: "Server", optional: false }])
  const ui = setup(gui, { sidecar: peer }, { dirs: ["old-managed", "old-user"], rulesOptional: "old-optional" })
  const current = session("sidecar")
  try {
    ui.show(current)
    await flush()
    assert.deepEqual(ui.show(current).rows.map((row) => row.id), ["server_rule"])
    assert.equal(ui.show(current).rows[0].detail, "tier.mandatory")
  } finally { ui.cleanup() }
})

test("server-backed selections survive a GUI restart without replacing unrelated disabled names", async () => {
  const gui = loadGui()
  const dir = mkdtempSync(path.join(os.tmpdir(), "vorgaben-gui-rpc-"))
  const file = path.join(dir, "selection.json")
  writeFileSync(file, JSON.stringify({ disabled: ["other_rule", "oidc"] }))
  const read = () => JSON.parse(readFileSync(file, "utf8")).disabled
  const peer = server(gui, rules, { disabled: read(), save: (disabled) => writeFileSync(file, JSON.stringify({ disabled })) })
  const current = session("sidecar")
  let ui = setup(gui, { sidecar: peer })
  try {
    ui.show(current); await flush()
    ui.show(current).rows.find((row) => row.id === "design").run(); await flush()
    assert.deepEqual(read().sort(), ["design", "oidc", "other_rule"])
    ui.cleanup()
    ui = setup(gui, { sidecar: server(gui, rules, { disabled: read() }) })
    ui.show(current); await flush()
    assert.equal(ui.show(current).rows.find((row) => row.id === "design").detail, "tier.optional.off")
    assert.equal(ui.show(current).rows.find((row) => row.id === "oidc").detail, "tier.mandatory")
  } finally { ui.cleanup(); rmSync(dir, { recursive: true, force: true }) }
})

test("mandatory rules are readonly even if disabled, and optional switches use their API name", async () => {
  const gui = loadGui()
  const peer = server(gui, rules, { disabled: ["oidc"] })
  const ui = setup(gui, { sidecar: peer })
  const current = session("sidecar")
  try {
    ui.show(current); await flush()
    const view = ui.show(current)
    assert.equal(view.rows.find((row) => row.id === "oidc").run, undefined)
    assert.equal(view.rows.find((row) => row.id === "oidc").icon, "lock")
    await assert.rejects(peer.handlers.setDisabled({ name: "oidc", disabled: true }))
    await assert.rejects(peer.handlers.setDisabled({ name: "unknown", disabled: true }))
    view.rows.find((row) => row.id === "design").run(); await flush()
    assert.deepEqual(peer.calls[1].input, { name: "design", disabled: true })
    assert.equal(ui.show(current).rows.find((row) => row.id === "design").detail, "tier.optional.off")
    ui.show(current).rows.find((row) => row.id === "design").run(); await flush()
    assert.deepEqual(peer.calls[2].input, { name: "design", disabled: false })
  } finally { ui.cleanup() }
})

test("remote sessions use RPC, never a shell, and invalid API names cannot be switched", async () => {
  const gui = loadGui()
  const peer = server(gui, [{ name: "my_rule-2", title: "Remote", optional: true }])
  const ui = setup(gui, { ssh: peer })
  const current = session("ssh", "/remote")
  try {
    ui.show(current); await flush()
    ui.show(current).rows[0].run(); await flush()
    assert.deepEqual(peer.calls[1].input, { name: "my_rule-2", disabled: true })
    assert.deepEqual(peer.calls[1].call.location, { directory: "/remote" })
  } finally { ui.cleanup() }
  const invalid = server(gui, [{ name: "bad'; command", title: "Bad", optional: true }])
  const badUi = setup(gui, { ssh: invalid })
  try {
    badUi.show(current); await flush()
    assert.equal(badUi.show(current).rows[0].id, "failed")
    // Both the globs request and its legacy fallback were rejected by the server.
    assert.equal(invalid.calls.length, 2)
  } finally { badUi.cleanup() }
})

test("pill UX includes counts, empty and offline states and a partial profile sync warning", async () => {
  const gui = loadGui()
  const peer = server(gui, rules, { profileFailures: 1 })
  const ui = setup(gui, { sidecar: peer })
  const current = session("sidecar")
  try {
    ui.show(current); await flush()
    let view = ui.show(current)
    assert.equal(view.icon, "shield")
    view.rows.find((row) => row.id === "paket").run(); await flush()
    view = ui.show(current)
    assert.equal(view.label, "pill (1)")
    assert.equal(view.tone, "warning")
    assert.equal(view.rows.find((row) => row.id === "paket").icon, "circle-ban-sign")
    assert.equal(ui.toasts[0].variant, "warning")
    assert.equal(ui.toasts[0].description, "sync.partial")
    peer.connected = false
    view = ui.show(current)
    assert.equal(view.rows[0].id, "failed")
    assert.equal(view.rows[0].run, undefined)
    peer.connected = true
    ui.show(current); await flush()
    assert.equal(ui.show(current).rows.find((row) => row.id === "paket").detail, "tier.optional.off")
  } finally { ui.cleanup() }
  const emptyUi = setup(gui, { sidecar: server(gui, []) })
  try {
    emptyUi.show(current); await flush()
    assert.equal(emptyUi.show(current).rows[0].id, "none")
  } finally { emptyUi.cleanup() }
  const unavailable = { failList: true }
  const failingPeer = server(gui, rules, unavailable)
  const failingUi = setup(gui, { sidecar: failingPeer })
  try {
    failingUi.show(current); await flush()
    const failed = failingUi.show(current).rows[0]
    assert.equal(failed.id, "failed")
    assert.equal(failed.tone, "danger")
    unavailable.failList = false
    failed.run(); await flush()
    assert.equal(failingUi.show(current).rows.length, 3)
  } finally { failingUi.cleanup() }
})
