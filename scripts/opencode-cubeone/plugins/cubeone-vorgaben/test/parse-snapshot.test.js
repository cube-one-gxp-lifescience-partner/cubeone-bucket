import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import { createRouterRulesRpc } from '../server.js';

function loadGui() {
  const original = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === 'solid-js') return { createSignal: (value) => [() => value, () => {}] };
    if (request === 'effect') return { Schema: { String: 'String' } };
    if (request === '@opencode/plugin/gui') return { ComposerPill: 'pill', Plugin: { define: (value) => value } };
    return original.call(this, request, ...rest);
  };
  try {
    const require = createRequire(import.meta.url);
    delete require.cache[require.resolve('../gui-experimental.cjs')];
    return require('../gui-experimental.cjs');
  } finally {
    Module._load = original;
  }
}

const { parseSnapshot } = loadGui();

test('GUI parser accepts what the server list returns', async () => {
  const rpc = createRouterRulesRpc({
    getSnapshot: async () => ({
      rules: [
        { name: 'bash', title: 'Bash', optional: false },
        { name: 'icons', title: 'Icons', optional: true },
      ],
      disabled: ['icons'],
      scope: 'internal-scope',
    }),
    setChoice: async () => {},
  });
  const parsed = parseSnapshot(await rpc.list());
  assert.deepEqual(parsed.rules.map((rule) => rule.name), ['bash', 'icons']);
  assert.deepEqual([...parsed.disabled], ['icons']);
});

test('GUI parser rejects unknown keys and malformed rules', () => {
  assert.equal(parseSnapshot({ rules: [], disabled: [], scope: 'x' }), undefined);
  assert.equal(parseSnapshot('{"rules":[],"disabled":[]}'), undefined);
  assert.equal(parseSnapshot({ rules: [{ name: 'A!', title: 't', optional: false }], disabled: [] }), undefined);
});
