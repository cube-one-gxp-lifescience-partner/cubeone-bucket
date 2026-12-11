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
        { name: 'bash', title: 'Bash', optional: false, globs: ['**/*.sh'] },
        { name: 'icons', title: 'Icons', optional: true },
      ],
      disabled: ['icons'],
      scope: 'internal-scope',
    }),
    setChoice: async () => {},
  });
  const parsed = parseSnapshot(await rpc.list({ globs: true }));
  assert.deepEqual(parsed.rules.map((rule) => rule.name), ['bash', 'icons']);
  assert.deepEqual(parsed.rules.find((rule) => rule.name === 'bash').globs, ['**/*.sh']);
  assert.deepEqual(parsed.rules.find((rule) => rule.name === 'icons').globs, []);
  assert.deepEqual([...parsed.disabled], ['icons']);
  // An empty globs list from the server stays distinguishable from a server that sent none.
  assert.deepEqual(Object.keys(parsed.rules.find((rule) => rule.name === 'icons')).sort(), [
    'globs', 'name', 'optional', 'title',
  ]);
});

test('the GUI parser still accepts the legacy three-field list shape', async () => {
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
  // A list without the globs request must parse exactly like before the globs feature.
  const parsed = parseSnapshot(await rpc.list());
  assert.deepEqual(parsed.rules.map((rule) => Object.keys(rule).sort()), [
    ['name', 'optional', 'title'],
    ['name', 'optional', 'title'],
  ]);
  assert.equal(parsed.rules[0].globs, undefined);
  assert.deepEqual([...parsed.disabled], ['icons']);
});

test('GUI parser rejects unknown keys and malformed rules', () => {
  assert.equal(parseSnapshot({ rules: [], disabled: [], scope: 'x' }), undefined);
  assert.equal(parseSnapshot('{"rules":[],"disabled":[]}'), undefined);
  assert.equal(parseSnapshot({ rules: [{ name: 'A!', title: 't', optional: false }], disabled: [] }), undefined);
  assert.equal(parseSnapshot({ rules: [{ name: 'good', title: 't', optional: false, extra: 1 }], disabled: [] }), undefined);
});

test('GUI parser keeps only bounded, control-free globs and fails closed otherwise', () => {
  const snapshot = (globs) => ({ rules: [{ name: 'rule_id', title: 't', optional: false, globs }], disabled: [] });
  assert.deepEqual(parseSnapshot(snapshot(['**/*.js', '**/*.ts'])).rules[0].globs, ['**/*.js', '**/*.ts']);
  assert.deepEqual(parseSnapshot(snapshot([])).rules[0].globs, []);
  assert.equal(parseSnapshot(snapshot('**/*.js')), undefined);
  assert.equal(parseSnapshot(snapshot([42])), undefined);
  assert.equal(parseSnapshot(snapshot([''])), undefined);
  assert.equal(parseSnapshot(snapshot(['x'.repeat(201)])), undefined);
  assert.equal(parseSnapshot(snapshot(['bad\nline'])), undefined);
  assert.equal(parseSnapshot(snapshot(Array.from({ length: 33 }, (_, index) => `g${index}`))), undefined);
});
