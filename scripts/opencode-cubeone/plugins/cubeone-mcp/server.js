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

/**
 * Config transform for the start of OpenCode: every MCP server except cube-git and cube-note is
 * disabled. The pill's experimental.mcp.connect overrides this at runtime until the next restart.
 *
 * @param {{ list: () => Iterable<[string, { disabled?: boolean }]> }} draft - The MCP config draft
 * @returns {void}
 *
 * @author Marvin Fenßel
 * @created 08.12.2026
 * @changelog 08.12.2026 - Replaces the per-chat enabled set
 */
export function disableNonDefault(draft) {
  for (const [name, config] of draft.list()) {
    if (config && typeof config === "object") config.disabled = !DEFAULT_ENABLED.has(name)
  }
}

export default {
  id: "cubeone-mcp",
  async setup(ctx) {
    await ctx.rpc.register(CallbackRelay, {
      send: async (input, context) => relayCallback(input, { signal: context.signal }),
    })
    const directories = new Map()

    // Once per start of OpenCode, not per chat. cube project is a plugin integration (cubeone-redmine),
    // not an MCP server, so it is not part of this set.
    let transform
    try {
      transform = await ctx.mcp?.transform?.(disableNonDefault)
    } catch (err) {
      console.warn("cubeone-mcp: mcp transform failed:", err?.message ?? err)
    }

    const ensureDirectory = async (sessionID) => {
      let directory = directories.get(sessionID)
      if (directory === undefined) {
        const info = await ctx.session.get({ sessionID }).catch(() => undefined)
        directory = info?.location?.directory ?? ""
        directories.set(sessionID, directory)
      }
      return directory
    }

    // Servers that are switched off report "disabled" and are not noted; only servers that are on
    // but not connected are, so the model can tell the user why their tools are missing.
    await ctx.session.hook("context", async (input) => {
      try {
        const directory = await ensureDirectory(input.sessionID)
        const location = directory ? { location: { directory } } : undefined
        const listed = await ctx.mcp.list(location)
        const note = unavailableNote(listed?.data ?? [])
        if (note) input.system = [...(input.system ?? []), { type: "text", text: note }]
      } catch (err) {
        console.warn("cubeone-mcp: context hook failed:", err?.message ?? err)
      }
    })

    return () => {
      directories.clear()
      Promise.resolve(transform?.dispose?.()).catch((err) => {
        console.warn("cubeone-mcp: transform dispose failed:", err?.message ?? err)
      })
    }
  },
}
