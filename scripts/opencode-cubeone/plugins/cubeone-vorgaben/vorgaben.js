import path from "node:path"

const SCAN_LIMIT = 200_000

export const FULL = "cubeone-vorgabe:"
export const REFERENCE = "cubeone-verweis:"

function unquote(value) {
  const text = value.trim()
  if (text.startsWith('"') && text.endsWith('"')) return JSON.parse(text)
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1)
  return text
}

/** Parses a rule that holds in every session, unconditionally: title from the first `# Überschrift`, else the file name. */
export function parseAlwaysRule(id, source) {
  const text = source
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim()
  if (!text) return undefined
  const heading = /^#\s+(.+)$/m.exec(text)
  return { id, title: heading ? heading[1].trim() : id, body: text }
}

/** Parses a rule file: a small front matter with `titel`, `pfade` (list) and `inhalt` (regex), then the rule text. */
export function parseRule(id, source) {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!match) return undefined
  const rule = { id, title: id, patterns: [], content: undefined, body: text.slice(match[0].length).trim() }
  let list
  for (const line of match[1].split("\n")) {
    const item = /^\s+-\s+(.+)$/.exec(line)
    if (item && list) {
      list.push(unquote(item[1]))
      continue
    }
    list = undefined
    const field = /^(\w+):\s*(.*)$/.exec(line)
    if (!field) continue
    const [, key, value] = field
    if (key === "titel" && value) rule.title = unquote(value)
    if (key === "pfade") {
      list = rule.patterns
      if (value.trim()) rule.patterns.push(unquote(value))
    }
    if (key === "inhalt" && value) rule.content = new RegExp(unquote(value), "i")
  }
  rule.matchers = rule.patterns.map(globToRegExp)
  return rule.body && (rule.matchers.length || rule.content) ? rule : undefined
}

const GLOB_EXPANSION_LIMIT = 64

/** Expands `{a,b}` choices (nested allowed) into plain globs; unbounded expansions are refused. */
export function expandGlob(glob) {
  const open = glob.indexOf("{")
  if (open === -1) return [glob]
  let depth = 0
  let close = -1
  for (let index = open; index < glob.length; index++) {
    if (glob[index] === "{") depth++
    else if (glob[index] === "}") {
      depth--
      if (!depth) {
        close = index
        break
      }
    }
  }
  if (close === -1) throw new Error("unmatched brace in glob")
  const inner = glob.slice(open + 1, close)
  const parts = []
  let start = 0
  let level = 0
  for (let index = 0; index < inner.length; index++) {
    if (inner[index] === "{") level++
    else if (inner[index] === "}") level--
    else if (inner[index] === "," && !level) {
      parts.push(inner.slice(start, index))
      start = index + 1
    }
  }
  parts.push(inner.slice(start))
  const prefix = glob.slice(0, open)
  const suffix = glob.slice(close + 1)
  const out = []
  for (const part of parts) {
    for (const expanded of expandGlob(`${prefix}${part}${suffix}`)) {
      if (out.length >= GLOB_EXPANSION_LIMIT) throw new Error("glob expansion limit exceeded")
      out.push(expanded)
    }
  }
  return out
}

/** Tokenizes one plain glob (no braces): literal runs, `*` (one folder segment), `**` and `**` with a trailing slash. */
function tokenizeGlob(glob) {
  const tokens = []
  let literal = ""
  const flush = () => {
    if (literal) {
      tokens.push({ text: literal.toLowerCase() })
      literal = ""
    }
  }
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]
    if (char === "*" && glob[index + 1] === "*") {
      flush()
      if (glob[index + 2] === "/") {
        tokens.push({ globstarSlash: true })
        index += 2
      } else {
        tokens.push({ cross: true })
        index += 1
      }
    } else if (char === "*") {
      flush()
      tokens.push({ star: true })
    } else if (char === "?") {
      flush()
      tokens.push({ any: true })
    } else literal += char
  }
  flush()
  return tokens
}

/** Compiles a glob into one token list per `{a,b}` expansion; unbounded expansions are refused. */
export function compileGlob(glob) {
  return expandGlob(glob).map(tokenizeGlob)
}

/**
 * Dynamic-programming glob match: every token transition is a linear scan, so there is no
 * backtracking blowup and no ReDoS-style pathological case on the main thread.
 * `**` crosses folders, `*` and `?` stay inside one, `{a,b}` is a choice. Case-insensitive.
 */
export function matchGlobTokens(tokens, candidate) {
  const text = candidate.toLowerCase()
  const length = text.length
  // End of the slash-free segment starting at each position: lets a segment star scan in O(n).
  const segmentEnd = new Array(length + 1)
  segmentEnd[length] = length
  for (let position = length - 1; position >= 0; position--) {
    segmentEnd[position] = text[position] === "/" ? position : segmentEnd[position + 1]
  }
  let row = new Array(length + 1).fill(false)
  row[0] = true
  for (const token of tokens) {
    const next = new Array(length + 1).fill(false)
    if (token.text !== undefined) {
      const size = token.text.length
      for (let start = 0; start + size <= length; start++) {
        if (row[start] && text.startsWith(token.text, start)) next[start + size] = true
      }
    } else if (token.any) {
      for (let start = 0; start < length; start++) if (row[start] && text[start] !== "/") next[start + 1] = true
    } else if (token.star) {
      // A star reaches from the best (largest) matched position so far up to its segment end.
      let best = -1
      for (let position = 0; position <= length; position++) {
        if (row[position]) best = position
        if (best !== -1 && position <= segmentEnd[best]) next[position] = true
      }
    } else if (token.cross) {
      let seen = false
      for (let position = 0; position <= length; position++) {
        if (row[position]) seen = true
        if (seen) next[position] = true
      }
    } else if (token.globstarSlash) {
      // `**/` matches nothing or any prefix that ends with a slash.
      let seen = false
      for (let position = 0; position <= length; position++) {
        if (row[position]) next[position] = true
        if (position > 0 && text[position - 1] === "/" && seen) next[position] = true
        if (row[position]) seen = true
      }
    }
    row = next
  }
  return row[length]
}

/** `**` crosses folders, `*` and `?` stay inside one, `{a,b}` is a choice. Case-insensitive. */
export function globToRegExp(glob) {
  let out = ""
  let depth = 0
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]
    if (char === "*" && glob[index + 1] === "*") {
      const slash = glob[index + 2] === "/"
      out += slash ? "(?:.*/)?" : ".*"
      index += slash ? 2 : 1
    } else if (char === "*") out += "[^/]*"
    else if (char === "?") out += "[^/]"
    else if (char === "{") {
      out += "(?:"
      depth++
    } else if (char === "}" && depth) {
      out += ")"
      depth--
    } else if (char === "," && depth) out += "|"
    else out += char.replace(/[.+^$()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${out}$`, "i")
}

/** Path relative to the project, with forward slashes. A file outside the project is matched by its name only. */
export function projectPath(file, directory) {
  const normalized = path.resolve(directory || ".", file)
  if (directory) {
    const relative = path.relative(path.resolve(directory), normalized)
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/")
  }
  return path.basename(normalized)
}

/** A pattern applies to the file or to one of its folders, so `**\/*auth*` covers `src/auth/callback.ts`. */
export function matchesPath(rule, relative) {
  const patterns = Array.isArray(rule.patterns) ? rule.patterns : []
  let testers
  try {
    testers = patterns.flatMap((glob) => compileGlob(String(glob)))
  } catch {
    // A glob that cannot be evaluated safely matches nothing; no match is invented.
    return false
  }
  const parts = relative.split("/").filter(Boolean)
  for (let end = parts.length; end > 0; end--) {
    const candidate = parts.slice(0, end).join("/")
    if (testers.some((tokens) => matchGlobTokens(tokens, candidate))) return true
  }
  return false
}

export function matchesContent(rule, text) {
  return Boolean(rule.content && text && rule.content.test(text.slice(0, SCAN_LIMIT)))
}

const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm

/** Files a tool call touches, and the text it writes. */
export function touched(tool, input) {
  const files = []
  let written = ""
  if (!input || typeof input !== "object") return { files, written }
  const filePath = input.path ?? input.filePath ?? input.file_path
  if (typeof filePath === "string" && filePath) files.push(filePath)
  if (typeof input.content === "string" && tool !== "read") written += input.content
  for (const key of ["newString", "new_string"]) if (typeof input[key] === "string") written += `\n${input[key]}`
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) if (typeof edit?.newString === "string") written += `\n${edit.newString}`
  }
  if (typeof input.patchText === "string") {
    for (const match of input.patchText.matchAll(PATCH_FILE)) files.push((match[1] ?? match[2]).trim())
    written += `\n${input.patchText
      .split("\n")
      .filter((line) => line.startsWith("+"))
      .join("\n")}`
  }
  return { files, written }
}

export const WRITING_TOOLS = new Set(["edit", "write", "apply_patch", "multiedit", "patch"])
export const FILE_TOOLS = new Set(["read", ...WRITING_TOOLS])

/** Rules that apply to these files, each with the files it applies to. */
export function applicable(rules, files, text, directory) {
  const found = new Map()
  const relatives = files.map((file) => projectPath(file, directory))
  for (const rule of rules) {
    const hits = relatives.filter((relative) => matchesPath(rule, relative))
    if (!hits.length && matchesContent(rule, text)) hits.push(...(relatives.length ? relatives : ["(Inhalt)"]))
    if (hits.length) found.set(rule.id, { rule, files: hits })
  }
  return [...found.values()]
}

export function fullBlock(rule, files) {
  return [
    `--- ${FULL}${rule.id} | Vorgabe ${rule.title} gilt für ${files.join(", ")} ---`,
    rule.body,
    `--- Ende Vorgabe ${rule.title} ---`,
  ].join("\n")
}

export function referenceBlock(rule, files) {
  return `(${REFERENCE}${rule.id} Vorgabe ${rule.title} gilt auch für ${files.join(", ")}. Der Text steht weiter oben.)`
}

/** Rule ids whose full text is still in the conversation the model sees. */
export function visibleRules(messages) {
  const visible = new Set()
  const text = typeof messages === "string" ? messages : JSON.stringify(messages ?? [])
  for (const match of text.matchAll(/cubeone-vorgabe:([a-z0-9_-]+)/gi)) visible.add(match[1].toLowerCase())
  return visible
}

/** Text the model sees from a tool result, for content rules. */
export function resultText(result) {
  if (!result) return ""
  if (typeof result.content === "string") return result.content
  if (Array.isArray(result.content)) {
    return result.content.map((part) => (part?.type === "text" ? part.text : "")).join("\n")
  }
  if (typeof result.output === "string") return result.output
  return ""
}

/** Appends text to a tool result without changing how its own part is shown. */
export function withAppended(result, text) {
  const base = result ?? {}
  if (typeof base.content === "string") return { ...base, content: `${base.content}\n\n${text}` }
  if (Array.isArray(base.content)) return { ...base, content: [...base.content, { type: "text", text }] }
  const shown = typeof base.output === "string" ? base.output : base.output === undefined ? "" : JSON.stringify(base.output, null, 2)
  return { ...base, content: shown ? `${shown}\n\n${text}` : text }
}
