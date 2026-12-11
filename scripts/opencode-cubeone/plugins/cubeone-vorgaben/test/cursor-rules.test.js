import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPlugin } from '../server.js';

for (const router of [false, true]) {
  test(`Cursor rules are isolated and reloaded in ${router ? 'router' : 'legacy'} mode`, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cursor-rules-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const projects = new Map(['first', 'second'].map((id) => [id, path.join(root, id)]));
    const put = (id, name, front, body) => {
      const file = path.join(projects.get(id), '.cursor', 'rules', name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `---\n${front}\n---\n${body}\n`);
      return file;
    };
    const first = put('first', 'shared.mdc', 'alwaysApply: true', 'First project only');
    put('second', 'shared.mdc', 'alwaysApply: true', 'Second project only');
    put('first', 'nested/scoped.mdc', 'globs:\n  - "**/*.{js,ts}"\nalwaysApply: false', 'Scoped body');
    const disabledFile = path.join(root, 'disabled.json');
    writeFileSync(disabledFile, JSON.stringify({ disabled: ['shared', 'scoped'] }));
    const hooks = new Map();
    const rpc = new Map();
    const hook = async (name, handler) => { hooks.set(name, handler); };
    const warnings = [];
    const plugin = createPlugin({
      createRouterSource: async () => ({ getSnapshot: () => ({ status: 'ready', rules: [] }) }),
      credentials: async () => ({ token: 'fixture-token', subject: 'synthetic_principal_123456789' }),
      matchRouterRules: () => [],
      warn: (reason) => warnings.push(reason),
    });
    const cleanup = await plugin.setup({
      options: { router, gate: false, disabledFile },
      location: { directory: projects.get('first') },
      storage: { get: async () => undefined },
      session: { hook, get: async ({ sessionID }) => ({ location: { directory: projects.get(sessionID) } }) },
      tool: { hook },
      rpc: { register: async (contract, handlers) => { rpc.set(contract.id, handlers); } },
    });
    t.after(cleanup);
    const context = async (sessionID, kind = 'context', messages = []) => {
      const input = { sessionID, system: [], messages };
      await hooks.get(kind)(input);
      return input.system.map((part) => part.text).join('\n');
    };
    const fileEvent = (sessionID, file, tool = 'read') => ({
      sessionID, tool, status: 'completed', input: { path: file }, result: { content: 'original' },
    });
    const list = rpc.get('cubeone-vorgaben.cursor').list;
    assert.deepEqual(await list({ sessionID: 'first' }), [
      { name: 'nested/scoped.mdc', alwaysApply: false }, { name: 'shared.mdc', alwaysApply: true },
    ]);
    assert.deepEqual(await list({ sessionID: 'first', globs: true }), [
      { name: 'nested/scoped.mdc', alwaysApply: false, globs: ['**/*.{js,ts}'] },
      { name: 'shared.mdc', alwaysApply: true, globs: [] },
    ]);
    assert.deepEqual(await list({ sessionID: 'second' }), [{ name: 'shared.mdc', alwaysApply: true }]);
    assert.equal(rpc.get('cubeone-vorgaben.cursor').setDisabled, undefined);
    assert.match(await context('first'), /First project only/);
    assert.doesNotMatch(await context('first'), /Second project only|Scoped body/);
    assert.match(await context('second'), /Second project only/);
    assert.doesNotMatch(await context('second'), /First project only|Scoped body/);
    // A failed first lookup warns and continues without borrowing another session's directory.
    const missingContext = await context('missing');
    assert.doesNotMatch(missingContext, /First project only|Second project only|Scoped body/);
    assert.ok(warnings.includes('directory'));
    if (router) assert.equal(await context('first', 'compaction'), '');

    const before = hooks.get('execute.before');
    const after = hooks.get('execute.after');
    const link = path.join(projects.get('first'), 'outside');
    symlinkSync(projects.get('second'), link, process.platform === 'win32' ? 'junction' : 'dir');
    for (const outside of [
      '../second/out.js', path.join(projects.get('second'), 'out.js'), 'outside/new.js',
    ]) {
      await before(fileEvent('first', outside, 'write'));
      const read = fileEvent('first', outside);
      await after(read);
      assert.equal(read.result.content, 'original');
    }
    await before(fileEvent('second', 'src/new.js', 'write'));
    const write = fileEvent('first', 'src/new.js', 'write');
    let firstError;
    await assert.rejects(before(write), (error) => {
      firstError = error;
      return /Scoped body/.test(error.message);
    });
    await context('first', 'context', [{ role: 'tool', content: [{ type: 'text', text: firstError.message }] }]);
    await before(write);
    const read = fileEvent('first', 'src/new.ts');
    await after(read);
    assert.match(read.result.content, /Scoped body/);
    assert.doesNotMatch(read.result.content, /First project only/);

    put('first', 'nested/scoped.mdc', 'globs: "**/*.js, **/*.ts"', 'Updated scoped body');
    await context('first');
    await assert.rejects(before(write), /Updated scoped body/);
    put('first', 'shared.mdc', 'alwaysApply: true', 'Updated first project rule');
    assert.match(await context('first'), /Updated first project rule/);
    rmSync(first);
    assert.equal(await context('first'), '');
    assert.match(await context('second'), /Second project only/);
  });
}

test('Parallel first writes stay blocked until a Cursor rule is visible in context', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cursor-rules-parallel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const rule = path.join(project, '.cursor', 'rules', 'scoped.mdc');
  mkdirSync(path.dirname(rule), { recursive: true });
  writeFileSync(rule, '---\nglobs:\n  - "**/*.js"\n---\nScoped body\n');
  const hooks = new Map();
  const hook = async (name, handler) => { hooks.set(name, handler); };
  const plugin = createPlugin({ matchCursorRules: async (rules) => rules.map((rule) => ({ rule, files: ['src/file.js'] })) });
  const cleanup = await plugin.setup({
    options: { gate: false },
    location: { directory: project },
    session: { hook, get: async () => ({ location: { directory: project } }) },
    tool: { hook },
  });
  t.after(cleanup);
  const first = hooks.get('execute.before')({ sessionID: 'project', tool: 'write', input: { path: 'src/file.js' } });
  const second = hooks.get('execute.before')({ sessionID: 'project', tool: 'write', input: { path: 'src/file.js' } });
  let firstError;
  let secondError;
  await Promise.all([
    assert.rejects(first, (error) => {
      firstError = error;
      return /Scoped body/.test(error.message);
    }),
    assert.rejects(second, (error) => {
      secondError = error;
      return /Scoped body/.test(error.message);
    }),
  ]);
  const input = {
    sessionID: 'project',
    system: [],
    messages: [{ role: 'tool', content: [{ type: 'text', text: firstError.message }] }],
  };
  await hooks.get('context')(input);
  await hooks.get('execute.before')({ sessionID: 'project', tool: 'write', input: { path: 'src/file.js' } });
  assert.match(secondError.message, /Scoped body/);
});

test('A transient directory failure warns, continues, and recovers alwaysApply rules', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cursor-rules-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const rule = path.join(project, '.cursor', 'rules', 'shared.mdc');
  mkdirSync(path.dirname(rule), { recursive: true });
  writeFileSync(rule, '---\nalwaysApply: true\n---\nAlways body\n');
  const hooks = new Map();
  const warnings = [];
  const hook = async (name, handler) => { hooks.set(name, handler); };
  const plugin = createPlugin({ warn: (reason) => warnings.push(reason) });
  let fail = true;
  const cleanup = await plugin.setup({
    options: { gate: false },
    location: { directory: project },
    session: {
      hook,
      get: async () => {
        if (fail) throw new Error('Subagent session not found');
        return { location: { directory: project } };
      },
    },
    tool: { hook },
  });
  t.after(cleanup);
  const context = async (sessionID) => {
    const input = { sessionID, system: [], messages: [] };
    await hooks.get('context')(input);
    return input.system.map((part) => part.text).join('\n');
  };
  const unresolved = await context('child');
  assert.doesNotMatch(unresolved, /Always body/);
  assert.ok(warnings.includes('directory'));
  fail = false;
  // A later successful lookup resolves the directory and delivers its alwaysApply rule.
  assert.match(await context('child'), /Always body/);
  fail = true;
  // A transient later failure reuses only this session's last successful directory.
  assert.match(await context('child'), /Always body/);
  assert.ok(warnings.filter((reason) => reason === 'directory').length >= 2);
});

test('A failed session directory lookup blocks file access instead of dropping Cursor rules', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cursor-rules-lookup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const rule = path.join(project, '.cursor', 'rules', 'scoped.mdc');
  mkdirSync(path.dirname(rule), { recursive: true });
  writeFileSync(rule, '---\nglobs:\n  - "**/*.js"\n---\nScoped body\n');
  const hooks = new Map();
  const hook = async (name, handler) => { hooks.set(name, handler); };
  const plugin = createPlugin();
  const cleanup = await plugin.setup({
    options: { gate: false },
    location: { directory: project },
    session: {
      hook,
      get: async () => {
        throw new Error('Subagent session not found');
      },
    },
    tool: { hook },
  });
  t.after(cleanup);
  const context = { sessionID: 'project', system: [], messages: [] };
  await hooks.get('context')(context);
  assert.deepEqual(context.system, []);
  await hooks.get('execute.before')({ sessionID: 'project', tool: 'write', input: { path: 'src/file.js' } });
  const read = { sessionID: 'project', tool: 'read', status: 'completed', input: { path: 'src/file.js' }, result: { content: 'original' } };
  await hooks.get('execute.after')(read);
  assert.equal(read.result.content, 'original');
});

test('Cursor frontmatter accepts YAML comments on alwaysApply and globs', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cursor-rules-comments-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const rule = path.join(project, '.cursor', 'rules', 'commented.mdc');
  mkdirSync(path.dirname(rule), { recursive: true });
  writeFileSync(rule, [
    '---', 'alwaysApply: true # whole project', 'globs: "**/*.tsx"', '---', 'Always body',
  ].join('\n'));
  writeFileSync(path.join(path.dirname(rule), 'scoped.mdc'), [
    '---', 'globs:', '  - "**/*.tsx" # ui', '---', 'Scoped body',
  ].join('\n'));
  const hooks = new Map();
  const hook = async (name, handler) => { hooks.set(name, handler); };
  const plugin = createPlugin();
  const cleanup = await plugin.setup({
    options: { gate: false },
    location: { directory: project },
    session: { hook, get: async () => ({ location: { directory: project } }) },
    tool: { hook },
  });
  t.after(cleanup);
  const contextInput = { sessionID: 'project', system: [], messages: [] };
  await hooks.get('context')(contextInput);
  const system = contextInput.system.map((part) => part.text).join('\n');
  assert.match(system, /Always body/);
  assert.doesNotMatch(system, /Scoped body/);
  const read = { sessionID: 'project', tool: 'read', status: 'completed', input: { path: 'src/view.tsx' }, result: { content: 'original' } };
  await hooks.get('execute.after')(read);
  assert.match(read.result.content, /Scoped body/);
  assert.doesNotMatch(read.result.content, /Always body/);
});

test('Cursor rule matcher failures block neither the step nor the context and invent no matches', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cursor-rules-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const rule = path.join(project, '.cursor', 'rules', 'scoped.mdc');
  const second = path.join(project, '.cursor', 'rules', 'other.mdc');
  mkdirSync(path.dirname(rule), { recursive: true });
  writeFileSync(rule, '---\nglobs:\n  - "**/*.js"\n---\nScoped body\n');
  writeFileSync(second, '---\nglobs:\n  - "src/*.js"\n---\nSecond scoped body\n');
  const hooks = new Map();
  const hook = async (name, handler) => { hooks.set(name, handler); };
  const plugin = createPlugin({
    matchCursorRules: async () => {
      throw new Error('timeout');
    },
  });
  const cleanup = await plugin.setup({
    options: { gate: false },
    location: { directory: project },
    session: { hook, get: async () => ({ location: { directory: project } }) },
    tool: { hook },
  });
  t.after(cleanup);
  // The technical failure must not block the step, and no cursor rule may be invented.
  await hooks.get('execute.before')({ sessionID: 'project', tool: 'write', input: { path: 'src/file.js' } });
  const read = { sessionID: 'project', tool: 'read', status: 'completed', input: { path: 'src/file.js' }, result: { content: 'original' } };
  await hooks.get('execute.after')(read);
  assert.equal(read.result.content, 'original');
});
