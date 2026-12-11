"use strict"

// The GUI bundle cannot import sibling files. Keep this contract in sync with the server RPC.
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { Schema } = require("effect")
const { createSignal } = require("solid-js")
const gui = require("@opencode/plugin/gui")
const { ComposerPill, Plugin } = gui

const nameSchema = { type: "string" }
const snapshotSchema = {
  type: "object",
  properties: {
    rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: nameSchema,
          title: { type: "string" },
          optional: { type: "boolean" },
          globs: { type: "array", items: { type: "string" } },
        },
        required: ["name", "title", "optional"],
        additionalProperties: false,
      },
    },
    disabled: { type: "array", items: nameSchema },
  },
  required: ["rules", "disabled"],
  additionalProperties: false,
}
const RulesRpc = {
  id: "cubeone-vorgaben.rules",
  methods: {
    list: {
      input: {
        type: "object",
        properties: { globs: { type: "boolean" } },
        required: [],
        additionalProperties: false,
      },
      output: snapshotSchema,
    },
    setDisabled: {
      input: {
        type: "object",
        properties: { name: nameSchema, disabled: { type: "boolean" } },
        required: ["name", "disabled"],
        additionalProperties: false,
      },
      output: {
        ...snapshotSchema,
        properties: { ...snapshotSchema.properties, profileFailures: { type: "integer", minimum: 0 } },
      },
    },
  },
  events: {},
}
const CursorRulesRpc = {
  id: "cubeone-vorgaben.cursor",
  methods: {
    list: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, globs: { type: "boolean" } },
        required: ["sessionID"], additionalProperties: false,
      },
      output: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" }, alwaysApply: { type: "boolean" },
            globs: { type: "array", items: { type: "string" } },
          },
          required: ["name", "alwaysApply"], additionalProperties: false,
        },
      },
    },
  },
  events: {},
}
const REFRESH_MS = 30_000
const GLOBS_LIMIT = 32
const GLOB_LIMIT = 200
const GLOB_DISPLAY_LIMIT = 160
const validName = (name) => typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)
  && !/[^a-z0-9_-]/.test(name)
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

// Globs are display text only: bounded and free of control characters, so nothing unsafe reaches the pill.
function safeGlobs(rule) {
  if (rule.globs === undefined) return []
  if (!Array.isArray(rule.globs) || rule.globs.length > GLOBS_LIMIT
    || rule.globs.some((glob) => typeof glob !== "string" || !glob || glob.length > GLOB_LIMIT
      || /[\x00-\x1f\x7f]/.test(glob))) return undefined
  return [...rule.globs]
}

// Only retain the metadata needed by the pill, never rule bodies or credentials.
function parseSnapshot(value) {
  if (!record(value) || Object.keys(value).some((key) => !["rules", "disabled", "profileFailures"].includes(key))
    || !Array.isArray(value.rules) || !Array.isArray(value.disabled) || value.rules.length > 256
    || (value.profileFailures !== undefined && (!Number.isSafeInteger(value.profileFailures) || value.profileFailures < 0))) return undefined
  const names = new Set()
  const rules = []
  for (const rule of value.rules) {
    if (!record(rule) || Object.keys(rule).some((key) => !["name", "title", "optional", "globs"].includes(key))
      || !["name", "title", "optional"].every((key) => key in rule)
      || !validName(rule.name) || names.has(rule.name)
      || typeof rule.title !== "string" || !rule.title.trim() || /[\x00-\x1f\x7f]/.test(rule.title)
      || typeof rule.optional !== "boolean") return undefined
    const globs = safeGlobs(rule)
    if (!globs) return undefined
    names.add(rule.name)
    const meta = { name: rule.name, title: rule.title, optional: rule.optional }
    // Globs stay absent when the server did not send them, so the legacy three-field shape is preserved.
    if (rule.globs !== undefined) meta.globs = globs
    rules.push(meta)
  }
  if (value.disabled.some((name) => !validName(name))) return undefined
  const disabled = new Set(value.disabled)
  rules.sort((left, right) => left.title.localeCompare(right.title))
  return { rules, disabled: new Set(rules.filter((rule) => rule.optional && disabled.has(rule.name)).map((rule) => rule.name)) }
}

// Defaults match managed/opencode.jsonc; the plugin's options there win.
const DEFAULTS = {
  rulesMandatory: "C:/ProgramData/opencode/rules",
  rulesOptional: "~/.config/opencode/rules/optional",
  dirs: ["C:/ProgramData/opencode/vorgaben", "~/.config/opencode/vorgaben"],
  disabledFile: "~/.config/opencode/vorgaben-deaktiviert.json",
}

const VORGABEN_SPEC = {
  id: "cubeone-vorgaben",
  methods: {
    list: { output: Schema.String },
    toggle: { input: Schema.String, output: Schema.String },
  },
}
const Vorgaben = gui.Ipc ? gui.Ipc.define(VORGABEN_SPEC) : { kind: "ipc", id: VORGABEN_SPEC.id, spec: VORGABEN_SPEC }

/** The four folders from the plugin's options: the first `dirs` entry is the managed one, the rest are the user's. */
function dirsFrom(options) {
  const text = (value, fallback) => (typeof value === "string" && value ? value : fallback)
  const vorgaben = Array.isArray(options?.dirs) && options.dirs.length ? options.dirs.map(String) : DEFAULTS.dirs
  return [
    { dir: text(options?.rulesMandatory, DEFAULTS.rulesMandatory), kind: "always", tier: "mandatory" },
    { dir: text(options?.rulesOptional, DEFAULTS.rulesOptional), kind: "always", tier: "optional" },
    { dir: vorgaben[0], kind: "vorgabe", tier: "mandatory" },
    ...vorgaben.slice(1).map((dir) => ({ dir, kind: "vorgabe", tier: "optional" })),
  ]
}

function disabledFileFrom(options) {
  return typeof options?.disabledFile === "string" && options.disabledFile ? options.disabledFile : DEFAULTS.disabledFile
}

function expand(dir) {
  return dir.startsWith("~/") || dir.startsWith("~\\") ? path.join(os.homedir(), dir.slice(2)) : dir
}

function plainTitle(value) {
  const text = value.trim()
  if (text.length >= 2 && (text.startsWith('"') || text.startsWith("'")) && text.at(-1) === text[0]) return text.slice(1, -1)
  return text
}

/** The name shown in the pill: `titel` from the front matter, else the first heading, else the file name. */
function titleOf(kind, id, text) {
  const normalized = text.replace(/\r\n/g, "\n")
  const front = /^---\n([\s\S]*?)\n---/.exec(normalized)
  const field = front && /^titel:\s*(.+)$/m.exec(front[1])
  if (field) return plainTitle(field[1])
  const heading = /^#\s+(.+)$/m.exec(normalized)
  return heading ? heading[1].trim() : id
}

/** Every rule file from the given folders, each tagged with where it came from. A managed id always wins a clash. */
function listRules(dirs) {
  const found = new Map()
  for (const { dir, kind, tier } of dirs) {
    const base = expand(dir)
    let names
    try {
      names = fs
        .readdirSync(base)
        .filter((name) => name.toLowerCase().endsWith(".md"))
        .sort()
    } catch {
      continue
    }
    for (const name of names) {
      const id = name.slice(0, -3).toLowerCase()
      if (found.has(id)) continue
      try {
        const text = fs.readFileSync(path.join(base, name), "utf8")
        found.set(id, { id, kind, tier, title: titleOf(kind, id, text) })
      } catch {
        continue
      }
    }
  }
  return [...found.values()]
}

function readDisabled(file) {
  try {
    const data = JSON.parse(fs.readFileSync(expand(file), "utf8"))
    return new Set((Array.isArray(data?.disabled) ? data.disabled : []).map((id) => String(id).toLowerCase()))
  } catch {
    return new Set()
  }
}

function writeDisabled(file, disabled) {
  const target = expand(file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify({ disabled: [...disabled].sort() }, null, 2))
}

// GUI options describe the sidecar only; a remote server's rule mode is not established by them.
function isLocalSession(session) {
  return !session || session.server?.id === "sidecar"
}

function isCurrentSession(ctx, session) {
  if (!ctx.sessions?.current) return true
  const current = ctx.sessions.current()
  return !!session && !!current && session.key === current.key && session.visit === current.visit
    && session.server?.id === current.server?.id && session.directory === current.directory
    && session.location?.workspaceID === current.location?.workspaceID
}

/** What the window shows: every rule, sorted by title, and the ids of the optional rules that are switched off. */
function snapshot(options) {
  const rules = listRules(dirsFrom(options)).sort((a, b) => a.title.localeCompare(b.title))
  const disabled = readDisabled(disabledFileFrom(options))
  return { rules, disabled: rules.filter((rule) => rule.tier === "optional" && disabled.has(rule.id)).map((rule) => rule.id) }
}

/** Switches one optional rule. A mandatory or unknown id changes nothing, whatever the window sends. */
function toggleRule(options, id) {
  const key = String(id ?? "").toLowerCase()
  const rule = listRules(dirsFrom(options)).find((item) => item.id === key)
  if (rule?.tier === "optional") {
    const file = disabledFileFrom(options)
    const disabled = readDisabled(file)
    if (disabled.has(key)) disabled.delete(key)
    else disabled.add(key)
    writeDisabled(file, disabled)
  }
  return snapshot(options)
}

function parseLegacySnapshot(text) {
  try {
    const data = JSON.parse(text)
    return { rules: Array.isArray(data?.rules) ? data.rules : [], disabled: new Set(Array.isArray(data?.disabled) ? data.disabled : []) }
  } catch {
    return undefined
  }
}

exports.titleOf = titleOf
exports.listRules = listRules
exports.readDisabled = readDisabled
exports.writeDisabled = writeDisabled
exports.dirsFrom = dirsFrom
exports.snapshot = snapshot
exports.toggleRule = toggleRule
exports.Vorgaben = Vorgaben

function setupLegacy(ctx) {
  const [state, setState] = createSignal(undefined)
  const accept = (text) => {
    const next = parseLegacySnapshot(text)
    setState(next ?? { error: true, rules: [], disabled: new Set() })
  }
  const fail = () => setState((current) => current ?? { error: true, rules: [], disabled: new Set() })
  const load = () => ctx.main(Vorgaben).list({ signal: ctx.signal }).then(accept, fail)
  let disposed = false
  const toggle = (id, session) => {
    if (disposed || !isLocalSession(session) || !isCurrentSession(ctx, session)) return
    ctx.main(Vorgaben).toggle(id, { signal: ctx.signal }).then(accept, fail)
  }

  void load()
  const timer = setInterval(() => void load(), REFRESH_MS)

  ctx.add(ComposerPill, {
    id: "vorgaben",
    order: -9,
    show: (input) => {
      if (!isCurrentSession(ctx, input?.session)) return undefined
      // Until the target mode can be established reliably, remote legacy sync is unavailable.
      if (!isLocalSession(input?.session)) return {
        label: ctx.t("pill"), icon: "shield", title: ctx.t("title"), tone: "warning",
        rows: [{ id: "remote-unknown", label: ctx.t("remote.unknown"), icon: "circle-xmark", tone: "warning" }],
      }
      const current = state()
      if (!current) return { label: ctx.t("pill"), icon: "shield", title: ctx.t("title"), rows: [{ id: "loading", label: ctx.t("loading"), icon: "shield" }] }
      const rules = current.rules
      const disabled = current.disabled
      const rows = rules.map((rule) => {
        const isOptional = rule.tier === "optional"
        const isOff = isOptional && disabled.has(rule.id)
        return {
          id: rule.id,
          label: rule.title,
          icon: !isOptional ? "lock" : isOff ? "circle-ban-sign" : "circle-check",
          detail: !isOptional ? ctx.t("tier.mandatory") : ctx.t(isOff ? "tier.optional.off" : "tier.optional.on"),
          run: isOptional ? () => void toggle(rule.id, input?.session) : undefined,
        }
      })
      if (current.error) rows.push({ id: "failed", label: ctx.t("failed"), icon: "circle-xmark", tone: "danger", run: () => void load() })
      else if (!rows.length) rows.push({ id: "none", label: ctx.t("none"), icon: "lock" })
      const offCount = rules.filter((rule) => rule.tier === "optional" && disabled.has(rule.id)).length
      return {
        label: offCount ? `${ctx.t("pill")} (${offCount})` : ctx.t("pill"),
        icon: "shield",
        tone: offCount ? "warning" : undefined,
        title: ctx.t("title"),
        rows,
      }
    },
  })

  return () => { disposed = true; clearInterval(timer) }
}

function setupCursorPill(ctx) {
  const [rules, setRules] = createSignal([])
  let active
  let disposed = false
  const clientOf = (session) => {
    const server = ctx.servers?.get?.(session.server?.id) ?? session.server
    if (server?.connected === false || server?.compatible === false) return undefined
    return server?.client
  }
  const valid = (target) => !disposed && active === target
    && isCurrentSession(ctx, target.session) && clientOf(target.session) === target.client
  const load = async (target) => {
    if (!valid(target) || target.loading) return
    target.loading = true
    try {
      const { session, client } = target
      const location = session.location?.workspaceID === undefined
        ? { directory: session.directory }
        : { directory: session.directory, workspaceID: session.location.workspaceID }
      const rpc = client.rpc(CursorRulesRpc)
      let next
      try {
        next = await rpc.list({ sessionID: session.id, globs: true }, { location, signal: ctx.signal })
      } catch (error) {
        if (ctx.signal?.aborted) throw error
        next = await rpc.list({ sessionID: session.id }, { location, signal: ctx.signal })
      }
      if (valid(target)) setRules(Array.isArray(next) ? next.filter((rule) =>
        typeof rule?.name === "string" && typeof rule.alwaysApply === "boolean"
        && (rule.globs === undefined || (Array.isArray(rule.globs)
          && rule.globs.length <= GLOBS_LIMIT && rule.globs.every((glob) =>
            typeof glob === "string" && glob.length > 0 && glob.length <= GLOB_LIMIT
            && !/[\x00-\x1f\x7f]/.test(glob))))) : [])
    } catch {
      if (valid(target)) setRules([])
    } finally {
      target.loading = false
    }
  }
  const timer = setInterval(() => { if (active) void load(active) }, REFRESH_MS)
  timer.unref?.()
  ctx.add(ComposerPill, {
    id: "cursor-rules",
    order: -8,
    show: ({ session }) => {
      if (!session?.id || session.pending || !session.directory || !isCurrentSession(ctx, session)) return undefined
      if (session.location && session.location.directory !== session.directory) return undefined
      const client = clientOf(session)
      if (!client?.rpc) return undefined
      if (!active || !valid(active) || active.session.id !== session.id || active.client !== client) {
        active = {
          client,
          session: {
            id: session.id, key: session.key, visit: session.visit, directory: session.directory,
            server: session.server, location: { workspaceID: session.location?.workspaceID },
          },
        }
        setRules([])
        void load(active)
      }
      const current = rules()
      if (!current.length) return undefined
      return {
        label: ctx.t("cursor.pill"), icon: "lock",
        rows: current.map((rule) => {
          let detail = ctx.t("cursor.scoped.unknown")
          if (rule.alwaysApply) detail = ctx.t("cursor.scoped")
          else if (rule.globs?.length) {
            const globs = rule.globs.join(", ")
            detail = globs.length > GLOB_DISPLAY_LIMIT
              ? `${globs.slice(0, GLOB_DISPLAY_LIMIT)}…` : globs
          }
          return { id: rule.name, label: rule.name, icon: "lock", detail }
        }),
      }
    },
  })
  return () => { disposed = true; active = undefined; clearInterval(timer) }
}

// Match the server's configuration switch; an RPC error must never select legacy storage.
const usesRouter = (options) => options?.router !== undefined && options.router !== false

exports.RulesRpc = RulesRpc
// Export internal helpers for tests
exports.parseSnapshot = parseSnapshot

exports.default = Plugin.define({
  i18n: {
    en: {
      pill: "Policies",
      "cursor.pill": "Cursor rules",
      "cursor.scoped": "Project rule",
      "cursor.scoped.unknown": "Scoped rule (globs unavailable)",
      title: "Policies",
      "tier.mandatory": "mandatory",
      "tier.optional.on": "optional · active",
      "tier.optional.off": "optional · off",
      "action.disable": "Turn off",
      "action.enable": "Turn on",
      "sync.partial": "Saved on the server, but some personal profiles could not be synchronized",
      "remote.unknown": "Remote policy mode is unknown; local policy switches cannot be used",
      none: "No policies configured",
      loading: "Loading policies…",
      failed: "Policies unavailable",
      "sync.failed": "The switch was not saved on the server",
    },
    de: {
      pill: "Richtlinien",
      "cursor.pill": "Cursor-Regeln",
      "cursor.scoped": "Projektregel",
      "cursor.scoped.unknown": "Bedingte Regel (Globs nicht verfügbar)",
      title: "Richtlinien",
      "tier.mandatory": "Pflicht",
      "tier.optional.on": "optional · aktiv",
      "tier.optional.off": "optional · aus",
      "action.disable": "Ausschalten",
      "action.enable": "Einschalten",
      "sync.partial": "Auf dem Server gespeichert, aber einige Personenprofile konnten nicht synchronisiert werden",
      "remote.unknown": "Der Richtlinienmodus des Remote-Servers ist unbekannt; lokale Schalter sind nicht verfügbar",
      none: "Keine Richtlinien eingerichtet",
      loading: "Richtlinien werden geladen …",
      failed: "Richtlinien nicht lesbar",
      "sync.failed": "Der Schalter wurde auf dem Server nicht gespeichert",
    },
  },
  main(ctx) {
    if (usesRouter(ctx.options)) return
    ctx.provide(Vorgaben, {
      list: () => JSON.stringify(snapshot(ctx.options)),
      toggle: (id) => JSON.stringify(toggleRule(ctx.options, id)),
    })
  },
  setup(ctx) {
    const cleanupCursor = setupCursorPill(ctx)
    if (!usesRouter(ctx.options)) {
      const cleanupLegacy = setupLegacy(ctx)
      return () => { cleanupCursor(); cleanupLegacy() }
    }
    const [state, setState] = createSignal(undefined)
    let active
    let disposed = false
    const currentSession = () => ctx.sessions?.current?.()
    const targetOf = (session) => {
      if (!session || session.pending || !session.directory || !session.server?.id) return undefined
      if (session.location && session.location.directory !== session.directory) return undefined
      const server = ctx.servers?.get?.(session.server.id) ?? session.server
      if (server.connected === false || server.compatible === false || !server.client?.rpc) return undefined
      return {
        key: session.key, visit: session.visit, id: session.server.id, client: server.client,
        directory: session.directory, workspaceID: session.location?.workspaceID,
      }
    }
    const same = (left, right) => !!left && !!right && left.key === right.key && left.visit === right.visit
      && left.id === right.id && left.client === right.client && left.directory === right.directory
      && left.workspaceID === right.workspaceID
    const valid = (target) => !disposed && active === target
      && (!ctx.sessions?.current || same(targetOf(currentSession()), target))
    const locationOf = (target) => target.workspaceID === undefined
      ? { directory: target.directory } : { directory: target.directory, workspaceID: target.workspaceID }
    const failed = () => ({ error: true, rules: [], disabled: new Set() })
    // Older servers reject unknown request fields with additionalProperties: false; one plain retry covers them.
    const listWithGlobs = async (rpc, options) => {
      try {
        return await rpc.list({ globs: true }, options)
      } catch (error) {
        if (options?.signal?.aborted) throw error
        return await rpc.list({}, options)
      }
    }
    // A switch reply keeps the legacy three-field shape; carry the shown globs over until the next refresh.
    const withPreservedGlobs = (next, previous) => {
      if (!previous || previous.error) return next
      const before = new Map(previous.rules.filter((rule) => rule.globs !== undefined).map((rule) => [rule.name, rule.globs]))
      if (!before.size) return next
      return {
        ...next,
        rules: next.rules.map((rule) => (rule.globs === undefined && before.has(rule.name)
          ? { ...rule, globs: before.get(rule.name) } : rule)),
      }
    }
    const request = (target, operation, isToggle = false) => {
      const previous = target.tail ?? Promise.resolve()
      target.tail = previous.catch(() => {}).then(async () => {
        if (!valid(target)) return
        try {
          const rpc = target.client.rpc(RulesRpc)
          const result = await operation(rpc, { location: locationOf(target), signal: ctx.signal })
          if (!valid(target)) return
          const next = parseSnapshot(result)
          if (!next) throw new Error("Invalid snapshot")
          setState(isToggle ? withPreservedGlobs(next, state()) : next)
          if (isToggle && result.profileFailures > 0) {
            try {
              ctx.toast?.show?.({ variant: "warning", title: ctx.t("pill"), description: ctx.t("sync.partial") })
            } catch {
              // A notification failure must not undo a committed server selection.
            }
          }
        } catch {
          if (!valid(target)) return
          setState(failed())
          if (isToggle) ctx.toast?.show?.({ variant: "error", title: ctx.t("pill"), description: ctx.t("sync.failed") })
        }
      })
    }
    // Globs are display-only metadata: requested explicitly so older servers keep answering the plain shape.
    const load = (target) => request(target, listWithGlobs)
    const toggle = (target, name) => {
      if (!valid(target) || !validName(name)) return
      request(target, (rpc, options) => {
        const current = state()
        const rule = current?.rules.find((item) => item.name === name)
        if (current?.error || !rule?.optional) throw new Error("Invalid rule")
        return rpc.setDisabled({ name, disabled: !current.disabled.has(name) }, options)
      }, true)
    }
    const timer = setInterval(() => { if (active && valid(active)) load(active) }, REFRESH_MS)
    timer.unref?.()

    ctx.add(ComposerPill, {
      id: "vorgaben",
      order: -9,
      show: (input) => {
        if (!isCurrentSession(ctx, input?.session)) return undefined
        const target = targetOf(input?.session)
        if (!same(target, active) && (target || active)) {
          active = target
          setState(target ? undefined : failed())
          if (target) load(target)
        }
        const selected = active
        const current = target ? state() : failed()
        const base = { label: ctx.t("pill"), icon: "shield", title: ctx.t("title") }
        if (!current) return { ...base, rows: [{ id: "loading", label: ctx.t("loading"), icon: "shield" }] }
        if (current.error) return { ...base, rows: [{ id: "failed", label: ctx.t("failed"), icon: "circle-xmark", tone: "danger", run: selected ? () => load(selected) : undefined }] }
        const rows = current.rules.map((rule) => {
          const isOff = rule.optional && current.disabled.has(rule.name)
          const tier = !rule.optional ? ctx.t("tier.mandatory") : ctx.t(isOff ? "tier.optional.off" : "tier.optional.on")
          const globs = rule.globs?.length ? rule.globs.join(", ") : ""
          const shown = globs.length > GLOB_DISPLAY_LIMIT ? `${globs.slice(0, GLOB_DISPLAY_LIMIT)}…` : globs
          return {
            id: rule.name,
            label: rule.title,
            icon: !rule.optional ? "lock" : isOff ? "circle-ban-sign" : "circle-check",
            detail: shown ? `${tier} · ${shown}` : tier,
            run: rule.optional ? () => toggle(selected, rule.name) : undefined,
          }
        })
        if (!rows.length) rows.push({ id: "none", label: ctx.t("none"), icon: "lock" })
        const offCount = current.disabled.size
        return { ...base, label: offCount ? `${base.label} (${offCount})` : base.label, tone: offCount ? "warning" : undefined, rows }
      },
    })
    return () => { cleanupCursor(); disposed = true; active = undefined; clearInterval(timer) }
  },
})
