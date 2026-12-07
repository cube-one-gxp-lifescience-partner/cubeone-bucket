import {
  createRouter, MODELS, CONTEXT_LIMIT_HEADER, parseContextLimit,
} from './router.js';
import { resolvePrincipal } from './principal.js';
import { resolveRouterKey } from './key.js';

const PROVIDER = 'cubeone-router';
const BASE = 'https://router.cubeone.de';

/**
 * Create the OpenCode server plugin with replaceable external boundaries for tests.
 *
 * @param {Object} dependencies - Optional test dependencies.
 * @returns {Object} OpenCode server plugin definition.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 05.12.2026 - Decouple request processing from the deferred pin display.
 * @changelog 05.12.2026 - Read the router key from the user key file and show the tool limit.
 * @changelog 06.12.2026 - Accept the per-subagent router model IDs next to the auto model.
 * @changelog 07.12.2026 - Apply the context window from the router response header at runtime.
 */
export function createPlugin({ fetch = globalThis.fetch, token = resolveRouterKey,
  subject = resolvePrincipal, baseURL = BASE } = {}) {
  return {
    id: PROVIDER,
    async setup(ctx) {
      const router = createRouter({ baseURL, fetch, token, subject });
      await ctx.provider.transform((editor) => {
        editor.update(PROVIDER, (provider) => {
          provider.settings = { ...provider.settings, timeout: false, headerTimeout: 130000,
            chunkTimeout: false, transport: 'http', encoding: 'none' };
        });
      });
      // The limit is per model for the whole process; the latest router answer wins.
      const contextLimits = new Map();
      if (ctx.model) {
        await ctx.model.transform((editor) => {
          editor.list().forEach((model) => {
            const context = contextLimits.get(model.id);
            if (model.providerID !== PROVIDER || context === undefined) return;
            editor.update(PROVIDER, model.id, (entry) => {
              entry.limit = { ...entry.limit, context };
            });
          });
        });
      }
      const applyContextLimit = async (modelID, header) => {
        const context = parseContextLimit(header);
        if (!ctx.model || contextLimits.get(modelID) === context) return;
        contextLimits.set(modelID, context);
        try {
          await ctx.model.reload();
        } catch (error) {
          console.warn('cubeone-router: context limit reload failed:', error?.message);
        }
      };
      const validateSessionID = (sessionID) => {
        if (typeof sessionID !== 'string' || !/^ses_[A-Za-z0-9_-]{1,121}(?![\s\S])/.test(sessionID)) {
          throw new Error('Session unavailable');
        }
      };
      await ctx.session.hook('http.request', async (event) => {
        if (event.model?.providerID !== PROVIDER) return;
        if (!MODELS.has(event.model.id)) throw new Error('Router operation unavailable');
        validateSessionID(event.sessionID);
        try {
          event.request = await router.prepare(event.sessionID, event.request, event.kind);
        } catch (error) {
          throw error?.expose === true ? error : new Error('Router operation unavailable');
        }
      }, { providerID: PROVIDER });
      await ctx.session.hook('http.response', async (event) => {
        if (event.model?.providerID !== PROVIDER || !MODELS.has(event.model.id)) return;
        validateSessionID(event.sessionID);
        try {
          if (!(event.request instanceof Request) || event.request.url !== `${baseURL}/v1/chat/completions`) {
            throw new Error('Router operation unavailable');
          }
          const raw = event.response;
          event.response = router.wrap(event.sessionID, raw, () => {});
          if (raw.status === 200) {
            await applyContextLimit(event.model.id, raw.headers.get(CONTEXT_LIMIT_HEADER));
          }
        } catch {
          throw new Error('Router operation unavailable');
        }
      }, { providerID: PROVIDER });
      await ctx.session.hook('retry', (event) => {
        if (event.model?.providerID === PROVIDER && [422, 503].includes(event.error.status)) {
          event.decision = { retry: false };
        }
      }, { providerID: PROVIDER });
      return () => {};
    },
  };
}

export default createPlugin();
