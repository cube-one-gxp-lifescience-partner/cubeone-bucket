import { createHash, createHmac } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import disabledSync from "./disabled-sync.cjs"
import os from "node:os"
import path from "node:path"
import { createBoundedMatcher } from "./bounded-match.js"
import { resolveRouterKey } from "./key.js"
import { resolvePrincipal } from "./principal.js"
import { loadRouterRules } from "./router-rules.js"
import { createRouterRulesCache } from "./router-rules-cache.js"
import { createWarn } from "./warn.js"
import { setupCursorCommands } from "./cursor-commands.js"
import {
  FILE_TOOLS,
  WRITING_TOOLS,
  applicable,
  fullBlock,
  parseAlwaysRule,
  parseRule,
  referenceBlock,
  resultText,
  touched,
  visibleRules,
  withAppended,
} from "./vorgaben.js"

const RELOAD_MS = 10_000

function expand(dir) {
  return dir.startsWith("~/") || dir.startsWith("~\\") ? path.join(os.homedir(), dir.slice(2)) : dir
}

/** Earlier folders win: a user file cannot replace a managed rule with the same name. */
export function loadRules(dirs) {
  const rules = new Map()
  for (const dir of dirs.map(expand)) {
    let names
    try {
      names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".md")).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const id = name.slice(0, -3).toLowerCase()
      if (rules.has(id)) continue
      try {
        const rule = parseRule(id, readFileSync(path.join(dir, name), "utf8"))
        if (rule) rules.set(id, rule)
      } catch {
        continue
      }
    }
  }
  return [...rules.values()]
}

/** Rules that hold in every session, regardless of file. Just one folder: there is no managed/optional override here. */
export function loadAlways(dir) {
  if (!dir) return []
  const base = expand(dir)
  let names
  try {
    names = readdirSync(base).filter((name) => name.toLowerCase().endsWith(".md")).sort()
  } catch {
    return []
  }
  const rules = []
  for (const name of names) {
    try {
      const rule = parseAlwaysRule(name.slice(0, -3).toLowerCase(), readFileSync(path.join(base, name), "utf8"))
      if (rule) rules.push(rule)
    } catch {
      continue
    }
  }
  return rules
}

/** Ids disabled from the Richtlinien GUI. Missing, unreadable or malformed files just mean nothing is disabled. */
export function readDisabled(file) {
  if (!file) return new Set()
  try {
    const data = JSON.parse(readFileSync(expand(file), "utf8"))
    return new Set((Array.isArray(data?.disabled) ? data.disabled : []).map((id) => String(id).toLowerCase()))
  } catch {
    return new Set()
  }
}

/** `{ providerID: [modelID, ...] }` from the options. Anything that is not a list of strings is dropped. */
export function curatedModels(option) {
  if (!option || typeof option !== "object" || Array.isArray(option)) return {}
  return Object.fromEntries(
    Object.entries(option)
      .filter(([, ids]) => Array.isArray(ids))
      .map(([providerID, ids]) => [providerID, ids.filter((id) => typeof id === "string")]),
  )
}

/**
 * A user or project config can add models to a managed provider, and policies cannot address single models. Those
 * models are disabled here. Removing them from the draft is not enough: the provider config adds them back.
 */
export function disableUncurated(draft, curated) {
  for (const [providerID, ids] of Object.entries(curated)) {
    const allowed = new Set(ids)
    for (const model of draft.list(providerID) ?? []) {
      if (!allowed.has(model.id)) draft.update(providerID, model.id, (entry) => (entry.enabled = false))
    }
  }
}

function stamp(dirs) {
  return dirs
    .map(expand)
    .map((dir) => {
      try {
        return readdirSync(dir)
          .map((name) => `${name}:${statSync(path.join(dir, name)).mtimeMs}`)
          .join(",")
      } catch {
        return ""
      }
    })
    .join("|")
}

// Keep in sync with the read-only contract in gui-experimental.cjs.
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

function inside(directory, file) {
  const relative = path.relative(directory, file)
  return relative && !path.isAbsolute(relative) && relative !== ".."
    && !relative.startsWith(`..${path.sep}`) ? relative.split(path.sep).join("/") : undefined
}

function realPathForWrite(file) {
  try {
    return realpathSync(file)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    try {
      lstatSync(file)
    } catch (missing) {
      const parent = path.dirname(file)
      if (missing.code === "ENOENT" && parent !== file) {
        return path.join(realPathForWrite(parent), path.basename(file))
      }
      throw missing
    }
    // A dangling symlink is not a new file in the project.
    throw error
  }
}

function cursorFiles(directory) {
  const base = path.join(directory, ".cursor", "rules")
  const files = []
  const walk = (folder) => {
    try {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name)
        if (entry.isDirectory()) walk(file)
        else if (entry.isFile() && /\.mdc$/i.test(entry.name)) {
          const info = statSync(file)
          files.push([file, info.mtimeMs, info.ctimeMs, info.size])
        }
      }
    } catch {
      // A missing or unreadable directory contributes no rules.
    }
  }
  try {
    if (inside(realpathSync(directory), realpathSync(base))) walk(base)
  } catch {
    // The project need not have a Cursor rules directory.
  }
  return files.sort(([left], [right]) => left.localeCompare(right))
}

function stripYamlComment(value) {
  let quoted = false
  let quote
  let escaped = false
  let out = ""
  for (const char of value) {
    if (escaped) {
      out += char
      escaped = false
      continue
    }
    if (quoted) {
      out += char
      if (char === "\\") escaped = true
      else if (char === quote) quoted = false
      continue
    }
    if (char === "#") break
    if (char === '"' || char === "'") {
      quoted = true
      quote = char
    }
    out += char
  }
  return out.trim()
}

function cursorFrontmatter(source) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source)
  if (!match) return undefined
  const attrs = {}
  let listKey
  for (const line of match[1].split("\n")) {
    const item = /^\s+-\s+(.+)$/.exec(line)
    if (item && listKey) {
      attrs[listKey].push(stripYamlComment(item[1]))
      continue
    }
    listKey = undefined
    const field = /^([\w-]+):\s*(.*)$/.exec(line)
    if (!field) continue
    const [, key, value] = field
    const stripped = stripYamlComment(value)
    if (!stripped) {
      attrs[key] = []
      listKey = key
      continue
    }
    attrs[key] = stripped
  }
  return { attrs, body: source.slice(match[0].length).trim() }
}

function cursorRule(base, file) {
  const name = inside(base, file)
  const source = readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  const parsed = cursorFrontmatter(source)
  if (!parsed?.body) return undefined
  const alwaysApply = parsed.attrs.alwaysApply === "true"
  const list = parsed.attrs.globs
  const scalar = typeof list === "string" ? list.replace(/^(['"])(.*)\1$/, "$2") : ""
  const patterns = (Array.isArray(list) ? list : scalar.split(/,(?![^{}]*\})/))
    .map((pattern) => pattern.trim().replace(/^(['"])(.*)\1$/, "$2").replace(/^\.\//, ""))
    .filter(Boolean)
  const version = createHash("sha256").update(JSON.stringify([file, source])).digest("hex")
  return { id: version, name, alwaysApply, patterns, version, body: parsed.body }
}

function createCursorRules(ctx, deps = {}) {
  let matcher
  let ownMatcher
  if (Object.hasOwn(deps, "matchCursorRules")) matcher = deps.matchCursorRules
  else {
    matcher = (deps.createCursorMatcher ?? (() => createBoundedMatcher()))()
    ownMatcher = matcher
  }
  const projects = new Map()
  const directories = new Map()
  const sessions = new Map()
  const stateOf = (sessionID) => {
    let state = sessions.get(sessionID)
    if (!state) {
      state = { visible: new Set() }
      sessions.set(sessionID, state)
    }
    return state
  }
  const visible = (messages) => {
    const found = new Set()
    const text = typeof messages === "string" ? messages : JSON.stringify(messages ?? [])
    for (const match of text.matchAll(/cubeone-cursor:([a-f0-9]+)/gi)) found.add(match[1].toLowerCase())
    return found
  }
  const warn = deps.warn ?? createWarn()
  const directoryOf = async (sessionID) => {
    if (!sessionID) return undefined
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const info = await ctx.session.get?.({ sessionID })
        const directory = info?.location?.directory ?? info?.directory
        if (typeof directory === "string" && path.isAbsolute(directory)) {
          const resolved = path.resolve(directory)
          directories.set(sessionID, resolved)
          return resolved
        }
      } catch {
        // Never fall back to another project's plugin location; retry instead.
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    // A session's own last-known directory is safe to reuse; other sessions and the
    // plugin location are never substitutes for a failed lookup.
    const previous = directories.get(sessionID)
    if (previous !== undefined) {
      warn("directory")
      return previous
    }
    // Without a resolved session project, path rules cannot be scoped; proceed
    // without cursor hits instead of guessing a directory.
    warn("directory")
    return undefined
  }
  const rulesOf = (directory) => {
    if (!directory) return []
    const files = cursorFiles(directory)
    const stamp = JSON.stringify(files)
    const previous = projects.get(directory)
    if (previous?.stamp === stamp) return previous.rules
    const base = path.join(directory, ".cursor", "rules")
    const rules = files.flatMap(([file]) => {
      try {
        const rule = cursorRule(base, file)
        return rule ? [rule] : []
      } catch {
        return []
      }
    })
    projects.set(directory, { stamp, rules })
    return rules
  }
  const matching = async (input, files) => {
    if (!files.length) return []
    const directory = await directoryOf(input.sessionID)
    // Without a resolved session directory the globs cannot be scoped; the step is not blocked
    // and no rule is invented: it continues without cursor hits and retries on the next access.
    if (directory === undefined) return []
    const rules = rulesOf(directory).filter((rule) => !rule.alwaysApply && rule.patterns.length)
    if (!rules.length || typeof matcher !== "function") return []
    let root
    try {
      root = realpathSync(directory)
    } catch {
      return []
    }
    const relative = files.flatMap((file) => {
      try {
        const resolved = path.resolve(directory, file)
        const name = inside(directory, resolved)
        return name && inside(root, realPathForWrite(resolved)) ? [name] : []
      } catch {
        return []
      }
    })
    if (!relative.length) return []
    let hits
    try {
      hits = await matcher(rules, relative, "", directory)
    } catch {
      hits = null
    }
    // A technical matching failure must neither block the step nor invent matches: the step
    // continues without cursor hits, and rules already injected stay in the context.
    if (!Array.isArray(hits)) {
      warn("match")
      return []
    }
    const matched = new Set(hits.map((hit) => hit?.rule?.version).filter(Boolean))
    return rules.filter((rule) => matched.has(rule.version))
  }
  const block = (rule) => `--- cubeone-cursor:${rule.id} | Cursor rule ${rule.name} ---\n${rule.body}\n--- End Cursor rule ${rule.name} ---`
  return {
    directoryOf,
    listInDirectory: (directory) => rulesOf(directory)
      .map(({ name, alwaysApply }) => ({ name, alwaysApply })),
    list: async ({ sessionID, globs }) => rulesOf(await directoryOf(sessionID))
      .map(({ name, alwaysApply, patterns }) => globs
        ? { name, alwaysApply, globs: patterns } : { name, alwaysApply }),
    matching,
    contextText: async (input) => {
      stateOf(input.sessionID).visible = visible(input.messages)
      const directory = await directoryOf(input.sessionID)
      // Without a resolved session directory the alwaysApply rules of the session project are
      // unknown; the model call is not blocked: the text is omitted, warned about and retried.
      if (directory === undefined) return ""
      return rulesOf(directory).filter((rule) => rule.alwaysApply).map(block).join("\n\n")
    },
    before: (input, hits) => {
      const missing = hits.filter((rule) => !stateOf(input.sessionID).visible.has(rule.id))
      if (!missing.length) return
      throw new Error(`Read the matching Cursor rules and retry.\n\n${missing.map(block).join("\n\n")}`)
    },
    after: (input, hits) => {
      if (!hits.length) return
      input.result = withAppended(input.result, hits.map(block).join("\n\n"))
    },
    dispose: () => {
      if (ownMatcher) ignore(() => ownMatcher.dispose?.())
    },
  }
}

/** The local rule folders and the disabled file: used whenever `router` is missing or false. */
async function setupLegacy(ctx, cursor, deps = {}) {
  const warn = deps.warn ?? createWarn()
  const dirs = Array.isArray(ctx.options?.dirs) ? ctx.options.dirs.filter((dir) => typeof dir === "string") : []
  const gate = ctx.options?.gate !== false
  const rulesOptional = typeof ctx.options?.rulesOptional === "string" ? ctx.options.rulesOptional : undefined
  const disabledFile = typeof ctx.options?.disabledFile === "string" ? ctx.options.disabledFile : undefined
  if (ctx.rpc?.register) {
    await ctx.rpc.register(disabledSync.DisabledSync, {
      replace: async (ids) => disabledSync.replaceDisabled(ids, disabledFile),
    })
  }

  let rules = loadRules(dirs)
  // A vorgabe can only be disabled if it is not also managed: the first folder in dirs always wins.
  let mandatoryIds = new Set(loadRules(dirs.slice(0, 1)).map((rule) => rule.id))
  let loadedStamp = stamp(dirs)
  let checkedAt = Date.now()
  const currentRules = () => {
    if (Date.now() - checkedAt > RELOAD_MS) {
      checkedAt = Date.now()
      const next = stamp(dirs)
      if (next !== loadedStamp) {
        loadedStamp = next
        rules = loadRules(dirs)
        mandatoryIds = new Set(loadRules(dirs.slice(0, 1)).map((rule) => rule.id))
      }
    }
    const disabled = readDisabled(disabledFile)
    return disabled.size ? rules.filter((rule) => mandatoryIds.has(rule.id) || !disabled.has(rule.id)) : rules
  }

  let always = loadAlways(rulesOptional)
  let alwaysStamp = rulesOptional ? stamp([rulesOptional]) : ""
  let alwaysCheckedAt = Date.now()
  const currentAlways = () => {
    if (!rulesOptional) return []
    if (Date.now() - alwaysCheckedAt > RELOAD_MS) {
      alwaysCheckedAt = Date.now()
      const next = stamp([rulesOptional])
      if (next !== alwaysStamp) {
        alwaysStamp = next
        always = loadAlways(rulesOptional)
      }
    }
    const disabled = readDisabled(disabledFile)
    return disabled.size ? always.filter((rule) => !disabled.has(rule.id)) : always
  }

  const sessions = new Map()
  const stateOf = (sessionID) => {
    let state = sessions.get(sessionID)
    if (!state) {
      // matched keeps every rule that applied this session. A compacted history or a dropped tool
      // error would otherwise forget it, and the next step would edit without the text.
      state = { visible: new Set(), shown: new Set(), matched: new Map(), directory: undefined }
      sessions.set(sessionID, state)
    }
    return state
  }
  const note = (state, hits) => {
    for (const hit of hits) {
      const previous = state.matched.get(hit.rule.id)
      if (!previous) {
        state.matched.set(hit.rule.id, { rule: hit.rule, files: [...hit.files] })
        continue
      }
      for (const file of hit.files) if (!previous.files.includes(file)) previous.files.push(file)
    }
  }
  // File access is never blocked on an unresolved directory; the plugin location is never a
  // substitute because a child session can run in another project. A transient lookup failure is
  // retried within the hook and again on the next hook; while unresolved, path rules are skipped
  // with a warning and content rules still apply.
  const directoryOf = async (sessionID, state) => {
    for (let attempt = 0; typeof state.directory !== "string" && attempt < 3; attempt += 1) {
      let info
      try {
        info = await ctx.session.get?.({ sessionID })
      } catch {
        info = undefined
      }
      const directory = info?.location?.directory ?? info?.directory
      if (typeof directory === "string" && path.isAbsolute(directory)) state.directory = path.resolve(directory)
      else if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (typeof state.directory !== "string") warn("directory")
    return state.directory
  }
  const known = (state, id) => state.visible.has(id) || state.shown.has(id)

  await ctx.session.hook("context", async (input) => {
    const state = stateOf(input.sessionID)
    state.visible = visibleRules(input.messages)
    state.shown.clear()
    // A rule that already matched stays due until its full text is in the conversation again.
    // Putting it here, before any tool runs, is what the model reads even when the earlier
    // tool error was dropped or the history was compacted.
    const due = []
    for (const hit of state.matched.values()) {
      if (state.visible.has(hit.rule.id)) continue
      due.push(hit)
      state.shown.add(hit.rule.id)
    }
    // Every session, fresh from disk each time: an off switch in the GUI takes effect on the very next message.
    const active = currentAlways()
    const parts = []
    if (active.length) parts.push(active.map((rule) => rule.body).join("\n\n"))
    if (due.length) parts.push(due.map((hit) => fullBlock(hit.rule, hit.files)).join("\n\n"))
    if (parts.length) input.system = [...(input.system ?? []), { type: "text", text: parts.join("\n\n") }]
    const cursorText = await cursor.contextText(input)
    if (cursorText) input.system = [...(input.system ?? []), { type: "text", text: cursorText }]
  })

  // A first change to a file whose rule the model has not seen yet does not run. The error carries the rule, so
  // the retry is made with it in view.
  await ctx.tool.hook("execute.before", async (input) => {
    if (!WRITING_TOOLS.has(input.tool)) return
    const { files, written } = touched(input.tool, input.input)
    const active = gate ? currentRules() : []
    if (!active.length) return cursor.before(input, await cursor.matching(input, files))
    const state = stateOf(input.sessionID)
    const directory = await directoryOf(input.sessionID, state)
    // Without the session's own directory, path rules cannot be scoped; the step is not blocked:
    // content rules still apply, path rules are skipped with a warning and retried later.
    const hits = applicable(active, directory === undefined ? [] : files, written, directory)
    note(state, hits)
    const missing = hits.filter((hit) => !known(state, hit.rule.id))
    if (!missing.length) return cursor.before(input, await cursor.matching(input, files))
    for (const hit of missing) state.shown.add(hit.rule.id)
    throw new Error(
      [
        "Dieser Schritt wurde nicht ausgeführt, weil für die Datei eine Vorgabe gilt, die noch nicht im Kontext stand.",
        "Lies die Vorgabe und wiederhole den Schritt so, dass er ihr entspricht.",
        "",
        ...missing.map((hit) => fullBlock(hit.rule, hit.files)),
      ].join("\n"),
    )
  })

  await ctx.tool.hook("execute.after", async (input) => {
    if (input.status !== "completed" || !FILE_TOOLS.has(input.tool)) return
    const { files, written } = touched(input.tool, input.input)
    const text = input.tool === "read" ? resultText(input.result) : written
    cursor.after(input, await cursor.matching(input, files))
    const active = currentRules()
    if (!active.length) return
    const state = stateOf(input.sessionID)
    const directory = await directoryOf(input.sessionID, state)
    try {
      const hits = applicable(active, directory === undefined ? [] : files, text, directory)
      note(state, hits)
      if (!hits.length) return
      const blocks = hits.map((hit) => {
        if (known(state, hit.rule.id)) return referenceBlock(hit.rule, hit.files)
        state.shown.add(hit.rule.id)
        return fullBlock(hit.rule, hit.files)
      })
      input.result = withAppended(input.result, blocks.join("\n\n"))
    } catch {
      return
    }
  })
}

const ROUTER = "https://router.cubeone.de"
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SUBJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{21,79}$/
const CHOICE_PREFIX = "router-choices/v1/"
const FIRST_ATTEMPT_MS = 15000
const MATCH_TEXT_LIMIT = 200_000
const MODEL_HOOKS = ["context", "compaction", "generate", "title"]
const UNAVAILABLE = "Router-Vorgaben nicht verfügbar. Router-Konfiguration, MODEL_ROUTER_KEY und CUBEONE_PRINCIPAL prüfen."
const INVALID_CHOICE = "Diese Vorgabe lässt sich nicht umschalten."
const STALE_NOTICE = "Hinweis: Die Router-Vorgaben stammen aus einem zwischengespeicherten Stand und können veraltet sein."
const STALE_WARNING = "cubeone-vorgaben: Router-Vorgaben stammen aus einem zwischengespeicherten Stand."
const SESSION_FILES = ["diese Sitzung"]
const EARLIER_FILES = ["einen früheren Treffer"]
const unavailable = () => new Error(UNAVAILABLE)
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const ignore = (run) => {
  try {
    void Promise.resolve(run()).catch(() => {})
  } catch {
    // Cleanup and background refreshes must not turn into hook failures.
  }
}

// Keep in sync with gui-experimental.cjs: the GUI bundle cannot import this file.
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
export const RulesRpc = {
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

const GLOBS_LIMIT = 32
const GLOB_LIMIT = 200

/** Display-only path patterns of a rule, bounded and free of control characters; invalid input fails closed. */
function ruleGlobs(rule) {
  const globs = rule.globs ?? rule.paths ?? []
  if (!Array.isArray(globs) || globs.length > GLOBS_LIMIT
    || globs.some((glob) => typeof glob !== "string" || !glob || glob.length > GLOB_LIMIT
      || /[\x00-\x1f\x7f]/.test(glob))) {
    throw unavailable()
  }
  return [...globs]
}

/**
 * RPC handlers for the Richtlinien GUI. They return names, titles and the optional flag only, never rule text.
 * Display globs are added only when `list` is called with `{ globs: true }`; the legacy three-field shape stays
 * the default so older GUI parsers keep working. Only an optional rule of the current snapshot can be switched;
 * switches run one after the other.
 *
 * @param {Object} deps - Either `getSnapshot` and `setChoice`, or `getRules`, `readDisabled` and `writeDisabled`.
 * @param {Function} [deps.getSnapshot] - Resolves `{ rules, disabled, scope }` for the current identity.
 * @param {Function} [deps.setChoice] - Stores one choice: `(scope, name, disabled)`.
 * @param {Function} [deps.getRules] - Resolves `[{ name, title, optional }]`.
 * @param {Function} [deps.readDisabled] - Resolves the complete set of disabled names.
 * @param {Function} [deps.writeDisabled] - Stores the complete set of disabled names.
 * @returns {Object} Async `list` and `setDisabled` handlers.
 * @author Marvin Fenßel
 * @created 05.12.2026
 * @changelog 05.12.2026 - Initial implementation.
 */
export function createRouterRulesRpc(deps) {
  const getSnapshot =
    typeof deps.getSnapshot === "function"
      ? deps.getSnapshot
      : async () => ({ rules: await deps.getRules(), disabled: await deps.readDisabled(), scope: undefined })
  const setChoice =
    typeof deps.setChoice === "function"
      ? deps.setChoice
      : async (_scope, name, disabled) => {
          const current = new Set(await deps.readDisabled())
          if (disabled) current.add(name)
          else current.delete(name)
          await deps.writeDisabled(current)
        }
  const read = async (withGlobs = false) => {
    try {
      const snapshot = await getSnapshot()
      if (!record(snapshot) || !Array.isArray(snapshot.rules)) throw unavailable()
      const rules = snapshot.rules.map((rule) => {
        if (!record(rule) || typeof rule.name !== "string" || !NAME.test(rule.name) || typeof rule.title !== "string") {
          throw unavailable()
        }
        return withGlobs
          ? { name: rule.name, title: rule.title, optional: rule.optional === true, globs: ruleGlobs(rule) }
          : { name: rule.name, title: rule.title, optional: rule.optional === true }
      })
      return { rules, disabled: new Set(snapshot.disabled ?? []), scope: snapshot.scope }
    } catch {
      throw unavailable()
    }
  }
  const view = ({ rules, disabled }) => ({
    rules,
    disabled: rules.filter((rule) => rule.optional && disabled.has(rule.name)).map((rule) => rule.name),
  })
  let tail = Promise.resolve()
  return {
    list: async (input) => view(await read(record(input) && input.globs === true)),
    setDisabled: async (input) => {
      if (!record(input) || typeof input.name !== "string" || !NAME.test(input.name) || typeof input.disabled !== "boolean") {
        throw new Error(INVALID_CHOICE)
      }
      const { name, disabled } = input
      const run = tail.then(async () => {
        const current = await read()
        if (!current.rules.find((rule) => rule.name === name)?.optional) throw new Error(INVALID_CHOICE)
        try {
          await setChoice(current.scope, name, disabled)
        } catch {
          throw unavailable()
        }
        return view(await read())
      })
      tail = run.catch(() => {})
      return run
    },
  }
}

function ruleBody(markdown) {
  const text = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  const front = /^---\n[\s\S]*?\n---\n/.exec(text)
  return (front ? text.slice(front[0].length) : text).trim()
}

/** A rule from the router snapshot in the shape vorgaben.js and the matcher expect, plus a version of its text. */
function routerRule(item) {
  if (
    !record(item) || typeof item.name !== "string" || !NAME.test(item.name) || typeof item.title !== "string"
    || typeof item.markdown !== "string" || typeof item.optional !== "boolean" || !Array.isArray(item.paths)
    || item.paths.some((pattern) => typeof pattern !== "string")
    || (item.content !== null && typeof item.content !== "string")
  ) {
    throw unavailable()
  }
  return {
    id: item.name,
    name: item.name,
    title: item.title,
    optional: item.optional,
    patterns: [...item.paths],
    content: item.content,
    conditional: item.paths.length > 0 || item.content !== null,
    body: ruleBody(item.markdown),
    version: createHash("sha256")
      .update(JSON.stringify([item.title, item.paths, item.content, item.optional, item.markdown]))
      .digest("hex"),
  }
}

/**
 * Router mode. Rules come from the router through an identity-bound cache; local folders are not read.
 * A conditional rule a session has hit is put into the system prompt by every model hook. A write passes only
 * after the `context` hook has put the current version of every such rule into the prompt. Without a usable
 * snapshot, identity or matcher every hook fails closed with the same sanitized message.
 */
async function setupRouter(ctx, deps, cursor) {
  const warn = deps.warn ?? createWarn()
  const router = record(deps.router) ? deps.router : {}
  // The same key lookup as the router plugin: variable, registry, key file.
  const lookupKey = deps.resolveKey ?? resolveRouterKey
  const lookupPrincipal = deps.resolvePrincipal ?? resolvePrincipal
  const credentials =
    router.credentials ?? deps.credentials ?? (async () => ({ token: lookupKey(), subject: await lookupPrincipal() }))
  const option = ctx.options.router
  const configured = option === true || (record(option) && option.baseURL === ROUTER)
  let matcher
  let ownMatcher
  if (Object.hasOwn(deps, "matchRouterRules")) matcher = deps.matchRouterRules
  else if (configured) {
    matcher = (deps.createMatcher ?? (() => createBoundedMatcher()))()
    ownMatcher = matcher
  }
  const enabled = configured && typeof matcher === "function"
  const storage = ctx.storage
  // Shared by the sources this setup creates, so a recreated source keeps the hourly download interval.
  const attemptState = new Map()
  const createSource =
    deps.createRouterSource ??
    (async () =>
      createRouterRulesCache({
        credentials,
        storage,
        attemptState,
        load:
          router.load ??
          ((captured) =>
            loadRouterRules({
              fetch: deps.fetch ?? globalThis.fetch,
              token: () => captured.token,
              subject: () => captured.subject,
            })),
        monotonicNow: router.monotonicNow,
        setTimeout: router.setTimeout ?? deps.setTimeout ?? globalThis.setTimeout,
        clearTimeout: router.clearTimeout ?? deps.clearTimeout ?? globalThis.clearTimeout,
      }))

  let stopped = false
  let boundScope
  let entry
  const sessions = new Map()
  const directories = new Map()

  const disposeEntry = (item) => {
    if (!item || item.disposed) return
    item.disposed = true
    if (item.source) ignore(() => item.source.dispose?.())
  }
  const startEntry = (scope) => {
    disposeEntry(entry)
    const item = { scope, source: undefined, failed: false, disposed: false }
    item.ready = (async () => {
      try {
        const source = await createSource({ credentials, storage, attemptState })
        if (!source || typeof source.getSnapshot !== "function") throw unavailable()
        if (item.disposed || stopped) {
          ignore(() => source.dispose?.())
          return undefined
        }
        item.source = source
        return source
      } catch {
        item.failed = true
        return undefined
      }
    })()
    entry = item
  }
  // Every use checks the identity. A failure keeps the session hits but drops the source; another identity
  // discards the hits of every session, even if the earlier identity returns.
  const identify = async () => {
    let supplied
    try {
      supplied = await credentials()
    } catch {
      supplied = undefined
    }
    if (stopped) throw unavailable()
    if (
      !record(supplied) || typeof supplied.token !== "string" || !supplied.token || /[^\x21-\x7e]/.test(supplied.token)
      || typeof supplied.subject !== "string" || !SUBJECT.test(supplied.subject)
    ) {
      warn("credentials")
      disposeEntry(entry)
      entry = undefined
      throw unavailable()
    }
    const scope = createHmac("sha256", supplied.token)
      .update("cubeone-vorgaben-choices/v1\0")
      .update(supplied.subject)
      .digest("hex")
    if (scope !== boundScope) {
      boundScope = scope
      sessions.clear()
      startEntry(scope)
    } else if (!entry || entry.failed) startEntry(scope)
    return { scope, item: entry }
  }
  const choiceKey = (scope, name) => `${CHOICE_PREFIX}${scope}/${name}`
  const readChoices = async (scope, rules) => {
    if (typeof storage?.get !== "function") throw unavailable()
    try {
      const optional = rules.filter((rule) => rule.optional)
      const values = await Promise.all(optional.map((rule) => storage.get(choiceKey(scope, rule.id))))
      return new Set(optional.filter((_rule, index) => values[index] === true).map((rule) => rule.id))
    } catch {
      throw unavailable()
    }
  }
  const timers = {
    set: router.setTimeout ?? deps.setTimeout ?? globalThis.setTimeout,
    clear: router.clearTimeout ?? deps.clearTimeout ?? globalThis.clearTimeout,
  }
  // Resolves when the promise settles or after `ms`, whichever comes first.
  const waitFor = (promise, ms) => new Promise((resolve) => {
    const timeout = timers.set(resolve, ms)
    const done = () => { timers.clear(timeout); resolve() }
    Promise.resolve(promise).then(done, done)
  })
  const invalidated = (source) => typeof source.isInvalidated === "function" && source.isInvalidated() === true
  // `waitFirst` is for the Richtlinien window only; the hooks stay fail-closed while the first download runs.
  const load = async (waitFirst = false) => {
    if (!enabled) throw unavailable()
    const { scope, item } = await identify()
    const source = await item.ready
    if (!source) throw unavailable()
    ignore(() => source.refresh?.())
    let snapshot
    try {
      snapshot = await source.getSnapshot()
      // The first read must not fail only because the first download is still running.
      if (waitFirst && record(snapshot) && snapshot.rules === null && !invalidated(source)
        && typeof source.firstAttempt === "function") {
        await waitFor(source.firstAttempt(), FIRST_ATTEMPT_MS)
        snapshot = await source.getSnapshot()
      }
    } catch {
      throw unavailable()
    }
    if (record(snapshot) && snapshot.rules === null) {
      if (invalidated(source)) {
        // The cache never recovers; the next identify() builds a new source with the shared attempt state.
        item.failed = true
        warn("invalidated")
      } else warn("download")
    }
    if (!record(snapshot) || !Array.isArray(snapshot.rules)) throw unavailable()
    const rules = snapshot.rules.map(routerRule)
    const disabled = await readChoices(scope, rules)
    const active = rules.filter((rule) => !disabled.has(rule.id))
    return {
      scope,
      rules,
      disabled,
      active,
      byId: new Map(rules.map((rule) => [rule.id, rule])),
      activeIds: new Set(active.map((rule) => rule.id)),
      stale: snapshot.status !== "ready",
      stamp: JSON.stringify([rules.map((rule) => [rule.id, rule.version]), [...disabled].sort()]),
    }
  }
  // The final check of an operation: same identity and the same rules as when it started.
  const settle = async (current) => {
    const after = await load()
    if (after.scope !== current.scope || after.stamp !== current.stamp) throw unavailable()
  }
  const stateOf = (sessionID) => {
    let state = sessions.get(sessionID)
    if (!state) {
      state = { hits: new Map(), injected: new Map() }
      sessions.set(sessionID, state)
    }
    return state
  }
  const remember = (state, rule) => {
    state.hits.set(rule.id, { version: rule.version, seen: state.hits.get(rule.id)?.seen ?? false })
  }
  // Only a directory resolved for this very session is cached; the plugin location is never a
  // substitute because a child session can run in another project. A transient lookup failure is
  // retried within the hook and again on the next hook; it never falls back to a guessed directory.
  const directoryOf = async (sessionID) => {
    if (directories.has(sessionID)) return directories.get(sessionID)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let info
      try {
        info = await ctx.session.get?.({ sessionID })
      } catch {
        info = undefined
      }
      const directory = info?.location?.directory ?? info?.directory
      if (typeof directory === "string" && path.isAbsolute(directory)) {
        const resolved = path.resolve(directory)
        directories.set(sessionID, resolved)
        return resolved
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return undefined
  }
  const matchRules = async (current, files, text, directory) => {
    const candidates = current.active.filter((rule) => rule.conditional)
    if (!candidates.length) return []
    let result
    try {
      result = await matcher(candidates, files, text.slice(0, MATCH_TEXT_LIMIT), directory)
    } catch {
      result = null
    }
    if (!Array.isArray(result)) {
      // A technical matching failure must neither block the step nor invent matches: the step
      // continues without conditional hits, and rules already injected stay in the context.
      warn("match")
      return []
    }
    const byId = new Map(candidates.map((rule) => [rule.id, rule]))
    return result.flatMap((hit) => {
      const rule = byId.get(hit?.rule?.id)
      if (!rule) return []
      const valid = Array.isArray(hit.files) && hit.files.length && hit.files.every((file) => typeof file === "string")
      return [{ rule, files: valid ? hit.files : ["(Inhalt)"] }]
    })
  }

  // Hits of rules that were never in a context and have changed or disappeared since are dropped. Hits that
  // were in a context stay by name: the model has seen an earlier version, so it gets the current one.
  const planContext = (state, current) => {
    const included = []
    const dropped = []
    for (const [id, hit] of state?.hits ?? []) {
      const rule = current.byId.get(id)
      if (!hit.seen && rule?.version !== hit.version) dropped.push(id)
      else if (rule?.conditional && current.activeIds.has(id)) included.push(rule)
    }
    return { included, dropped }
  }
  const systemText = (current, included) => {
    const parts = []
    if (current.stale) parts.push(STALE_NOTICE)
    const always = current.active.filter((rule) => !rule.conditional)
    if (always.length) parts.push(always.map((rule) => rule.body).join("\n\n"))
    for (const rule of included) parts.push(fullBlock(rule, SESSION_FILES))
    return parts.join("\n\n")
  }
  // Only the agent's `context` hook counts as seen. Compaction, generate and title get the same text.
  const modelHook = (kind) => async (input) => {
    const sessionID = input?.sessionID
    try {
      const current = await load()
      if (current.stale) warn(STALE_WARNING)
      const planned = sessions.get(sessionID)
      const { included, dropped } = planContext(planned, current)
      const cursorText = kind === "context" ? await cursor.contextText(input) : ""
      const { scope } = await identify()
      if (scope !== current.scope || sessions.get(sessionID) !== planned) throw unavailable()
      const text = [systemText(current, included), cursorText].filter(Boolean).join("\n\n")
      input.system = [...(input.system ?? []), ...(text ? [{ type: "text", text }] : [])]
      if (kind !== "context") return
      const state = stateOf(sessionID)
      for (const id of dropped) state.hits.delete(id)
      for (const rule of included) state.hits.set(rule.id, { version: rule.version, seen: true })
      state.injected = new Map(included.map((rule) => [rule.id, rule.version]))
    } catch (error) {
      if (kind === "context") sessions.get(sessionID)?.injected.clear()
      throw error
    }
  }

  for (const kind of MODEL_HOOKS) await ctx.session.hook(kind, modelHook(kind))

  // `gate: false` from legacy mode does not apply here.
  await ctx.tool.hook("execute.before", async (input) => {
    if (!WRITING_TOOLS.has(input.tool)) return
    const current = await load()
    const { files, written } = touched(input.tool, input.input)
    const directory = await directoryOf(input.sessionID)
    // Without a resolved session directory the path globs cannot be scoped; the step is not
    // blocked: content rules still apply, path rules are skipped with a warning and retried later.
    const hits = await matchRules(current, directory === undefined ? [] : files, written, directory)
    const cursorHits = await cursor.matching(input, files)
    await settle(current)
    const state = stateOf(input.sessionID)
    const missing = new Map()
    for (const hit of hits) {
      if (state.injected.get(hit.rule.id) !== hit.rule.version) missing.set(hit.rule.id, hit)
    }
    for (const id of state.hits.keys()) {
      const rule = current.byId.get(id)
      if (rule?.conditional && current.activeIds.has(id) && !missing.has(id) && state.injected.get(id) !== rule.version) {
        missing.set(id, { rule, files: EARLIER_FILES })
      }
    }
    for (const hit of hits) remember(state, hit.rule)
    for (const hit of missing.values()) remember(state, hit.rule)
    if (!missing.size) return cursor.before(input, cursorHits)
    throw new Error(
      [
        "Dieser Schritt wurde nicht ausgeführt, weil für die Datei eine Vorgabe gilt, die noch nicht im Kontext stand.",
        "Lies die Vorgabe und wiederhole den Schritt so, dass er ihr entspricht.",
        "",
        ...[...missing.values()].map((hit) => fullBlock(hit.rule, hit.files)),
      ].join("\n"),
    )
  })

  await ctx.tool.hook("execute.after", async (input) => {
    if (input.status !== "completed" || !FILE_TOOLS.has(input.tool)) return
    const current = await load()
    const { files, written } = touched(input.tool, input.input)
    const text = input.tool === "read" ? resultText(input.result) : written
    const directory = await directoryOf(input.sessionID)
    // Without a resolved session directory the path globs cannot be scoped; the read is not
    // blocked: content rules still apply, path rules are skipped with a warning and retried later.
    const hits = await matchRules(current, directory === undefined ? [] : files, text, directory)
    const cursorHits = await cursor.matching(input, files)
    await settle(current)
    if (!hits.length) return cursor.after(input, cursorHits)
    const state = stateOf(input.sessionID)
    const blocks = hits.map((hit) =>
      state.injected.get(hit.rule.id) === hit.rule.version
        ? referenceBlock(hit.rule, hit.files)
        : fullBlock(hit.rule, hit.files),
    )
    for (const hit of hits) remember(state, hit.rule)
    input.result = withAppended(input.result, blocks.join("\n\n"))
    cursor.after(input, cursorHits)
  })

  const handlers = createRouterRulesRpc({
    getSnapshot: async () => {
      const current = await load(true)
      return { rules: current.rules, disabled: current.disabled, scope: current.scope }
    },
    setChoice: async (scope, name, disabled) => {
      const checked = await identify()
      if (checked.scope !== scope || typeof storage?.set !== "function") throw unavailable()
      await storage.set(choiceKey(scope, name), disabled)
    },
  })
  let registration
  try {
    registration = await ctx.rpc?.register?.(RulesRpc, { list: handlers.list, setDisabled: handlers.setDisabled })
  } catch {
    // Without RPC the GUI shows an error; the hooks stay active.
  }

  if (enabled) ignore(identify)
  return () => {
    stopped = true
    disposeEntry(entry)
    entry = undefined
    sessions.clear()
    if (ownMatcher) ignore(() => ownMatcher.dispose?.())
    ignore(() => registration?.dispose?.())
  }
}

/**
 * Create the plugin with replaceable boundaries for tests. Router mode is used when the `router` option is set
 * and not false; otherwise the local folders of the legacy mode apply.
 *
 * @param {Object} [deps={}] - Optional dependencies: `credentials`, `fetch`, `setTimeout`, `clearTimeout`, `warn`,
 *   `matchRouterRules` or `createMatcher`, `createRouterSource`, and `router` with cache options.
 * @returns {Object} OpenCode server plugin definition.
 * @author Marvin Fenßel
 * @created 05.12.2026
 * @changelog 05.12.2026 - Add router mode next to the legacy local rules.
 */
export function createPlugin(deps = {}) {
  return {
    id: "cubeone-vorgaben",
    async setup(ctx) {
      const curated = curatedModels(ctx.options?.models)
      if (Object.keys(curated).length) await ctx.model.transform((draft) => disableUncurated(draft, curated))
      const router = ctx.options?.router
      const cursor = createCursorRules(ctx, deps)
      await setupCursorCommands(ctx, cursor)
      let registration
      try {
        registration = await ctx.rpc?.register?.(CursorRulesRpc, { list: cursor.list })
      } catch {
        // Cursor hooks remain active when the read-only pill is unavailable.
      }
      const cleanup = router !== undefined && router !== false
        ? await setupRouter(ctx, deps, cursor) : await setupLegacy(ctx, cursor, deps)
      return () => {
        cleanup?.()
        cursor.dispose?.()
        ignore(() => registration?.dispose?.())
      }
    },
  }
}

export default createPlugin()
