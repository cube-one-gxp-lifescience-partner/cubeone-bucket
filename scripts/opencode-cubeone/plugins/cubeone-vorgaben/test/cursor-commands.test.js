import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupCursorCommands } from '../cursor-commands.js';

const fixture = async (t, rules = []) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-command-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const commands = new Map();
  const output = [];
  const generated = [];
  const commits = [];
  const unexpected = async () => { throw new Error('Unsafe boundary invoked'); };
  const state = {
    result: JSON.stringify({ content: '---\nalwaysApply: true\n---\nRule\n' }),
    directory,
    model: { providerID: 'test', id: 'model', name: 'extra', limit: { context: 1000 } },
  };
  await setupCursorCommands({
    command: { transform: async (fn) => fn({ add: (command) => commands.set(command.name, command) }) },
    agent: { transform: unexpected }, tool: { transform: unexpected },
    permission: { assert: unexpected }, model: { default: async () => state.model },
    experimental: { generate: { text: async (input) => {
      generated.push(input);
      await state.onGenerate?.();
      return { text: state.result };
    } } },
    session: {
      switchAgent: unexpected, update: unexpected, prompt: unexpected, generate: unexpected,
      synthetic: async (input) => output.push(input),
    },
  }, {
    list: async () => rules,
    directoryOf: async () => state.directory,
    listInDirectory: async (root) => {
      assert.equal(root, fs.realpathSync(directory));
      await state.onSelect?.();
      return rules;
    },
  }, {
    mutate: async (...args) => { commits.push(args); if (state.conflict) throw Error('Conflict'); },
  });
  const invoke = (name, text = '', extra = {}) => commands.get(name).execute({
    sessionID: 'session', prompt: { text, ...extra }, delivery: 'queue',
  });
  return { commands, output, generated, commits, state, directory, invoke };
};

test('runtime commands list without model work or agent tools', async (t) => {
  const f = await fixture(t, [{ name: 'a.mdc', alwaysApply: true }]);
  assert.deepEqual([...f.commands.keys()], ['rule', 'rules', 'unrule']);
  await f.invoke('rules');
  assert.match(f.output[0].text, /a.mdc/);
  assert.equal(f.generated.length, 0);
  assert.equal(f.commits.length, 0);
  await assert.rejects(f.invoke('rules', 'extra'), /no arguments/);
});

test('server parses optional safe target and generates without session execution', async (t) => {
  const f = await fixture(t);
  await f.invoke('rule', 'file=example.mdc use blue icons');
  assert.equal(f.commits[0][1], 'example.mdc');
  assert.equal(f.commits[0][2], null);
  assert.deepEqual(f.generated[0].model, { providerID: 'test', id: 'model' });
  assert.equal('tools' in f.generated[0], false);
  await f.invoke('rule', 'use green icons');
  assert.match(f.commits[1][1], /^rule-[a-f0-9-]+\.mdc$/);
});

test('reject invalid targets, repeated bindings and attachments before generation', async (t) => {
  const f = await fixture(t);
  for (const text of ['file=../bad.mdc x', 'file=nul.mdc x', 'file=A.mdc x',
    'file=a.mdc file=b.mdc x']) {
    await assert.rejects(f.invoke('rule', text), /Invalid/);
  }
  await assert.rejects(f.invoke('rule', 'x', { files: [{}] }), /attachments/);
  assert.equal(f.generated.length, 0);
});

test('expected bytes survive planning; conflict produces no success output', async (t) => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.directory, '.cursor/rules'), { recursive: true });
  const original = '---\nalwaysApply: false\n---\nUser content\n';
  fs.writeFileSync(path.join(f.directory, '.cursor/rules/example.mdc'), original);
  f.state.conflict = true;
  await assert.rejects(f.invoke('rule', 'file=example.mdc change icons'), /Conflict/);
  assert.equal(f.commits[0][2].toString(), original);
  assert.equal(f.output.length, 0);
  assert.equal(fs.readFileSync(path.join(f.directory, '.cursor/rules/example.mdc'), 'utf8'), original);
});

test('invalid generated content never commits and rule never deletes', async (t) => {
  const f = await fixture(t);
  for (const result of ['not json', '{}', '{"content":null}', '{"content":"plain"}']) {
    f.state.result = result;
    await assert.rejects(f.invoke('rule', 'file=example.mdc change'), /Invalid|cannot delete/);
  }
  assert.equal(f.commits.length, 0);
});

test('missing default model fails before generation or mutation', async (t) => {
  const f = await fixture(t);
  for (const model of [undefined, null, {}, { providerID: 'test' }, { id: 'model' }]) {
    f.state.model = model;
    await assert.rejects(f.invoke('rule', 'change icons'), /Default model unavailable/);
  }
  assert.equal(f.generated.length, 0);
  assert.equal(f.commits.length, 0);
});

for (const stage of ['onSelect', 'onGenerate']) {
  test(`location change during ${stage} preserves both projects`, async (t) => {
    const f = await fixture(t, [{ name: 'example.mdc' }]);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-other-'));
    t.after(() => fs.rmSync(other, { recursive: true, force: true }));
    for (const directory of [f.directory, other]) {
      fs.mkdirSync(path.join(directory, '.cursor/rules'), { recursive: true });
      fs.writeFileSync(path.join(directory, '.cursor/rules/example.mdc'), directory);
    }
    f.state[stage] = () => { f.state.directory = other; };
    await assert.rejects(f.invoke('unrule', 'remove icons'), /directory changed/);
    assert.equal(f.generated.length, 1);
    const original = JSON.parse(f.generated[0].prompt.split('\n').at(-1)).original;
    assert.equal(original, f.directory);
    assert.equal(f.commits.length, 0);
    assert.equal(f.output.length, 0);
    for (const directory of [f.directory, other]) {
      assert.equal(fs.readFileSync(path.join(directory, '.cursor/rules/example.mdc'), 'utf8'),
        directory);
    }
  });
}

test('unrule can delete explicit or sole target, rejects ambiguous selection', async (t) => {
  const f = await fixture(t, [{ name: 'example.mdc' }]);
  fs.mkdirSync(path.join(f.directory, '.cursor/rules'), { recursive: true });
  fs.writeFileSync(path.join(f.directory, '.cursor/rules/example.mdc'), 'original');
  await f.invoke('unrule');
  assert.equal(f.commits[0][1], 'example.mdc');
  assert.equal(f.commits[0][3], null);
  assert.equal(f.generated.length, 0);
  const ambiguous = await fixture(t, [{ name: 'a.mdc' }, { name: 'b.mdc' }]);
  await assert.rejects(ambiguous.invoke('unrule', 'remove icons'), /Ambiguous/);
});
