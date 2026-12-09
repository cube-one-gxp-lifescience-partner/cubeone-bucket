import {
  createRouter, MODELS, CONTEXT_LIMIT_HEADER, parseContextLimit,
} from './router.js';
import { resolvePrincipal } from './principal.js';
import { resolveRouterKey } from './key.js';
import { RouterRpc } from './rpc.js';

const PROVIDER = 'cubeone-router';
const BASE = 'https://router.cubeone.de';
const MODEL_USED_HEADER = 'x-model-used';

const validUsedModel = (model) => typeof model === 'string' && model.length <= 256
  && /^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(model);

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
      const usedModels = new Map();
      let modelRevision = 1;
      let registration;
      try {
        registration = await ctx.rpc?.register?.(RouterRpc, {
          getPin: async ({ sessionID }) => {
            validateSessionID(sessionID);
            return { pin: await router.getPin(sessionID), revision: 1 };
          },
          getModel: async ({ sessionID }) => {
            validateSessionID(sessionID);
            return { model: usedModels.get(sessionID) ?? null, revision: modelRevision };
          },
        });
      } catch {
        // The server plugin must keep routing even when RPC is unavailable.
      }
      const publishUsedModel = async (sessionID, model) => {
        if (!validUsedModel(model) || usedModels.get(sessionID) === model) return;
        modelRevision += 1;
        usedModels.set(sessionID, model);
        try {
          await registration?.events?.emit?.('modelUpdated', { sessionID, model, revision: modelRevision });
        } catch {
          // A GUI update failure must not fail the model response.
        }
      };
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
      const seenBusy = new Map();
      const inFlightBusy = new Map();
      const readSession = async (sessionID) => {
        if (typeof ctx.session?.get !== 'function') return undefined;
        try {
          return await ctx.session.get({ sessionID });
        } catch {
          return undefined;
        }
      };
      await ctx.session.hook('http.request', async (event) => {
        if (event.model?.providerID !== PROVIDER) return;
        if (!MODELS.has(event.model.id)) throw new Error('Router operation unavailable');
        validateSessionID(event.sessionID);
        let newTurn = false;
        if (event.kind === 'primary' && event.request instanceof Request
          && !event.request.headers.has('x-opencode-parent-session-id')) {
          const session = await readSession(event.sessionID);
          const busy = session?.time?.busy;
          if (typeof busy === 'number' && !session?.parentID) {
            inFlightBusy.set(event.sessionID, busy);
            newTurn = seenBusy.get(event.sessionID) !== busy;
          }
        }
        try {
          event.request = await router.prepare(event.sessionID, event.request, event.kind, { newTurn });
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
            if (event.kind === 'primary') {
              const busy = inFlightBusy.get(event.sessionID);
              if (typeof busy === 'number') {
                seenBusy.set(event.sessionID, busy);
                inFlightBusy.delete(event.sessionID);
              }
            }
            await publishUsedModel(event.sessionID, raw.headers.get(MODEL_USED_HEADER));
            await applyContextLimit(event.model.id, raw.headers.get(CONTEXT_LIMIT_HEADER));
          }
        } catch {
          throw new Error('Router operation unavailable');
        }
      }, { providerID: PROVIDER });
      await ctx.session.hook('retry', (event) => {
        if (event.model?.providerID === PROVIDER && event.error.status === 503) {
          event.decision = { retry: false };
        }
      }, { providerID: PROVIDER });
      return () => { registration?.dispose?.(); };
    },
  };
}

export default createPlugin();
