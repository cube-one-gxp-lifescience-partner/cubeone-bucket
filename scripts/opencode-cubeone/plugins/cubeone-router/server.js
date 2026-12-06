import { createRouter, MODELS } from './router.js';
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
          event.response = router.wrap(event.sessionID, event.response, () => {});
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
