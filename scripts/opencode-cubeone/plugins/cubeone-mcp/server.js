import { relayCallback } from "./callback-relay.js"

// Rpc.define preserves this plain definition; keep the GUI's inline contract in sync.
export const CallbackRelay = {
  id: "cubeone-mcp.callback",
  methods: {
    send: {
      input: {
        type: "object",
        properties: {
          port: { type: "integer", minimum: 1, maximum: 65535 },
          target: { type: "string", maxLength: 4096 },
        },
        required: ["port", "target"],
        additionalProperties: false,
      },
      output: { type: "integer" },
    },
  },
  events: {},
}

const STATUS_TEXT = {
  needs_auth: "Anmeldung nötig",
  failed: "nicht erreichbar",
  pending: "startet noch",
}

/** The note server still introduces itself as Outline. The config name is cube-note. */
export function labelOf(server) {
  if (server?.name === "cube-note" || server?.title === "Outline") return "cube note"
  return server?.title || server?.name || ""
}

/** The note for the model, or "" when every enabled server is connected. */
export function unavailableNote(servers) {
  const missing = (servers ?? []).filter((server) => STATUS_TEXT[server?.status?.status])
  if (!missing.length) return ""
  const list = missing.map((server) => `${labelOf(server)} (${STATUS_TEXT[server.status.status]})`).join(", ")
  const login = missing.some((server) => server.status.status === "needs_auth")
  return [
    `Diese MCP-Server stehen in dieser Sitzung nicht zur Verfügung: ${list}. Ihre Werkzeuge fehlen.`,
    login
      ? "Braucht die Aufgabe einen davon, sag das dem Benutzer: Die Anmeldung startet über die Schaltfläche MCP über dem Eingabefeld."
      : "Braucht die Aufgabe einen davon, sag das dem Benutzer.",
  ].join(" ")
}

const DEFAULT_ENABLED = new Set(["cube-git", "cube-note"])

// An MCP tool name starts with the server name and an underscore; other characters become underscores.
const toolPrefix = (name) => `${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_`

/** The server a tool call belongs to, preferring the longest matching server name. */
export function serverOfTool(tool, names) {
  let found
  for (const name of names) {
    if (typeof tool === "string" && tool.startsWith(toolPrefix(name)) && (!found || name.length > found.length)) found = name
  }
  return found
}

const enabledSchema = {
  type: "object",
  properties: { enabled: { type: "array", items: { type: "string" } } },
  required: ["enabled"],
  additionalProperties: false,
}

/** The pill's contract with this plugin. gui-experimental.cjs carries a copy that a test keeps equal. */
export const McpRpc = {
  id: "cubeone-mcp.mcp",
  methods: {
    getEnabled: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: enabledSchema,
    },
    setEnabled: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, server: { type: "string" }, enabled: { type: "boolean" } },
        required: ["sessionID", "server", "enabled"],
        additionalProperties: false,
      },
      output: enabledSchema,
    },
  },
  events: {},
}

export default {
  id: "cubeone-mcp",
  async setup(ctx) {
    await ctx.rpc.register(CallbackRelay, {
      send: async (input, context) => relayCallback(input, { signal: context.signal }),
    })
    const directories = new Map()
    // per-session enabled set: Map<sessionID, Set<serverName>>
    const enabledBySession = new Map()

    // Every other server stays off in a new chat until the user switches it on. cube project is a
    // plugin integration (cubeone-redmine), not an MCP server, so it is not part of this set.
    const defaultEnabled = (name) => DEFAULT_ENABLED.has(name)

    // Build the default-enabled server set from one mcp.list result.
    const defaultEnabledNames = (listed) => {
      const set = new Set()
      for (const server of listed?.data ?? []) {
        if (defaultEnabled(server.name)) set.add(server.name)
      }
      return set
    }

    // Last server names seen per session, so the tool hook can map a tool name to its server.
    const knownBySession = new Map()

    const ensureDirectory = async (sessionID) => {
      let directory = directories.get(sessionID)
      if (directory === undefined) {
        const info = await ctx.session.get({ sessionID }).catch(() => undefined)
        directory = info?.location?.directory ?? ""
        directories.set(sessionID, directory)
      }
      return directory
    }

    const ensureEnabledSet = async (sessionID, location) => {
      let set = enabledBySession.get(sessionID)
      if (set) return set
      set = new Set()
      try {
        const listed = await ctx.mcp.list(location)
        set = defaultEnabledNames(listed)
        knownBySession.set(sessionID, (listed?.data ?? []).map((s) => s.name))
      } catch (err) {
        // Do not store the empty set, so the defaults apply on the next successful list.
        console.warn("cubeone-mcp: server list failed:", err?.message ?? err)
        return set
      }
      enabledBySession.set(sessionID, set)
      return set
    }

    const handlers = {
      getEnabled: async ({ sessionID }) => {
        if (typeof sessionID !== "string") throw new Error("invalid input")
        const directory = await ensureDirectory(sessionID)
        const location = directory ? { location: { directory } } : undefined
        const set = await ensureEnabledSet(sessionID, location)
        return { enabled: [...set] }
      },
      setEnabled: async ({ sessionID, server, enabled }) => {
        if (typeof sessionID !== "string" || typeof server !== "string" || typeof enabled !== "boolean") {
          throw new Error("invalid input")
        }
        const directory = await ensureDirectory(sessionID)
        const location = directory ? { location: { directory } } : undefined
        const set = await ensureEnabledSet(sessionID, location)
        if (enabled) set.add(server)
        else set.delete(server)
        enabledBySession.set(sessionID, set)
        return { enabled: [...set] }
      },
    }

    let registration
    try {
      registration = await ctx.rpc?.register?.(McpRpc, { getEnabled: handlers.getEnabled, setEnabled: handlers.setEnabled })
    } catch (err) {
      // Without the RPC the pill cannot switch servers; it then shows every server as on.
      console.warn("cubeone-mcp: rpc registration failed:", err?.message ?? err)
    }

    await ctx.session.hook("context", async (input) => {
      try {
        const directory = await ensureDirectory(input.sessionID)
        const location = directory ? { location: { directory } } : undefined
        const listed = await ctx.mcp.list(location)
        const servers = listed?.data ?? []
        knownBySession.set(input.sessionID, servers.map((s) => s.name))
        // initialize set when missing
        if (!enabledBySession.has(input.sessionID)) {
          enabledBySession.set(input.sessionID, defaultEnabledNames(listed))
        }
        const set = enabledBySession.get(input.sessionID)
        // Servers the user has not switched on are absent for this session, so they are not noted.
        const visible = servers.filter((s) => set.has(s.name))
        const note = unavailableNote(visible)
        if (note) input.system = [...(input.system ?? []), { type: "text", text: note }]
      } catch (err) {
        console.warn("cubeone-mcp: context hook failed:", err?.message ?? err)
      }
    })

    // A tool of a server that is off in this session does not run. The error tells the model what to say.
    await ctx.tool?.hook?.("execute.before", async (input) => {
      const names = knownBySession.get(input.sessionID)
      if (!names) return
      const server = serverOfTool(input.tool, names)
      if (!server) return
      const set = enabledBySession.get(input.sessionID) ?? new Set()
      if (set.has(server)) return
      throw new Error(
        `Fehler: Der MCP-Server ${server} ist in dieser Sitzung aus. Sag dem Benutzer, dass er ihn über die Schaltfläche MCP über dem Eingabefeld einschalten kann.`,
      )
    })

    return () => {
      enabledBySession.clear()
      knownBySession.clear()
      directories.clear()
      try {
        registration?.dispose?.()
      } catch {
        // ignore
      }
    }
  },
}
