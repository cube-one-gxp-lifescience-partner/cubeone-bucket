import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import Module, { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import { createPlugin, createRouterRulesRpc, RulesRpc } from "../server.js"
import { applicable, globToRegExp } from "../vorgaben.js"
import { createBoundedMatcher } from "../bounded-match.js"

// Test-only matcher: content regular expressions are checked like the production child process;
// glob path matching runs in process with the bounded matcher in production.
const match = (rules, files, text, directory) => {
  const prepared = rules.map((item) => ({
    ...item, matchers: item.patterns.map(globToRegExp),
    content: item.content === null ? undefined : new RegExp(item.content, "i"),
  }))
  return applicable(prepared, files, text, directory).map((hit) => ({
    ...hit, rule: rules.find((item) => item.id === hit.rule.id),
  }))
}

const rule = (name, { paths = [], content = null, optional = false, body = name } = {}) => ({
  name, title: name, paths, content, optional, path: `/v1/rules/${name}.md`,
  markdown: paths.length || content !== null
    ? `---\ntitel: "${name}"\noptional: ${optional}\n---\n${body}`
    : `# ${name}\n${body}`,
})

async function harness(initial, options = {}) {
  let snapshot = initial
  const values = new Map()
  let disposed = 0
  const warnings = []
  const source = {
    getSnapshot: () => snapshot,
    refresh: async () => snapshot,
    dispose: () => { disposed += 1 },
  }
  const hooks = {}
  let rpc
  const ctx = {
    options: { router: true, dirs: ["does-not-exist"], rulesOptional: "does-not-exist" },
    rpc: { register: async (contract, handlers) => { rpc = { contract, ...handlers } } },
    location: { directory: process.cwd() },
    session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
    storage: { get: async (key) => values.get(key), set: async (key, value) => values.set(key, value),
      remove: async (key) => values.delete(key) },
  }
  const plugin = createPlugin({
    createRouterSource: async () => source,
    credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }),
    matchRouterRules: match,
    warn: (message) => warnings.push(message),
    ...options,
  })
  const cleanup = await plugin.setup(ctx)
  return { hooks, ctx, rpc, values, warnings, cleanup, set: (next) => { snapshot = next },
    disable: async (...names) => { for (const name of names) await rpc.setDisabled({ name, disabled: true }) },
    disposed: () => disposed }
}

const event = (sessionID = "s1") => ({ sessionID, system: [], messages: [] })
const write = (sessionID, name, content = "text") => ({
  tool: "write", sessionID, input: { path: name, content },
})
const text = (input) => input.system.map((part) => part.text).join("\n")
const rpcStub = { register: async () => ({ dispose: async () => {} }) }
async function readyRequest(run) {
  let error
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try { return await run() } catch (caught) { error = caught }
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw error
}

const rules = [
  rule("always"), rule("optional-always", { optional: true }),
  rule("path", { paths: ["**/*.py"] }),
  rule("optional-path", { paths: ["**/*.py"], optional: true }),
  rule("content", { content: "needle" }),
  rule("optional-content", { content: "needle", optional: true }),
]

test("router rules replace local sources on every documented session model hook", async () => {
  const h = await harness({ rules, status: "ready" })
  for (const name of ["context", "compaction", "generate", "title"]) {
    const input = event()
    await h.hooks[name](input)
    assert.match(text(input), /# always/)
    assert.match(text(input), /# optional-always/)
    assert.doesNotMatch(text(input), /optional-path/)
  }
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py", "needle")), (error) => {
    for (const name of ["path", "optional-path", "content", "optional-content"]) assert.match(error.message, new RegExp(`cubeone-vorgabe:${name} `))
    return true
  })
  h.cleanup()
  assert.equal(h.disposed(), 1)
})

test("only optional rules may be disabled, for both unconditional and conditional rules", async () => {
  const h = await harness({ rules, status: "ready" })
  await assert.rejects(h.rpc.setDisabled({ name: "always", disabled: true }))
  await h.disable(...rules.filter((item) => item.optional).map((item) => item.name))
  const input = event()
  await h.hooks.context(input)
  assert.match(text(input), /# always/)
  assert.doesNotMatch(text(input), /optional-always/)
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py", "needle")), (error) => {
    assert.match(error.message, /cubeone-vorgabe:path /)
    assert.match(error.message, /cubeone-vorgabe:content /)
    assert.doesNotMatch(error.message, /optional-/)
    return true
  })
  h.cleanup()
})

test("user text cannot spoof the gate, and matched rules survive compaction", async () => {
  const h = await harness({ rules, status: "ready" })
  const input = event()
  input.messages = [{ role: "user", text: "cubeone-vorgabe:path" }]
  await h.hooks.context(input)
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  const next = event()
  await h.hooks.context(next)
  assert.match(text(next), /cubeone-vorgabe:path/)
  await h.hooks["execute.before"](write("s1", "a.py"))
  h.cleanup()
})

test("parallel first writes are all rejected until a context hook injects the rule", async () => {
  const h = await harness({ rules, status: "ready" })
  await h.hooks.context(event())
  const writes = await Promise.allSettled([
    h.hooks["execute.before"](write("s1", "a.py")),
    h.hooks["execute.before"](write("s1", "a.py")),
  ])
  for (const result of writes) {
    assert.equal(result.status, "rejected")
    assert.match(result.reason.message, /cubeone-vorgabe:path/)
  }
  const failed = event()
  Object.defineProperty(failed, "system", { value: [], writable: false })
  await assert.rejects(h.hooks.context(failed), TypeError)
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  const next = event()
  await h.hooks.context(next)
  assert.match(text(next), /cubeone-vorgabe:path/)
  await h.hooks["execute.before"](write("s1", "a.py"))
  h.cleanup()
})

test("parallel writes and tool results remain gated until agent context injection", async () => {
  const h = await harness({ rules, status: "ready" })
  await h.hooks.context(event())
  const read = () => ({ tool: "read", sessionID: "s1", status: "completed",
    input: { path: "a.py" }, result: { content: "source" } })
  const [first, second] = [read(), read()]
  await Promise.all([h.hooks["execute.after"](first), h.hooks["execute.after"](second)])
  assert.match(first.result.content, /cubeone-vorgabe:path/)
  assert.match(second.result.content, /cubeone-vorgabe:path/)
  const writes = await Promise.allSettled([
    h.hooks["execute.before"](write("s1", "a.py")),
    h.hooks["execute.before"](write("s1", "a.py")),
  ])
  for (const result of writes) {
    assert.equal(result.status, "rejected")
    assert.match(result.reason.message, /cubeone-vorgabe:path/)
  }
  for (const kind of ["compaction", "generate", "title"]) {
    const auxiliary = event()
    await h.hooks[kind](auxiliary)
    assert.match(text(auxiliary), /cubeone-vorgabe:path/)
    await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  }
  const context = event()
  await h.hooks.context(context)
  assert.match(text(context), /cubeone-vorgabe:path/)
  await Promise.all([h.hooks["execute.before"](write("s1", "a.py")),
    h.hooks["execute.before"](write("s1", "a.py"))])
  const later = read()
  await h.hooks["execute.after"](later)
  assert.match(later.result.content, /cubeone-verweis:path/)
  h.cleanup()
})

test("router context leaves historical legacy text untouched and a new session starts clean", async () => {
  const h = await harness({ rules, status: "ready" })
  await h.disable("optional-path")
  const old = event()
  old.messages = [{ role: "user", text: "--- cubeone-vorgabe:optional-path | legacy ---\nold text" },
    { role: "tool", text: "--- cubeone-vorgabe:optional-path | legacy ---\nold text" }]
  const original = structuredClone(old.messages)
  await h.hooks.context(old)
  assert.deepEqual(old.messages, original)
  assert.doesNotMatch(text(old), /old text/)
  const fresh = event("new-session")
  await h.hooks.context(fresh)
  assert.deepEqual(fresh.messages, [])
  assert.doesNotMatch(text(fresh), /old text/)
  h.cleanup()
})

test("router ruleset revision preserves prior content hits without retaining file data", async () => {
  const old = rule("content", { content: "oldneedle", body: "Old rule" })
  const revised = rule("content", { content: "newneedle", body: "New rule" })
  const h = await harness({ rules: [old], status: "ready" })
  const read = { tool: "read", sessionID: "s1", status: "completed",
    input: { path: "a.txt" }, result: { content: "oldneedle newneedle" } }
  await h.hooks["execute.after"](read)
  await h.hooks.context(event())
  h.set({ rules: [revised], status: "ready" })
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /New rule/)
  const summary = event()
  await h.hooks.compaction(summary)
  assert.match(text(summary), /New rule/)
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /New rule/)
  const context = event()
  await h.hooks.context(context)
  assert.match(text(context), /New rule/)
  assert.doesNotMatch(text(context), /Old rule|oldneedle|newneedle/)
  await h.hooks["execute.before"](write("s1", "a.txt", "replacement"))
  h.cleanup()
})

test("router path hits survive a revision to a content filter with the production matcher", async () => {
  const old = rule("changed", { paths: ["**/*.py"], body: "Old path rule" })
  const revised = rule("changed", { content: "newneedle", body: "New content rule" })
  const productionMatcher = createBoundedMatcher(undefined, 30000)
  let latestHits
  const observedMatcher = async (...args) => {
    latestHits = await productionMatcher(...args)
    return latestHits
  }
  observedMatcher.dispose = () => productionMatcher.dispose()
  const h = await harness({ rules: [old], status: "ready" }, { matchRouterRules: observedMatcher })
  try {
    const read = { tool: "read", sessionID: "s1", status: "completed",
      input: { path: "a.py" }, result: { content: "newneedle" } }
    await h.hooks["execute.after"](read)
    assert.match(read.result.content, /Old path rule/)
    await h.hooks.context(event())
    h.set({ rules: [revised], status: "ready" })
    await assert.rejects(h.hooks["execute.before"](write("s1", "a.py", "replacement")), /New content rule/)
    assert.deepEqual(latestHits, [])
    const context = event()
    await h.hooks.context(context)
    assert.match(text(context), /New content rule/)
    assert.doesNotMatch(text(context), /Old path rule|newneedle/)
    await h.hooks["execute.before"](write("s1", "a.py", "replacement"))
  } finally {
    h.cleanup()
  }
})

test("a matcher timeout blocks neither the file action nor the context and invents no matches", async () => {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  const signals = []
  const closed = new Promise((resolve) => child.once("close", resolve))
  child.kill = (signal) => {
    signals.push(signal)
    queueMicrotask(() => child.emit("close", null))
    return true
  }
  const matcher = createBoundedMatcher(() => child, 20)
  const h = await harness({ rules: [
    rule("path", { paths: ["**/*.py"], body: "Path rule" }),
    rule("content", { content: "needle", body: "Content rule" }),
    rule("always", { body: "Always rule" }),
  ], status: "ready" }, { matchRouterRules: matcher })
  try {
    // The technical matching failure must not block the step: it proceeds without rule hits.
    await h.hooks["execute.before"](write("s1", "unmatched.txt", "replacement"))
    assert.ok(h.warnings.includes("match"))
    const context = event()
    await h.hooks.context(context)
    // Always rules keep working while matching is broken, and no conditional match is invented.
    assert.match(text(context), /Always rule/)
    assert.doesNotMatch(text(context), /Path rule|Content rule/)
    await closed
    assert.deepEqual(signals, ["SIGKILL"])
  } finally {
    h.cleanup()
  }
})

test("a failed subagent directory lookup blocks neither file actions nor the context and resolves later", async () => {
  let fail = true
  let lookups = 0
  const h = await harness({ rules: [
    rule("path", { paths: ["src/*.py"], body: "Path rule" }),
    rule("always", { body: "Always rule" }),
  ], status: "ready" })
  // The plugin location stays set on purpose: it must never substitute a failed session lookup.
  assert.equal(h.ctx.location.directory, process.cwd())
  h.ctx.session.get = async () => {
    lookups += 1
    if (fail) throw new Error("Subagent session not found")
    return { location: { directory: process.cwd() } }
  }
  // While unresolved, the write and the read run; no rule is invented, the warning is honest.
  await h.hooks["execute.before"](write("child", "src/a.py", "text"))
  const read = { tool: "read", sessionID: "child", status: "completed",
    input: { path: "src/a.py" }, result: { content: "text" } }
  await h.hooks["execute.after"](read)
  assert.equal(read.result.content, "text")
  assert.ok(h.warnings.includes("directory"))
  const unresolved = event("child")
  await h.hooks.context(unresolved)
  assert.match(text(unresolved), /Always rule/)
  assert.doesNotMatch(text(unresolved), /Path rule/)
  // After the lookup succeeds the directory is resolved: the scoped rule now gates the edit.
  fail = false
  await assert.rejects(h.hooks["execute.before"](write("child", "src/a.py", "text")), /Path rule/)
  assert.ok(lookups >= 2)
  await h.hooks.context(event("child"))
  await h.hooks["execute.before"](write("child", "src/a.py", "text"))
  h.cleanup()
})

test("a transient session lookup failure inside one hook is retried without blocking the next step", async () => {
  let failures = 1
  let lookups = 0
  const h = await harness({ rules: [rule("path", { paths: ["src/*.py"], body: "Path rule" })], status: "ready" })
  h.ctx.session.get = async () => {
    lookups += 1
    if (failures > 0) {
      failures -= 1
      throw new Error("Subagent session not found yet")
    }
    return { location: { directory: process.cwd() } }
  }
  // The first write is gated by the rule, not by the transient lookup failure.
  await assert.rejects(h.hooks["execute.before"](write("child", "src/a.py", "text")), /Path rule/)
  assert.ok(lookups >= 2)
  await h.hooks.context(event("child"))
  await h.hooks["execute.before"](write("child", "src/a.py", "text"))
  h.cleanup()
})

test("a child session in another project matches its own cursor rules, not the plugin location's", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "router-projects-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (name, globs, body) => {
    const file = path.join(root, name, ".cursor", "rules", "scoped.mdc")
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `---\nglobs:\n  - "${globs}"\n---\n${body}\n`)
  }
  put("project-a", "**/*.ts", "Project A rule")
  put("project-b", "**/*.js", "Project B rule")
  const h = await harness({ rules: [], status: "ready" })
  h.ctx.location = { directory: path.join(root, "project-a") }
  h.ctx.session.get = async ({ sessionID }) => ({
    location: { directory: path.join(root, sessionID === "child" ? "project-b" : "project-a") },
  })
  // The child runs in project B: its own cursor rule gates, never the plugin location's rule.
  await assert.rejects(
    h.hooks["execute.before"]({ tool: "write", sessionID: "child", input: { path: "src/new.js" } }),
    (error) => /Project B rule/.test(error.message) && !/Project A rule/.test(error.message),
  )
  await assert.rejects(
    h.hooks["execute.before"]({ tool: "write", sessionID: "root", input: { path: "src/new.ts" } }),
    (error) => /Project A rule/.test(error.message) && !/Project B rule/.test(error.message),
  )
  h.cleanup()
})

test("legacy mode blocks file access until the session's own directory resolves and never uses the plugin location", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "legacy-projects-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rulesDir = path.join(root, "rules")
  mkdirSync(rulesDir, { recursive: true })
  writeFileSync(path.join(rulesDir, "p.md"), '---\ntitel: "Pfad"\npfade:\n  - "src/*.py"\n---\nPfadregel\n')
  const projectA = path.join(root, "project-a")
  mkdirSync(projectA, { recursive: true })
  const pluginLocation = path.join(root, "plugin-location")
  mkdirSync(pluginLocation, { recursive: true })
  const hooks = {}
  const hook = async (name, fn) => { hooks[name] = fn }
  const plugin = createPlugin()
  const cleanup = await plugin.setup({
    options: { dirs: [rulesDir], gate: true },
    location: { directory: pluginLocation },
    session: {
      get: async ({ sessionID }) => {
        if (sessionID === "lost") throw new Error("Subagent session not found")
        return { location: { directory: projectA } }
      },
      hook,
    },
    tool: { hook },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  })
  t.after(cleanup)
  // The scoped rule gates a project-relative write.
  await assert.rejects(hooks["execute.before"](write("s1", "src/a.py", "text")), /Pfadregel/)
  await hooks.context(event("s1"))
  await hooks["execute.before"](write("s1", "src/a.py", "text"))
  // A file outside the session's project must not be matched via the plugin location.
  await hooks["execute.before"](write("s1", path.join(pluginLocation, "src", "b.py"), "text"))
  // An unresolved directory blocks neither writes nor reads; no rule is invented.
  await hooks["execute.before"](write("lost", "src/a.py", "text"))
  const lost = { tool: "read", sessionID: "lost", status: "completed",
    input: { path: "src/a.py" }, result: { content: "text" } }
  await hooks["execute.after"](lost)
  assert.equal(lost.result.content, "text")
})

test("child subagent sessions get always rules and their own gate state", async () => {
  const h = await harness({ rules: [
    rule("always", { body: "Always rule" }),
    rule("path", { paths: ["**/*.py"], body: "Path rule" }),
  ], status: "ready" })
  // Parent: gate first blocks the write, then the context hook injects the rule and it passes.
  await h.hooks.context(event("parent"))
  await assert.rejects(h.hooks["execute.before"](write("parent", "a.py", "text")), /cubeone-vorgabe:path/)
  await h.hooks.context(event("parent"))
  await h.hooks["execute.before"](write("parent", "a.py", "text"))
  // A child starts with its own state: always rules are present, the conditional gate starts closed.
  const child = event("developer-child")
  await h.hooks.context(child)
  assert.match(text(child), /Always rule/)
  assert.doesNotMatch(text(child), /cubeone-vorgabe:path/)
  await assert.rejects(h.hooks["execute.before"](write("developer-child", "a.py", "text")), /cubeone-vorgabe:path/)
  await h.hooks.context(event("developer-child"))
  await h.hooks["execute.before"](write("developer-child", "a.py", "text"))
  h.cleanup()
})

test("router content hits survive disabling, removal and a temporary unavailable snapshot", async () => {
  const old = rule("optional_content", { content: "oldneedle", optional: true, body: "Old rule" })
  const revised = rule("optional_content", { content: "newneedle", optional: true, body: "New rule" })
  const h = await harness({ rules: [old], status: "ready" })
  await h.hooks["execute.after"]({ tool: "read", sessionID: "s1", status: "completed",
    input: { path: "a.txt" }, result: { content: "oldneedle newneedle" } })
  await h.hooks.context(event())
  await h.disable("optional_content")
  const disabled = event()
  await h.hooks.context(disabled)
  assert.doesNotMatch(text(disabled), /Old rule|New rule/)
  await h.hooks["execute.before"](write("s1", "a.txt", "replacement"))
  h.set({ rules: [revised], status: "ready" })
  await h.rpc.setDisabled({ name: "optional_content", disabled: false })
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /New rule/)
  await h.hooks.context(event())
  h.set({ rules: [], status: "ready" })
  const removed = event()
  await h.hooks.context(removed)
  assert.doesNotMatch(text(removed), /New rule/)
  h.set({ rules: [revised], status: "ready" })
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /New rule/)
  await h.hooks.context(event())
  h.set({ rules: null, status: "warning" })
  await assert.rejects(h.hooks.context(event()), /Router/)
  h.set({ rules: [revised], status: "ready" })
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /New rule/)
  h.cleanup()
})

test("router identity changes discard preserved content hits", async () => {
  let subject = "synthetic_principal_123456789"
  const h = await harness({ rules: [rule("content", { content: "needle" })], status: "ready" },
    { credentials: async () => ({ token: "test-token", subject }) })
  await h.hooks["execute.after"]({ tool: "read", sessionID: "s1", status: "completed",
    input: { path: "a.txt" }, result: { content: "needle" } })
  await h.hooks.context(event())
  subject = "different_principal_123456789"
  const next = event()
  await h.hooks.context(next)
  assert.doesNotMatch(text(next), /cubeone-vorgabe:content/)
  await h.hooks["execute.before"](write("s1", "a.txt", "replacement"))
  h.cleanup()
})

test("credential failure quarantines hits and restores them only for the same identity", async () => {
  let subject = "synthetic_principal_123456789"
  let available = true
  const credentials = async () => {
    if (!available) throw new Error("private credential failure")
    return { token: "test-token", subject }
  }
  const h = await harness({ rules: [rule("content", { content: "needle", body: "Content rule" })], status: "ready" },
    { credentials })
  try {
    await h.hooks["execute.after"]({ tool: "read", sessionID: "s1", status: "completed",
      input: { path: "a.txt" }, result: { content: "needle" } })
    await h.hooks.context(event())
    available = false
    await assert.rejects(h.hooks.context(event()), (error) => {
      assert.match(error.message, /Router/)
      assert.doesNotMatch(error.message, /private credential/)
      return true
    })
    await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /Router/)
    available = true
    await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /Content rule/)
    const recovered = event()
    await h.hooks.context(recovered)
    assert.match(text(recovered), /Content rule/)
    await h.hooks["execute.before"](write("s1", "a.txt", "replacement"))

    available = false
    await assert.rejects(h.hooks.context(event()), /Router/)
    available = true
    subject = "different_principal_123456789"
    const different = event()
    await h.hooks.context(different)
    assert.doesNotMatch(text(different), /Content rule/)
    await h.hooks["execute.before"](write("s1", "a.txt", "replacement"))
    subject = "synthetic_principal_123456789"
    const returned = event()
    await h.hooks.context(returned)
    assert.doesNotMatch(text(returned), /Content rule/)
  } finally {
    h.cleanup()
  }
})

test("a failed final credential check quarantines hits; a confirmed different scope discards them", async () => {
  let subject = "synthetic_principal_123456789"
  let calls = 0
  let failAt = 0
  let switchAt = 0
  const credentials = async () => {
    calls += 1
    if (calls === failAt) throw new Error("private credential failure")
    if (calls === switchAt) subject = "different_principal_123456789"
    return { token: "test-token", subject }
  }
  const h = await harness({ rules: [rule("content", { content: "needle", body: "Content rule" })], status: "ready" },
    { credentials })
  try {
    await h.hooks["execute.after"]({ tool: "read", sessionID: "s1", status: "completed",
      input: { path: "a.txt" }, result: { content: "needle" } })
    await h.hooks.context(event())
    failAt = calls + 2
    await assert.rejects(h.hooks.context(event()), /Router/)
    await assert.rejects(h.hooks["execute.before"](write("s1", "a.txt", "replacement")), /Content rule/)
    await h.hooks.context(event())
    switchAt = calls + 2
    await assert.rejects(h.hooks.context(event()), /Router/)
    subject = "synthetic_principal_123456789"
    const returned = event()
    await h.hooks.context(returned)
    assert.doesNotMatch(text(returned), /Content rule/)
  } finally {
    h.cleanup()
  }
})

test("a matcher started under an old identity cannot finish under a new identity", async () => {
  let subject = "synthetic_principal_123456789"
  let release
  let started
  const matching = new Promise((resolve) => { started = resolve })
  const wait = new Promise((resolve) => { release = resolve })
  const matchDelayed = async (activeRules) => {
    started()
    await wait
    return activeRules.map((item) => ({ rule: item, files: ["a.txt"] }))
  }
  const h = await harness({ rules: [rule("content", { content: "needle" })], status: "ready" }, {
    credentials: async () => ({ token: "test-token", subject }), matchRouterRules: matchDelayed,
  })
  try {
    const pending = h.hooks["execute.before"](write("s1", "a.txt", "needle"))
    await matching
    subject = "different_principal_123456789"
    await h.hooks.context(event())
    release()
    await assert.rejects(pending, /Router/)
  } finally {
    release()
    h.cleanup()
  }
})

test("refresh and session isolation cannot keep obsolete matched or shown rules", async () => {
  const h = await harness({ rules, status: "ready" })
  await h.hooks.context(event())
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  h.set({ rules: [rule("path", { paths: ["**/*.py"], body: "new policy" })], status: "ready" })
  const refreshed = event()
  await h.hooks.context(refreshed)
  assert.doesNotMatch(text(refreshed), /cubeone-vorgabe:path/)
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /new policy/)
  await h.hooks.context(event("s2"))
  await assert.rejects(h.hooks["execute.before"](write("s2", "a.py")), /new policy/)
  h.cleanup()
})

test("a temporary unavailable snapshot quarantines and restores unchanged path hits", async () => {
  const h = await harness({ rules, status: "ready" })
  await h.hooks.context(event())
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  h.set({ rules: null, status: "warning" })
  await assert.rejects(h.hooks.context(event()), /Router/)
  h.set({ rules, status: "ready" })
  const recovered = event()
  await h.hooks.context(recovered)
  assert.match(text(recovered), /cubeone-vorgabe:path/)
  await h.hooks["execute.before"](write("s1", "a.py"))
  h.cleanup()
})

test("no validated cache blocks all model hooks and file calls; stale cache warns", async () => {
  const h = await harness({ rules: null, status: "warning" })
  for (const name of ["context", "compaction", "generate", "title"]) {
    await assert.rejects(h.hooks[name](event()), /Router/)
  }
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /Router/)
  h.set({ rules, status: "warning" })
  const input = event()
  await h.hooks.context(input)
  assert.match(text(input), /Router/)
  assert.match(text(input), /# always/)
  assert.ok(h.warnings.length > 0)
  assert.ok(h.warnings.every((warning) => !warning.includes("# always")))
  h.cleanup()
})

test("missing safe matcher fails closed instead of running untrusted regular expressions", async () => {
  const h = await harness({ rules, status: "ready" }, { matchRouterRules: undefined })
  await assert.rejects(h.hooks.context(event()), /Router/)
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /Router/)
  h.cleanup()
})

test("an explicitly missing matcher blocks before loading rules", async () => {
  let sourceCalled = false
  const h = await harness({ rules: [], status: "ready" }, {
    matchRouterRules: undefined, createRouterSource: async () => { sourceCalled = true; return {} },
  })
  await assert.rejects(h.hooks.context(event()), /Router/)
  assert.equal(sourceCalled, false)
  h.cleanup()
})

test("each setup creates and disposes its own injected matcher", async () => {
  let created = 0
  let disposed = 0
  const createMatcher = () => {
    created += 1
    const matcher = async () => []
    matcher.dispose = () => { disposed += 1 }
    return matcher
  }
  const hooks = {}
  const plugin = createPlugin({ createMatcher, credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }),
    createRouterSource: async () => ({ getSnapshot: () => ({ rules: [], status: "ready" }),
      refresh: async () => {}, dispose: () => {} }) })
  const ctx = { options: { router: true }, rpc: rpcStub, storage: { get: async () => undefined },
    session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } }, tool: { hook: async () => {} } }
  const first = await plugin.setup(ctx)
  const second = await plugin.setup(ctx)
  assert.equal(created, 2)
  first()
  second()
  assert.equal(disposed, 2)
})

test("cleanup prevents delayed startup credentials from creating a source", async () => {
  let resolveCredentials
  let created = 0
  const credentials = new Promise((resolve) => { resolveCredentials = resolve })
  const plugin = createPlugin({ matchRouterRules: match, credentials: () => credentials,
    createRouterSource: async () => { created += 1 } })
  const cleanup = await plugin.setup({ options: { router: true }, rpc: rpcStub,
    session: { get: async () => ({ location: { directory: process.cwd() } }), hook: async () => {} }, tool: { hook: async () => {} } })
  await new Promise((resolve) => setImmediate(resolve))
  cleanup()
  resolveCredentials({ token: "test-token", subject: "synthetic_principal_123456789" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(created, 0)
})

test("router hooks remain active when RPC is unavailable", async () => {
  const hooks = {}
  const plugin = createPlugin({ matchRouterRules: match,
    credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }),
    createRouterSource: async () => ({ getSnapshot: () => ({ rules, status: "ready" }),
      refresh: async () => {}, dispose: () => {} }) })
  const cleanup = await plugin.setup({ options: { router: true }, storage: { get: async () => undefined },
    session: { get: async () => ({ directory: process.cwd() }),
      hook: async (name, fn) => { hooks[name] = fn } },
    tool: { hook: async (name, fn) => { hooks[name] = fn } } })
  await hooks.context(event())
  await assert.rejects(hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  cleanup()
})

test("matcher process spawn failure blocks neither the step nor the context and invents no matches", async () => {
  const h = await harness({ rules, status: "ready" }, {
    matchRouterRules: createBoundedMatcher(() => { throw new Error("sensitive spawn error") }),
  })
  await h.hooks.context(event())
  // The step proceeds without rule hits; no rule text and no spawn error reaches the model.
  await h.hooks["execute.before"](write("s1", "unmatched.txt"))
  assert.ok(h.warnings.includes("match"))
  const read = { tool: "read", sessionID: "s1", status: "completed",
    input: { path: "unmatched.txt" }, result: { content: "text" } }
  await h.hooks["execute.after"](read)
  assert.equal(read.result.content, "text")
  h.cleanup()
})

test("missing durable cache interface leaves the registered hooks fail closed", async () => {
  const hooks = {}
  const plugin = createPlugin({ matchRouterRules: match,
    credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }) })
  const cleanup = await plugin.setup({ options: { router: true }, rpc: rpcStub, session: {
    hook: async (name, fn) => { hooks[name] = fn },
  }, tool: { hook: async (name, fn) => { hooks[name] = fn } } })
  await assert.rejects(hooks.context(event()), /Router-Vorgaben nicht verfügbar/)
  await assert.rejects(hooks["execute.before"](write("s1", "a.py")), /Router-Vorgaben nicht verfügbar/)
  cleanup()
})

test("each plugin instance wires its own real cache, injected auth and storage", async () => {
  let loads = 0
  const stores = []
  const cleanups = []
  for (let index = 0; index < 2; index += 1) {
    const hooks = {}
    const values = new Map()
    stores.push(values)
    const plugin = createPlugin({ matchRouterRules: match, router: {
      credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }),
      load: async () => { loads += 1; return [rule(`instance-${index}`)] },
      monotonicNow: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
    } })
    cleanups.push(await plugin.setup({ options: { router: true }, rpc: rpcStub, storage: {
      get: async (key) => values.get(key),
      scan: async ({ prefix }) => ({ entries: [...values].filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value })) }),
      set: async (key, value) => values.set(key, value), remove: async (key) => values.delete(key),
    }, session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } },
    tool: { hook: async (name, fn) => { hooks[name] = fn } } }))
    const input = event(`s${index}`)
    await readyRequest(() => hooks.context(input))
    assert.match(text(input), new RegExp(`# instance-${index}`))
  }
  assert.equal(loads, 2)
  assert.equal(stores[0].size, 1)
  assert.equal(stores[1].size, 1)
  for (const cleanup of cleanups) cleanup()
})

test("cold cache fails closed with a sanitized notice and recovers after an hourly retry", async () => {
  let now = 1000
  let loads = 0
  let rejectFirst
  let started
  const firstStarted = new Promise((resolve) => { started = resolve })
  const firstLoad = new Promise((_resolve, reject) => { rejectFirst = reject })
  const values = new Map()
  const hooks = {}
  const plugin = createPlugin({ matchRouterRules: match, router: {
    credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }),
    load: async () => { loads += 1; started(); return loads === 1 ? firstLoad : [rule("recovered")] },
    monotonicNow: () => now, setTimeout: () => 1, clearTimeout: () => {},
  } })
  const cleanup = await plugin.setup({ options: { router: true }, rpc: rpcStub, storage: {
    get: async (key) => values.get(key),
    scan: async ({ prefix }) => ({ entries: [...values].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })) }),
    set: async (key, value) => values.set(key, value), remove: async (key) => values.delete(key),
  }, session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } },
  tool: { hook: async (name, fn) => { hooks[name] = fn } } })
  await firstStarted
  await assert.rejects(hooks.context(event()), /Router-Vorgaben nicht verfügbar/)
  rejectFirst(new Error("private network failure"))
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(hooks.context(event()), (error) => {
    assert.match(error.message, /Router-Vorgaben nicht verfügbar/)
    assert.doesNotMatch(error.message, /private/)
    return true
  })
  assert.equal(loads, 1)
  now += 3600000
  const input = event()
  await readyRequest(() => hooks.context(input))
  assert.match(text(input), /# recovered/)
  assert.equal(loads, 2)
  cleanup()
})

test("real cache restores a validated ruleset for offline hooks and emits a warning", async () => {
  const values = new Map()
  const warnings = []
  const storage = { get: async (key) => values.get(key), scan: async ({ prefix }) => ({ entries: [...values]
    .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  set: async (key, value) => values.set(key, value), remove: async (key) => values.delete(key) }
  const make = async (load) => {
    const hooks = {}
    const plugin = createPlugin({ warn: (message) => warnings.push(message), matchRouterRules: match, router: {
      credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }),
      load, monotonicNow: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
    } })
    const cleanup = await plugin.setup({ options: { router: true }, rpc: rpcStub, storage,
      session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } },
      tool: { hook: async (name, fn) => { hooks[name] = fn } } })
    return { hooks, cleanup }
  }
  const online = await make(async () => [rule("retained")])
  await readyRequest(() => online.hooks.context(event()))
  online.cleanup()
  const offline = await make(async () => { throw new Error("sensitive failure") })
  for (const kind of ["context", "compaction", "generate", "title"]) {
    const input = event()
    await readyRequest(() => offline.hooks[kind](input))
    assert.match(text(input), /# retained/)
    assert.match(text(input), /Router/)
  }
  assert.ok(warnings.length >= 4)
  assert.ok(warnings.every((warning) => !warning.includes("sensitive")))
  offline.cleanup()
})

test("reading a matching file attaches full rules, then context reinjects them for every model kind", async () => {
  const h = await harness({ rules, status: "ready" })
  await h.hooks.context(event())
  const input = { tool: "read", sessionID: "s1", status: "completed",
    input: { path: "a.py" }, result: { content: "needle" } }
  await h.hooks["execute.after"](input)
  for (const name of ["path", "optional-path", "content", "optional-content"]) {
    assert.match(input.result.content, new RegExp(`cubeone-vorgabe:${name} `))
  }
  for (const kind of ["context", "compaction", "generate", "title"]) {
    const request = event()
    await h.hooks[kind](request)
    assert.match(text(request), /cubeone-vorgabe:path /)
  }
  h.cleanup()
})

test("the legacy gate switch cannot disable router mandatory file rules", async () => {
  const h = await harness({ rules, status: "ready" })
  h.ctx.options.gate = false
  await h.hooks.context(event())
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  h.cleanup()
})

test("matcher failures are sanitized and changes during matching invalidate the operation", async () => {
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  const h = await harness({ rules, status: "ready" }, { matchRouterRules: async () => waiting })
  const pending = h.hooks["execute.before"](write("s1", "a.py"))
  await new Promise((resolve) => setImmediate(resolve))
  h.set({ rules: [], status: "ready" })
  await h.hooks.context(event())
  release([])
  await assert.rejects(pending, /Router/)
  h.cleanup()
  const failing = await harness({ rules, status: "ready" }, {
    matchRouterRules: async () => { throw new Error("secret rule content") },
  })
  // A throwing matcher is a technical failure: the step continues without hits and sanitized.
  await failing.hooks["execute.before"](write("s1", "a.py"))
  assert.ok(failing.warnings.includes("match"))
  failing.cleanup()
})

test("RPC helper returns metadata only, validates optional names and isolates scopes", async () => {
  const scopes = [new Set(), new Set()]
  const make = (index) => createRouterRulesRpc({ getSnapshot: async () => ({ rules: [
    rule("required"), rule("opt_one", { optional: true }), rule("opt-two", { optional: true }),
  ], disabled: scopes[index], scope: index }), setChoice: async (_scope, name, disabled) => {
    if (disabled) scopes[index].add(name)
    else scopes[index].delete(name)
  } })
  const first = make(0)
  const second = make(1)
  assert.deepEqual(await first.list({}), { rules: [
    { name: "required", title: "required", optional: false },
    { name: "opt_one", title: "opt_one", optional: true },
    { name: "opt-two", title: "opt-two", optional: true },
  ], disabled: [] })
  assert.deepEqual((await first.setDisabled({ name: "opt_one", disabled: true })).disabled, ["opt_one"])
  assert.deepEqual((await second.list({})).disabled, [])
  await assert.rejects(first.setDisabled({ name: "required", disabled: true }))
  await assert.rejects(first.setDisabled({ name: "_private", disabled: true }))
  await assert.rejects(first.setDisabled({ name: "opt_one\n", disabled: true }))
  await assert.rejects(first.setDisabled({ name: "opt_one", disabled: "yes" }))
  assert.deepEqual((await first.list({})).disabled, ["opt_one"])
  assert.deepEqual((await first.setDisabled({ name: "opt_one", disabled: false })).disabled, [])
})

test("RPC helper serializes switches without dropping concurrent choices", async () => {
  let choices = new Set()
  const rpc = createRouterRulesRpc({ getSnapshot: async () => ({ rules: [rule("a_b", { optional: true }),
    rule("c_d", { optional: true })], disabled: new Set(choices), scope: "scope" }),
  setChoice: async (_scope, name, disabled) => {
    await new Promise((resolve) => setImmediate(resolve))
    if (disabled) choices.add(name)
    else choices.delete(name)
  } })
  await Promise.all([rpc.setDisabled({ name: "a_b", disabled: true }), rpc.setDisabled({ name: "c_d", disabled: true })])
  assert.deepEqual([...choices].sort(), ["a_b", "c_d"])
})

test("configured router object starts loading on setup and uses the production matcher", async () => {
  const item = rule("file_rule", { paths: ["**/*.py"] })
  item.markdown = '---\ntitel: "file_rule"\npfade:\n  - "**/*.py"\noptional: false\n---\nReal worker body'
  const { markdown, ...metadata } = item
  const calls = []
  let resumeListing
  let listingStarted
  const started = new Promise((resolve) => { listingStarted = resolve })
  const listing = new Promise((resolve) => { resumeListing = resolve })
  const fetch = async (url) => {
    calls.push(url)
    if (url.endsWith("/v1/rules")) {
      listingStarted()
      await listing
      return new Response(JSON.stringify({ rules: [metadata] }), { headers: { "content-type": "application/json" } })
    }
    return new Response(markdown, { headers: { "content-type": "text/markdown", "x-cubeone-rule-optional": "false" } })
  }
  const hooks = {}
  const data = new Map()
  const plugin = createPlugin({ fetch, credentials: async () => ({ token: "test-token", subject: "synthetic_principal_123456789" }),
    setTimeout: () => 1, clearTimeout: () => {} })
  const cleanup = await plugin.setup({ options: { router: { baseURL: "https://router.cubeone.de" } }, rpc: rpcStub,
    location: { directory: process.cwd() }, storage: {
      get: async (key) => data.get(key),
      set: async (key, value) => data.set(key, value), remove: async (key) => data.delete(key) },
    session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
  })
  await started
  await assert.rejects(hooks.context(event()), /Router-Vorgaben nicht verfügbar/)
  resumeListing()
  for (let attempt = 0; attempt < 50 && calls.length < 2; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.deepEqual(calls, ["https://router.cubeone.de/v1/rules", "https://router.cubeone.de/v1/rules/file_rule.md"])
  await readyRequest(() => hooks.context(event()))
  await hooks["execute.before"](write("s1", "unmatched.txt"))
  await assert.rejects(hooks["execute.before"](write("s1", "a.py")), /Real worker body/)
  assert.deepEqual(calls, ["https://router.cubeone.de/v1/rules", "https://router.cubeone.de/v1/rules/file_rule.md"])
  cleanup()
})

test("missing auth and invalid router origins fail closed without exposing boundary errors", async () => {
  for (const baseURL of ["https://router.cubeone.de", "https://example.invalid"]) {
    const hooks = {}
    let network = 0
    const plugin = createPlugin({ matchRouterRules: match, credentials: async () => { throw new Error("sensitive credential error") },
      fetch: async () => { network += 1; throw new Error("network secret") },
      setTimeout: () => 1, clearTimeout: () => {} })
    const cleanup = await plugin.setup({ options: { router: { baseURL } }, rpc: rpcStub,
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } },
      tool: { hook: async (name, fn) => { hooks[name] = fn } } })
    await assert.rejects(hooks.context(event()), (error) => {
      assert.match(error.message, /MODEL_ROUTER_KEY/)
      assert.doesNotMatch(error.message, /sensitive|secret/)
      return true
    })
    assert.equal(network, 0)
    cleanup()
  }
})

test("registered RPC contract exactly matches the GUI contract", () => {
  const original = Module._load
  Module._load = function (request, ...rest) {
    if (request === "solid-js") return { createSignal: () => {} }
    if (request === "effect") return { Schema: { String: "String" } }
    if (request === "@opencode/plugin/gui") return { ComposerPill: "pill", Plugin: { define: (value) => value } }
    return original.call(this, request, ...rest)
  }
  try {
    const require = createRequire(import.meta.url)
    assert.deepEqual(RulesRpc, require("../gui-experimental.cjs").RulesRpc)
  } finally {
    Module._load = original
  }
})

test("registered RPC commits per-name choices, isolates subjects and survives plugin reload", async () => {
  const values = new Map()
  const all = [rule("required"), rule("one_id", { optional: true }), rule("two_id", { optional: true })]
  let subject = "synthetic_principal_123456789"
  const storage = { get: async (key) => values.get(key), set: async (key, value) => { values.set(key, value) },
    remove: async (key) => { values.delete(key) } }
  const make = async () => {
    let rpc
    const hooks = {}
    const plugin = createPlugin({ credentials: async () => ({ token: "secret-token", subject }),
      matchRouterRules: match, createRouterSource: async () => ({
        refresh: async () => {}, getSnapshot: () => ({ rules: all, status: "ready" }), dispose: () => {},
      }) })
    const cleanup = await plugin.setup({ options: { router: true, disabledFile: "unused-old-file" }, storage,
      rpc: { register: async (contract, handlers) => { rpc = { contract, ...handlers } } },
      session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } }, tool: { hook: async () => {} } })
    return { rpc, hooks, cleanup }
  }
  let instance = await make()
  assert.equal(instance.rpc.contract.id, "cubeone-vorgaben.rules")
  assert.deepEqual((await instance.rpc.list({})).disabled, [])
  await assert.rejects(instance.rpc.setDisabled({ name: "required", disabled: true }))
  await assert.rejects(instance.rpc.setDisabled({ name: "_bad", disabled: true }))
  await Promise.all([instance.rpc.setDisabled({ name: "one_id", disabled: true }),
    instance.rpc.setDisabled({ name: "two_id", disabled: true })])
  assert.deepEqual((await instance.rpc.list({})).disabled, ["one_id", "two_id"])
  assert.equal(values.size, 2)
  assert.ok([...values.keys()].every((key) => !key.includes(subject) && !key.includes("secret-token")))
  subject = "different_principal_123456789"
  assert.deepEqual((await instance.rpc.list({})).disabled, [])
  await instance.rpc.setDisabled({ name: "one_id", disabled: true })
  assert.deepEqual((await instance.rpc.list({})).disabled, ["one_id"])
  instance.cleanup()
  instance = await make()
  assert.deepEqual((await instance.rpc.list({})).disabled, ["one_id"])
  subject = "synthetic_principal_123456789"
  assert.deepEqual((await instance.rpc.list({})).disabled, ["one_id", "two_id"])
  instance.cleanup()
})

test("credential changes during a toggle reject the stale update without writing", async () => {
  const values = new Map()
  let subject = "synthetic_principal_123456789"
  let rpc
  const plugin = createPlugin({ credentials: async () => ({ token: "test-token", subject }),
  matchRouterRules: match, createRouterSource: async () => ({ refresh: async () => {},
    getSnapshot: () => ({ rules: [rule("optional_rule", { optional: true })], status: "ready" }), dispose: () => {} }) })
  const cleanup = await plugin.setup({ options: { router: true },
    storage: { get: async (key) => { subject = "different_principal_123456789"; return values.get(key) },
      set: async (key, value) => values.set(key, value), remove: async (key) => values.delete(key) },
    rpc: { register: async (_contract, handlers) => { rpc = handlers } },
    session: { get: async () => ({ location: { directory: process.cwd() } }), hook: async () => {} }, tool: { hook: async () => {} } })
  await assert.rejects(rpc.setDisabled({ name: "optional_rule", disabled: true }))
  assert.equal(values.size, 0)
  cleanup()
})

test("transient credential loss preserves the download interval for the same identity", async () => {
  let now = 1000
  let available = true
  let loads = 0
  const values = new Map()
  const hooks = {}
  const plugin = createPlugin({ matchRouterRules: match, router: {
    credentials: async () => {
      if (!available) throw new Error("private credential failure")
      return { token: "test-token", subject: "synthetic_principal_123456789" }
    },
    load: async () => { loads += 1; return [rule("retained")] },
    monotonicNow: () => now, setTimeout: () => 1, clearTimeout: () => {},
  } })
  const cleanup = await plugin.setup({ options: { router: true }, rpc: rpcStub, storage: {
    get: async (key) => values.get(key), set: async (key, value) => values.set(key, value),
    remove: async (key) => values.delete(key),
  }, session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } },
  tool: { hook: async (name, fn) => { hooks[name] = fn } } })
  try {
    await readyRequest(() => hooks.context(event()))
    assert.equal(loads, 1)
    available = false
    await assert.rejects(hooks.context(event()), (error) => {
      assert.match(error.message, /Router-Vorgaben nicht verfügbar/)
      assert.doesNotMatch(error.message, /private credential/)
      return true
    })
    available = true
    now += 1000
    await readyRequest(() => hooks.context(event()))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(loads, 1)
    now += 3599000
    await hooks.context(event())
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(loads, 2)
  } finally {
    cleanup()
  }
})

test("the real cache rechecks credentials and recreates its source on subject change or loss", async () => {
  const values = new Map()
  let subject = "synthetic_principal_123456789"
  let loads = 0
  const storage = { get: async (key) => values.get(key),
    set: async (key, value) => values.set(key, value), remove: async (key) => values.delete(key) }
  const hooks = {}
  let rpc
  const plugin = createPlugin({ matchRouterRules: match, router: {
    credentials: async () => { if (!subject) throw new Error("private auth error"); return { token: "test-token", subject } },
    load: async (captured) => { loads += 1; return [rule(captured.subject.startsWith("synthetic") ? "first" : "second")] },
    monotonicNow: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
  } })
  const cleanup = await plugin.setup({ options: { router: true }, storage,
    rpc: { register: async (_contract, handlers) => { rpc = handlers } },
    session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } }, tool: { hook: async () => {} } })
  await readyRequest(async () => assert.equal((await rpc.list({})).rules[0].name, "first"))
  subject = "different_principal_123456789"
  await readyRequest(async () => assert.equal((await rpc.list({})).rules[0].name, "second"))
  assert.equal(loads, 2)
  subject = ""
  await assert.rejects(rpc.list({}), (error) => { assert.doesNotMatch(error.message, /private/); return true })
  subject = "different_principal_123456789"
  await readyRequest(async () => assert.equal((await rpc.list({})).rules[0].name, "second"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(loads, 2)
  subject = "synthetic_principal_123456789"
  await readyRequest(async () => assert.equal((await rpc.list({})).rules[0].name, "first"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(loads, 2)
  cleanup()
})

test("router selections neither read nor modify an existing legacy personal file", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode", "router-choice-"))
  const file = path.join(dir, "legacy.json")
  const original = '{"disabled":["optional_rule"],"other":"keep"}'
  writeFileSync(file, original)
  try {
    const values = new Map()
    let rpc
    const hooks = {}
    const plugin = createPlugin({ credentials: async () => ({ token: "fake-token", subject: "synthetic_principal_123456789" }),
      matchRouterRules: match, createRouterSource: async () => ({ refresh: async () => {},
        getSnapshot: () => ({ rules: [rule("optional_rule", { optional: true })], status: "ready" }), dispose: () => {} }) })
    const cleanup = await plugin.setup({ options: { router: true, disabledFile: file },
      storage: { get: async (key) => values.get(key), set: async (key, value) => values.set(key, value),
        remove: async (key) => values.delete(key) },
      rpc: { register: async (_contract, handlers) => { rpc = handlers } },
      session: { get: async () => ({ location: { directory: process.cwd() } }),
      hook: async (name, fn) => { hooks[name] = fn } }, tool: { hook: async () => {} } })
    const input = event()
    await hooks.context(input)
    assert.match(text(input), /# optional_rule/)
    await rpc.setDisabled({ name: "optional_rule", disabled: true })
    assert.equal(readFileSync(file, "utf8"), original)
    cleanup()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("concurrent stale RPCs from two instances write independent choice keys", async () => {
  const values = new Map()
  let waiting = []
  const storage = {
    get: async (key) => values.get(key),
    set: async (key, value) => {
      await new Promise((resolve) => {
        waiting.push(resolve)
        if (waiting.length === 2) { const both = waiting; waiting = []; for (const done of both) done() }
      })
      values.set(key, value)
    },
    remove: async (key) => values.delete(key),
  }
  const make = async () => {
    let rpc
    const plugin = createPlugin({ credentials: async () => ({ token: "fake-token", subject: "synthetic_principal_123456789" }),
      matchRouterRules: match, createRouterSource: async () => ({ refresh: async () => {},
        getSnapshot: () => ({ rules: [rule("one_id", { optional: true }), rule("two_id", { optional: true })],
          status: "ready" }), dispose: () => {} }) })
    const cleanup = await plugin.setup({ options: { router: true }, storage,
      rpc: { register: async (_contract, handlers) => { rpc = handlers } },
      session: { get: async () => ({ location: { directory: process.cwd() } }), hook: async () => {} }, tool: { hook: async () => {} } })
    return { rpc, cleanup }
  }
  const first = await make()
  const second = await make()
  await Promise.all([first.rpc.list({}), second.rpc.list({})])
  await Promise.all([first.rpc.setDisabled({ name: "one_id", disabled: true }),
    second.rpc.setDisabled({ name: "two_id", disabled: true })])
  assert.deepEqual((await first.rpc.list({})).disabled, ["one_id", "two_id"])
  assert.equal(values.size, 2)
  first.cleanup()
  second.cleanup()
})

test("RPC empty rules and choice storage failures do not return partial success", async () => {
  const h = await harness({ rules: [], status: "ready" })
  assert.deepEqual(await h.rpc.list({}), { rules: [], disabled: [] })
  await assert.rejects(h.rpc.setDisabled({ name: "missing", disabled: true }))
  h.set({ rules: [rule("optional_rule", { optional: true })], status: "ready" })
  h.ctx.storage.set = async () => { throw new Error("secret storage failure") }
  await assert.rejects(h.rpc.setDisabled({ name: "optional_rule", disabled: true }), (error) => {
    assert.doesNotMatch(error.message, /secret/)
    return true
  })
  assert.deepEqual((await h.rpc.list({})).disabled, [])
  h.cleanup()
})

test("model curation also applies in router mode", async () => {
  let transformed = false
  const plugin = createPlugin({ matchRouterRules: undefined })
  const cleanup = await plugin.setup({ options: { router: true, models: { provider: ["allowed"] } }, rpc: rpcStub,
    model: { transform: async () => { transformed = true } },
    session: { get: async () => ({ location: { directory: process.cwd() } }), hook: async () => {} }, tool: { hook: async () => {} },
  })
  assert.equal(transformed, true)
  cleanup()
})

test("the RPC list delivers display globs only on request and keeps the legacy shape the default", async () => {
  const make = (paths, optional = false) => createRouterRulesRpc({ getSnapshot: async () => ({ rules: [
    rule("javascript", { paths, optional }),
  ], disabled: [], scope: "scope" }), setChoice: async () => {} })
  const rpc = make(["**/*.js"], true)
  // Legacy clients ask without the flag and parse exactly three fields per rule.
  assert.deepEqual((await rpc.list({})).rules, [
    { name: "javascript", title: "javascript", optional: true },
  ])
  assert.deepEqual(await rpc.list(), (await rpc.list({})))
  assert.deepEqual((await rpc.list({ globs: true })).rules, [
    { name: "javascript", title: "javascript", optional: true, globs: ["**/*.js"] },
  ])
  // The switch reply never carries globs, whatever the request asked for.
  const set = await rpc.setDisabled({ name: "javascript", disabled: true })
  assert.equal(set.rules[0].globs, undefined)
  const empty = make([])
  assert.deepEqual((await empty.list({ globs: true })).rules[0].globs, [])
  const bad = make(["x".repeat(201)])
  await assert.rejects(bad.list({ globs: true }), /Router-Vorgaben nicht verfügbar/)
  // An unrequested flag or wrong type keeps the legacy shape.
  assert.deepEqual((await rpc.list({ globs: "yes" })).rules[0].globs, undefined)
})

test("repeated edit retries pass after one injection and later turns keep the rule text", async () => {
  const h = await harness({ rules, status: "ready" })
  await assert.rejects(h.hooks["execute.before"](write("s1", "a.py")), /cubeone-vorgabe:path/)
  await h.hooks.context(event())
  await h.hooks["execute.before"](write("s1", "a.py"))
  await h.hooks["execute.before"](write("s1", "a.py"))
  // A hit conditional rule is provided again by every later model hook: earlier system text is not part of
  // the messages, so the model must never lose it to dropped tool errors or compaction.
  const second = event()
  await h.hooks.context(second)
  assert.match(text(second), /cubeone-vorgabe:path /)
  h.cleanup()
})

test("a JavaScript test file only pulls the JavaScript rule, not language or security rules", async () => {
  const languageRules = [
    rule("general", {}),
    rule("bash", { paths: ["**/*.sh"] }),
    rule("csharp", { paths: ["**/*.cs"] }),
    rule("docker", { paths: ["**/Dockerfile*", "**/*.Dockerfile", "**/docker-compose*.yml", "**/compose*.yaml"] }),
    rule("gitlab-ci", { paths: ["**/.gitlab-ci.yml"] }),
    rule("html-css", { paths: ["**/*.html", "**/*.css"] }),
    rule("java", { paths: ["**/*.java"] }),
    rule("javascript", { paths: ["**/*.js"] }),
    rule("mcp", { paths: ["**/*mcp*"] }),
    rule("oidc", { paths: ["**/*auth*", "**/*oidc*", "**/*oauth*"] }),
    rule("php", { paths: ["**/*.php"] }),
    rule("python", { paths: ["**/*.py"] }),
    rule("r", { paths: ["**/*.r", "**/*.R"] }),
    rule("sicherheit", { paths: ["**/*.sql", "**/*session*", "**/*migration*"], content: "passwor[dt]" }),
    rule("sql", { paths: ["**/*.sql"] }),
    rule("vba", { paths: ["**/*.frm", "**/*.cls", "**/*.bas"] }),
  ]
  const h = await harness({ rules: languageRules, status: "ready" })
  const input = event()
  await h.hooks.context(input)
  assert.match(text(input), /# general/)
  for (const name of ["bash", "csharp", "docker", "gitlab-ci", "html-css", "java", "javascript", "mcp", "oidc",
    "php", "python", "r", "sicherheit", "sql", "vba"]) {
    assert.doesNotMatch(text(input), new RegExp(`cubeone-vorgabe:${name} `))
  }
  await assert.rejects(h.hooks["execute.before"](write("s1", "test/gui-router.test.js", "plain test text")), (error) => {
    assert.match(error.message, /cubeone-vorgabe:javascript /)
    for (const name of ["bash", "csharp", "docker", "gitlab-ci", "html-css", "java", "mcp", "oidc", "php",
      "python", "r", "sicherheit", "sql", "vba"]) {
      assert.doesNotMatch(error.message, new RegExp(`cubeone-vorgabe:${name} `))
    }
    return true
  })
  h.cleanup()
})
