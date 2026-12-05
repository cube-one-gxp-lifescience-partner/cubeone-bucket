'use strict';

// This is a single-file GUI bundle; the desktop host supplies these shared modules.
const { createSignal, onCleanup } = require('solid-js');
const { ComposerPill, createKeyed, Plugin } = require('@opencode/plugin/gui');

// Keep this contract in sync with rpc.js: the GUI cannot load sibling modules.
const pin = { anyOf: [{ type: 'null' }, {
  type: 'object', properties: { model: { type: 'string' }, tag: { type: 'string' } },
  required: ['model', 'tag'], additionalProperties: false,
}] };
const sessionID = { type: 'string', minLength: 5, maxLength: 125 };
const revision = { type: 'integer', minimum: 1 };
const RouterRpc = {
  id: 'cubeone-router',
  methods: {
    getPin: {
      input: { type: 'object', properties: { sessionID }, required: ['sessionID'], additionalProperties: false },
      output: { type: 'object', properties: { pin, revision }, required: ['pin', 'revision'], additionalProperties: false },
    },
  },
  events: {
    pinUpdated: {
      schema: {
        type: 'object', properties: { sessionID, pin, revision },
        required: ['sessionID', 'pin', 'revision'], additionalProperties: false,
      },
    },
  },
};

const validModel = (model) => typeof model === 'string' && model.length <= 256
  && /^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(model);

exports.default = Plugin.define({
  i18n: {
    en: { pinned: 'Router pin', title: 'Model confirmed by the router' },
    de: { pinned: 'Router-Pin', title: 'Vom Router bestätigtes Modell' },
  },
  setup(ctx) {
    const [shown, setShown] = createSignal(undefined);

    createKeyed(() => {
      const session = ctx.sessions.current();
      const server = session && ctx.servers.get(session.server.id);
      // RPC events only expose a public directory, not the optional workspace ID.
      if (!session || session.pending || !server?.connected || !server.compatible
        || !server.client || !session.directory || session.location?.directory !== session.directory
        || session.location.workspaceID !== undefined
        || !/^ses_[A-Za-z0-9_-]{1,121}$/.test(session.id)) return undefined;
      return {
        key: session.key, id: session.id, directory: session.directory,
        visit: session.visit, client: server.client,
      };
    }, (current) => {
      let active = true;
      let ready = false;
      let latest = 0;
      let epoch = 0;
      const abort = new AbortController();
      setShown(undefined);

      const clear = () => { setShown(undefined); };
      const apply = (value) => {
        if (!active || !ready) return;
        if (!value || !Number.isSafeInteger(value.revision) || value.revision < 1
          || (value.pin !== null && (!value.pin || !validModel(value.pin.model)
            || typeof value.pin.tag !== 'string' || !value.pin.tag))) {
          epoch += 1;
          clear();
          return;
        }
        if (value.revision < latest) return;
        if (value.revision === latest) {
          epoch += 1;
          clear();
          return;
        }
        latest = value.revision;
        setShown(value.pin === null ? undefined : {
          key: current.key, visit: current.visit, directory: current.directory,
          client: current.client, model: value.pin.model,
        });
      };
      const stop = () => {
        if (!active) return;
        active = false;
        ready = false;
        abort.abort();
        clear();
      };
      onCleanup(stop);

      try {
        const rpc = current.client.rpc(RouterRpc);
        // Start both listeners before taking a snapshot. The native marker confirms
        // the shared event connection is live; subscriptions have no replay.
        const updates = rpc.events.subscribe('pinUpdated', { signal: abort.signal });
        const markers = current.client.event.subscribe({ types: [], signal: abort.signal });
        const listenUpdates = async () => {
          try {
            for await (const event of updates) {
              if (!active) return;
              if (event.location?.directory !== current.directory || event.data?.sessionID !== current.id) continue;
              apply(event.data);
            }
          } catch {
            // A lost subscription makes the displayed state uncertain.
          } finally { stop(); }
        };
        const listenMarkers = async () => {
          try {
            for await (const event of markers) {
              if (!active) return;
              if (event.type !== 'server.connected') continue;
              ready = true;
              latest = 0;
              epoch += 1;
              const requestEpoch = epoch;
              clear();
              void rpc.getPin({ sessionID: current.id }, {
                location: { directory: current.directory }, signal: abort.signal,
              }).then((result) => {
                if (active && requestEpoch === epoch) apply(result);
              }).catch(() => {
                if (active && requestEpoch === epoch) clear();
              });
            }
          } catch {
            // A lost subscription makes the displayed state uncertain.
          } finally { stop(); }
        };
        void listenUpdates();
        void listenMarkers();
      } catch {
        // The RPC or event stream is unavailable; never show an unconfirmed pin.
        stop();
      }
    }, {
      equals: (left, right) => left.key === right.key && left.id === right.id
        && left.directory === right.directory && left.visit === right.visit && left.client === right.client,
      otherwise: () => setShown(undefined),
    });

    ctx.add(ComposerPill, {
      id: 'pin',
      show: ({ session }) => {
        const current = ctx.sessions.current();
        const server = current && ctx.servers.get(current.server.id);
        const value = shown();
        if (!value || !current || !server?.connected || !server.compatible || current.pending
          || current.location?.directory !== current.directory
          || current.location.workspaceID !== undefined
          || session.key !== current.key || session.visit !== current.visit
          || value.key !== current.key || value.visit !== current.visit
          || value.directory !== current.directory || value.client !== server.client) return undefined;
        return { label: `${ctx.t('pinned')}: ${value.model}`, title: ctx.t('title') };
      },
    });
  },
});
