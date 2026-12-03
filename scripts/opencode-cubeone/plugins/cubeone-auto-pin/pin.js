export const AUTO_MODEL = "openrouter/auto"
export const AUTO_PROVIDER = "openrouter-zdr"

const MAX_PROBE_BYTES = 64 * 1024
const SLUG = /^[a-z0-9][a-z0-9._~-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Returns the model slug the router reports in a chat response chunk or JSON body, or undefined.
 * The first `"model"` field is the routed model; the router's own id is not a routing result.
 */
export function routedModel(text) {
  if (typeof text !== "string") return undefined
  const match = /"model"\s*:\s*"([^"\\]{1,200})"/.exec(text)
  const slug = match?.[1]
  if (!slug || slug === AUTO_MODEL || !SLUG.test(slug)) return undefined
  return slug
}

/**
 * Reads the routed model from a response without consuming the body the session reads.
 * Only a clone is read, and only until a model shows up or MAX_PROBE_BYTES are seen.
 */
export async function readRoutedModel(response) {
  if (!response?.body || response.bodyUsed) return undefined
  const reader = response.clone().body.getReader()
  const decoder = new TextDecoder()
  let seen = ""
  let bytes = 0
  try {
    while (bytes < MAX_PROBE_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      seen += decoder.decode(value, { stream: true })
      const slug = routedModel(seen)
      if (slug) return slug
    }
    return routedModel(seen)
  } finally {
    // A tee'd branch only finishes cancelling once the other branch is done too, so this is not awaited.
    void reader.cancel().catch(() => {})
  }
}

function allows(allowed, slug) {
  return allowed.some((entry) => typeof entry === "string" && (entry === slug || slug.startsWith(`${entry}-`)))
}

/**
 * Replaces the auto router by `slug` in one chat request body (a parsed object, edited in place).
 * The slug must be one the router was allowed to choose in this very request, so the allow-list of the
 * managed config, SALE narrowing included, still decides. The provider block (ZDR, EU endpoints) stays.
 * Returns true when the body was changed.
 */
export function pinRequestBody(body, slug) {
  if (!isRecord(body) || body.model !== AUTO_MODEL || !Array.isArray(body.plugins)) return false
  const routers = body.plugins.filter((plugin) => isRecord(plugin) && plugin.id === "auto-router")
  if (routers.length === 0) return false
  const allowed = routers.flatMap((router) => (Array.isArray(router.allowed_models) ? router.allowed_models : []))
  if (!allows(allowed, slug)) return false
  body.model = slug
  body.plugins = body.plugins.filter((plugin) => !(isRecord(plugin) && plugin.id === "auto-router"))
  if (body.plugins.length === 0) delete body.plugins
  return true
}

/** OpenRouter endpoint tags in the EU. Matched exactly: a bare "azure" or a global tag is never eligible. */
export const EU_ENDPOINTS = Object.freeze([
  "amazon-bedrock/eu-west-1",
  "azure/eu",
  "google-vertex/europe",
  "mistral/eu",
  "mistral/nvfp4/eu",
])

const HOSTS = new Set(["openrouter.ai", "eu.openrouter.ai"])
const PATHS = new Set(["/api/v1/chat/completions", "/api/v1/responses"])

export class PolicyError extends Error {
  constructor(reason) {
    // The reason is fixed text: no body, URL or header ends up in the message.
    super(`cubeone-auto-pin: request blocked, EU provider filter not enforceable (${reason})`)
    this.name = "PolicyError"
  }
}

function euSubset(list, field) {
  if (list === undefined) return undefined
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === "string")) throw new PolicyError(`provider.${field} malformed`)
  const subset = list.filter((entry) => EU_ENDPOINTS.includes(entry))
  if (subset.length === 0) throw new PolicyError(`provider.${field} has no EU endpoint`)
  return [...new Set(subset)]
}

/**
 * Restricts the request body (edited in place) to EU endpoints with zero data retention and no fallbacks.
 * A stricter `only` or `order` of the caller is kept as an EU subset in its order, never broadened.
 * Other provider fields (sort, max_price, ignore, ...) stay. Throws a PolicyError when it cannot.
 */
export function enforceEuProvider(body) {
  if (!isRecord(body)) throw new PolicyError("body is no JSON object")
  if (body.provider !== undefined && !isRecord(body.provider)) throw new PolicyError("provider malformed")
  const provider = { ...body.provider }
  provider.only = euSubset(provider.only, "only") ?? [...EU_ENDPOINTS]
  const order = euSubset(provider.order, "order")
  if (order === undefined) delete provider.order
  else provider.order = order.filter((entry) => provider.only.includes(entry))
  if (provider.order?.length === 0) throw new PolicyError("provider.order outside provider.only")
  provider.zdr = true
  provider.data_collection = "deny"
  provider.allow_fallbacks = false
  body.provider = provider
  return body
}

/**
 * Returns a new request for the auto model: EU provider filter enforced and, with `slug`, pinned to that model.
 * Always a new Request, since OpenCode sends the original body when the hook keeps the same request object.
 * Throws a PolicyError for an unexpected method, URL or body: such a request must not be sent at all.
 */
export async function secureRequest(request, slug) {
  if (typeof request?.clone !== "function" || request.method !== "POST" || !request.body) throw new PolicyError("no chat POST")
  let url
  try {
    url = new URL(request.url)
  } catch {
    throw new PolicyError("unexpected URL")
  }
  if (url.protocol !== "https:" || !HOSTS.has(url.hostname) || !PATHS.has(url.pathname)) throw new PolicyError("unexpected URL")
  let body
  try {
    body = JSON.parse(await request.clone().text())
  } catch {
    throw new PolicyError("body is no JSON")
  }
  enforceEuProvider(body)
  if (slug) pinRequestBody(body, slug)
  const headers = new Headers(request.headers)
  headers.delete("content-length")
  return new Request(request, { body: JSON.stringify(body), headers })
}
