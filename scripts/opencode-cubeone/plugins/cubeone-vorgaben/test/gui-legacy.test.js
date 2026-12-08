import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import Module, { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"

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

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "vorgaben-gui-test-"))
}

test("titleOf reads titel: from vorgabe front matter, else the first heading, else the id", () => {
  const gui = loadGui()
  assert.equal(gui.titleOf("vorgabe", "oidc", '---\ntitel: OIDC\npfade:\n  - "**/*auth*"\n---\nText'), "OIDC")
  assert.equal(gui.titleOf("vorgabe", "bash", '---\ntitel: "Bash Coding Standards"\n---\n# x'), "Bash Coding Standards")
  assert.equal(gui.titleOf("always", "design", "---\ntitel: Design\n---\n# Icons\n"), "Design")
  assert.equal(gui.titleOf("always", "kundenrechner", "# Kundenrechner\n\nText."), "Kundenrechner")
  assert.equal(gui.titleOf("always", "x", "Nur Text."), "x")
})

test("listRules merges the four folders and a managed id wins a name clash", () => {
  const gui = loadGui()
  const mandatoryAlways = tempDir()
  const optionalAlways = tempDir()
  const mandatoryVorgaben = tempDir()
  const optionalVorgaben = tempDir()
  try {
    writeFileSync(path.join(mandatoryAlways, "geheimnisse.md"), "# Geheimnisse\n\nNichts in Git.")
    writeFileSync(path.join(optionalAlways, "paketinstallation.md"), "# Paketinstallation\n\nScoop verwenden.")
    writeFileSync(path.join(mandatoryVorgaben, "oidc.md"), '---\ntitel: OIDC\npfade:\n  - "**/*auth*"\n---\nText')
    writeFileSync(path.join(optionalVorgaben, "design.md"), '---\ntitel: Design\npfade:\n  - "**/*.tsx"\n---\nText')
    // Same id as the mandatory folder: the user's copy must lose, exactly like loadRules in server.js.
    writeFileSync(path.join(optionalAlways, "geheimnisse.md"), "# Von mir überschrieben\n\nSollte nie erscheinen.")

    const dirs = [
      { dir: mandatoryAlways, kind: "always", tier: "mandatory" },
      { dir: optionalAlways, kind: "always", tier: "optional" },
      { dir: mandatoryVorgaben, kind: "vorgabe", tier: "mandatory" },
      { dir: optionalVorgaben, kind: "vorgabe", tier: "optional" },
    ]
    const rules = gui.listRules(dirs)
    assert.deepEqual(rules.map((rule) => rule.id).sort(), ["design", "geheimnisse", "oidc", "paketinstallation"])
    const geheimnisse = rules.find((rule) => rule.id === "geheimnisse")
    assert.equal(geheimnisse.tier, "mandatory")
    assert.equal(geheimnisse.title, "Geheimnisse")
    const design = rules.find((rule) => rule.id === "design")
    assert.equal(design.tier, "optional")
    assert.equal(design.title, "Design")
  } finally {
    for (const dir of [mandatoryAlways, optionalAlways, mandatoryVorgaben, optionalVorgaben]) rmSync(dir, { recursive: true, force: true })
  }
})

test("read/writeDisabled round-trip and tolerate a missing file", () => {
  const gui = loadGui()
  const dir = tempDir()
  try {
    const file = path.join(dir, "deaktiviert.json")
    assert.deepEqual(gui.readDisabled(file), new Set())
    gui.writeDisabled(file, new Set(["design", "Paketinstallation"]))
    assert.deepEqual([...gui.readDisabled(file)].sort(), ["design", "paketinstallation"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("main lists the configured folders and toggles only optional rules", () => {
  const gui = loadGui()
  const root = tempDir()
  try {
    const folders = ["rules", "optional", "vorgaben", "eigene"].map((name) => path.join(root, name))
    for (const folder of folders) mkdirSync(folder)
    writeFileSync(path.join(folders[0], "geheimnisse.md"), "# Geheimnisse\n\nNichts in Git.")
    writeFileSync(path.join(folders[1], "paket.md"), "# Paketinstallation\n\nScoop.")
    writeFileSync(path.join(folders[2], "oidc.md"), "---\ntitel: OIDC\n---\nText")
    const options = { rulesMandatory: folders[0], rulesOptional: folders[1], dirs: [folders[2], folders[3]], disabledFile: path.join(root, "aus.json") }
    let provided
    gui.default.main({ options, provide: (token, impl) => (provided = { token, impl }) })
    assert.equal(provided.token, gui.Vorgaben)
    const first = JSON.parse(provided.impl.list())
    assert.deepEqual(first.rules.map((rule) => rule.id).sort(), ["geheimnisse", "oidc", "paket"])
    assert.deepEqual(first.disabled, [])
    assert.deepEqual(JSON.parse(provided.impl.toggle("paket")).disabled, ["paket"])
    assert.deepEqual(JSON.parse(provided.impl.toggle("geheimnisse")).disabled, ["paket"])
    assert.deepEqual(JSON.parse(provided.impl.toggle("oidc")).disabled, ["paket"])
    assert.deepEqual(JSON.parse(provided.impl.toggle("paket")).disabled, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the pill shows what main lists, mandatory rules without a button, and toggles optional ones", async () => {
  const gui = loadGui()
  const added = []
  const texts = { "tier.mandatory": "Pflicht", "tier.optional.on": "aktiv", "tier.optional.off": "aus" }
  let disabled = []
  const rules = [
    { id: "geheimnisse", kind: "always", tier: "mandatory", title: "Geheimnisse" },
    { id: "paket", kind: "always", tier: "optional", title: "Paketinstallation" },
  ]
  const toggled = []
  const controller = new AbortController()
  const cleanup = gui.default.setup({
    t: (key) => texts[key] ?? key,
    add: (_registry, value) => added.push(value),
    signal: controller.signal,
    main: (token) => {
      assert.equal(token, gui.Vorgaben)
      return {
        list: async () => JSON.stringify({ rules, disabled }),
        toggle: async (id) => (toggled.push(id), (disabled = disabled.includes(id) ? [] : [id]), JSON.stringify({ rules, disabled })),
      }
    },
  })
  const pill = added.find((item) => item.id === "vorgaben")
  assert.equal(added.find((item) => item.id === "cursor-rules").show({}), undefined)
  assert.equal(pill.show({}).rows[0].id, "loading")
  await new Promise((resolve) => setTimeout(resolve, 10))
  const view = pill.show({})
  assert.equal(view.icon, "shield")
  const mandatory = view.rows.find((row) => row.id === "geheimnisse")
  assert.equal(mandatory.detail, "Pflicht")
  assert.equal(mandatory.run, undefined)
  view.rows.find((row) => row.id === "paket").run()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(toggled, ["paket"])
  assert.equal(pill.show({}).rows.find((row) => row.id === "paket").detail, "aus")
  assert.equal(pill.show({}).tone, "warning")
  controller.abort()
  cleanup()
})

const flush = () => new Promise((resolve) => setImmediate(resolve))

test("legacy mode uses configured local files for missing and false router options", async () => {
  const gui = loadGui()
  const root = tempDir()
  const folders = ["required", "optional", "managed", "personal"].map((name) => path.join(root, name))
  for (const folder of folders) mkdirSync(folder)
  writeFileSync(path.join(folders[0], "required.md"), "# Required")
  writeFileSync(path.join(folders[1], "optional.md"), "# Optional")
  const file = path.join(root, "disabled.json")
  const options = { rulesMandatory: folders[0], rulesOptional: folders[1], dirs: folders.slice(2), disabledFile: file }
  try {
    for (const router of [undefined, false]) {
      let ipc
      gui.default.main({ options: { ...options, router }, provide: (_token, handlers) => { ipc = handlers } })
      let pill
      const ui = gui.default.setup({
        options: { ...options, router }, t: (key) => key, add: (_registry, value) => { pill = value },
        main: () => ({ list: async () => ipc.list(), toggle: async (id) => ipc.toggle(id) }),
      })
      try {
        await flush()
        assert.deepEqual(pill.show({}).rows.map((row) => row.id), ["optional", "required"])
        assert.equal(pill.show({}).rows.find((row) => row.id === "required").run, undefined)
        pill.show({}).rows.find((row) => row.id === "optional").run()
        await flush()
        assert.equal(pill.show({}).rows.find((row) => row.id === "optional").detail, "tier.optional.off")
        assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).disabled, ["optional"])
        pill.show({}).rows.find((row) => row.id === "optional").run()
        await flush()
      } finally { ui() }
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("legacy IPC load errors are visible and retryable", async () => {
  const gui = loadGui()
  let pill
  let broken = true
  const cleanup = gui.default.setup({
    options: {}, t: (key) => key, add: (_registry, value) => { pill = value },
    main: () => ({ list: async () => { if (broken) throw new Error("private"); return JSON.stringify({ rules: [], disabled: [] }) } }),
  })
  try {
    await flush()
    assert.equal(pill.show({}).rows[0].id, "failed")
    broken = false
    pill.show({}).rows[0].run()
    await flush()
    assert.equal(pill.show({}).rows[0].id, "none")
  } finally { cleanup() }
})

test("legacy mode blocks remote sessions of unknown mode and stale local buttons", async () => {
  const gui = loadGui()
  const rules = [{ id: "design", kind: "vorgabe", tier: "optional", title: "Design" }]
  for (const router of [undefined, false]) {
    let pill
    let toggles = 0
    let shellCalls = 0
    const here = { key: "local", visit: {}, server: { id: "sidecar" }, directory: "/work" }
    const remote = { key: "remote", visit: {}, server: { id: "ssh", client: { shell: {
      create: async () => { shellCalls += 1 }, get: async () => { shellCalls += 1 },
    } } }, directory: "/remote" }
    let current = here
    const cleanup = gui.default.setup({
      options: { router }, t: (key) => key, add: (_registry, value) => { pill = value },
      sessions: { current: () => current },
      main: () => ({
        list: async () => JSON.stringify({ rules, disabled: [] }),
        toggle: async () => { toggles += 1; return JSON.stringify({ rules, disabled: ["design"] }) },
      }),
    })
    try {
      await flush()
      const oldButton = pill.show({ session: here }).rows[0].run
      assert.equal(pill.show({ session: remote }), undefined)
      current = remote
      const view = pill.show({ session: remote })
      assert.equal(view.tone, "warning")
      assert.equal(view.rows[0].id, "remote-unknown")
      assert.equal(view.rows[0].label, "remote.unknown")
      assert.equal(view.rows[0].run, undefined)
      oldButton()
      await flush()
      assert.equal(toggles, 0)
      assert.equal(shellCalls, 0)
      current = here
      pill.show({ session: here }).rows[0].run()
      await flush()
      assert.equal(toggles, 1)
      assert.equal(pill.show({ session: here }).rows[0].detail, "tier.optional.off")
    } finally { cleanup() }
  }
})
