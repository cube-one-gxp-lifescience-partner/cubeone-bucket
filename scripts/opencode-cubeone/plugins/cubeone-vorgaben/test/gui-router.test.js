import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';

function loadGui(fsOverride) {
  const original = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'node:fs' && fsOverride) return fsOverride;
    if (request === 'solid-js') return { createSignal(value) {
      let current = value;
      return [() => current, (next) => { current = typeof next === 'function' ? next(current) : next; }];
    } };
    if (request === 'effect') return { Schema: { String: 'String' } };
    if (request === '@opencode/plugin/gui') return { ComposerPill: 'pill', Plugin: { define: (value) => value } };
    return original.call(this, request, ...rest);
  };
  try {
    const require = createRequire(import.meta.url);
    delete require.cache[require.resolve('../gui-experimental.cjs')];
    return require('../gui-experimental.cjs');
  } finally { Module._load = original; }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const rules = [
  { name: 'must', title: 'Mandatory', optional: false },
  { name: 'my_rule-2', title: 'Optional', optional: true },
];

function harness(gui, clients) {
  const pills = new Map();
  let current;
  const cleanup = gui.default.setup({
    t: (key) => key,
    add: (_, value) => { pills.set(value.id, value); },
    sessions: { current: () => current },
    servers: { get: (id) => clients[id] },
    signal: new AbortController().signal,
    options: { router: { baseURL: 'https://router.example' } },
  });
  return {
    show(session, id = 'vorgaben') { current = session; return pills.get(id).show({ session }); },
    cleanup,
  };
}

function session(id, directory = '/work') {
  return { key: id, visit: 1, server: { id }, directory, location: { directory } };
}

function server(gui, initial = { rules, disabled: ['must'] }) {
  const calls = [];
  let value = initial;
  const rpc = {
    list: async (input, options) => { calls.push(['list', input, options]); return value; },
    setDisabled: async (input, options) => {
      calls.push(['setDisabled', input, options]);
      value = { ...value, disabled: input.disabled ? [input.name, 'must'] : ['must'] };
      return value;
    },
  };
  return { connected: true, compatible: true, client: { rpc: (contract) => {
    assert.equal(contract, gui.RulesRpc);
    return rpc;
  } }, calls, rpc };
}

test('local and remote sessions use their own authoritative RPC and toggle only optional API names', async () => {
  const gui = loadGui();
  const local = server(gui);
  const remote = server(gui, { rules: [{ name: 'remote_rule', title: 'Remote', optional: true }], disabled: [] });
  const ui = harness(gui, { sidecar: local, ssh: remote });
  const here = session('sidecar');
  try {
    assert.equal(ui.show(here).rows[0].id, 'loading');
    await flush();
    let view = ui.show(here);
    assert.equal(view.rows.find((row) => row.id === 'must').detail, 'tier.mandatory');
    assert.equal(view.rows.find((row) => row.id === 'must').run, undefined);
    assert.equal(view.rows.find((row) => row.id === 'my_rule-2').detail, 'tier.optional.on');
    view.rows.find((row) => row.id === 'my_rule-2').run();
    await flush();
    assert.deepEqual(local.calls[1][1], { name: 'my_rule-2', disabled: true });
    assert.deepEqual(local.calls[1][2].location, { directory: '/work' });
    view = ui.show(here);
    assert.equal(view.rows.find((row) => row.id === 'my_rule-2').detail, 'tier.optional.off');
    assert.equal(view.label, 'pill (1)');
    const other = session('ssh', '/remote');
    assert.equal(ui.show(other).rows[0].id, 'loading');
    await flush();
    view = ui.show(other);
    assert.deepEqual(view.rows.map((row) => row.id), ['remote_rule']);
    view.rows[0].run();
    await flush();
    assert.deepEqual(remote.calls[1][1], { name: 'remote_rule', disabled: true });
    assert.deepEqual(remote.calls[1][2].location, { directory: '/remote' });
  } finally { ui.cleanup(); }
});

test('the read-only Cursor pill ignores replies from the previous session', async () => {
  const gui = loadGui();
  let finish;
  const calls = [];
  const ui = harness(gui, { ssh: { client: { rpc: (contract) => {
    assert.equal(contract.id, 'cubeone-vorgaben.cursor');
    assert.deepEqual(Object.keys(contract.methods), ['list']);
    return { list: ({ sessionID }, { location }) => {
      calls.push([sessionID, location]);
      return sessionID === 'first' ? new Promise((resolve) => { finish = resolve; })
        : Promise.resolve([{ name: 'second.mdc', alwaysApply: true }]);
    } };
  } } } });
  const first = { ...session('ssh', '/first'), id: 'first' };
  const second = { ...session('ssh', '/second'), id: 'second' };
  try {
    assert.equal(ui.show(first, 'cursor-rules'), undefined);
    assert.equal(ui.show(second, 'cursor-rules'), undefined);
    await flush();
    finish([{ name: 'first.mdc', alwaysApply: false }]);
    await flush();
    assert.deepEqual(ui.show(second, 'cursor-rules').rows, [
      { id: 'second.mdc', label: 'second.mdc', icon: 'lock', detail: 'cursor.scoped' },
    ]);
    assert.deepEqual(calls, [['first', { directory: '/first' }], ['second', { directory: '/second' }]]);
  } finally { ui.cleanup(); }
});

test('Cursor rows distinguish always rules and show bounded, safe globs', async () => {
  const gui = loadGui();
  const current = { ...session('ssh'), id: 'cursor-display' };
  let pill;
  const entries = [
    { name: 'always.mdc', alwaysApply: true },
    { name: 'scoped.mdc', alwaysApply: false, globs: ['src/**/*.js', 'tests/*.js'] },
    { name: 'long.mdc', alwaysApply: false, globs: ['x'.repeat(200)] },
    { name: 'unsafe.mdc', alwaysApply: false, globs: ['bad\npattern'] },
    { name: 'missing.mdc', alwaysApply: false },
  ];
  const server = { client: { rpc: () => ({ list: async () => entries }) } };
  const cleanup = gui.default.setup({
    options: { router: true }, t: (key) => key,
    add: (_, value) => { if (value.id === 'cursor-rules') pill = value; },
    sessions: { current: () => current }, servers: { get: () => server },
  });
  try {
    pill.show({ session: current });
    await flush();
    const rows = pill.show({ session: current }).rows;
    assert.equal(rows.find((row) => row.id === 'always.mdc').detail, 'cursor.scoped');
    assert.equal(rows.find((row) => row.id === 'scoped.mdc').detail, 'src/**/*.js, tests/*.js');
    assert.equal(rows.find((row) => row.id === 'long.mdc').detail.length, 161);
    assert.equal(rows.find((row) => row.id === 'missing.mdc').detail, 'cursor.scoped.unknown');
    assert.equal(rows.some((row) => row.id === 'unsafe.mdc'), false);
  } finally { cleanup(); }
});

test('Cursor rules retry the legacy request shape when optional glob capability is absent', async () => {
  const gui = loadGui();
  const current = { ...session('ssh'), id: 'cursor-legacy' };
  const inputs = [];
  let pill;
  const server = { client: { rpc: () => ({ list: async (input) => {
    inputs.push(input);
    if ('globs' in input) throw new Error('unsupported field');
    return [{ name: 'legacy.mdc', alwaysApply: false }];
  } }) } };
  const cleanup = gui.default.setup({
    options: { router: true }, t: (key) => key,
    add: (_, value) => { if (value.id === 'cursor-rules') pill = value; },
    sessions: { current: () => current }, servers: { get: () => server },
  });
  try {
    pill.show({ session: current });
    await flush();
    assert.equal(pill.show({ session: current }).rows[0].detail, 'cursor.scoped.unknown');
    assert.deepEqual(inputs, [
      { sessionID: 'cursor-legacy', globs: true }, { sessionID: 'cursor-legacy' },
    ]);
  } finally { cleanup(); }
});

test('empty, malformed, failed and disconnected snapshots are distinguishable', async () => {
  const gui = loadGui();
  const remote = server(gui, { rules: [], disabled: [] });
  const ui = harness(gui, { ssh: remote });
  const here = session('ssh');
  try {
    ui.show(here); await flush();
    assert.equal(ui.show(here).rows[0].id, 'none');
    remote.rpc.list = async () => ({ rules: [{ name: '../invalid', title: 'bad', optional: true }], disabled: [] });
    const other = session('ssh', '/other');
    ui.show(other); await flush();
    assert.equal(ui.show(other).rows[0].id, 'failed');
    remote.connected = false;
    assert.equal(ui.show(other).rows[0].id, 'failed');
    remote.connected = true;
    remote.rpc.list = async () => { throw new Error('private information'); };
    ui.show(session('ssh', '/third')); await flush();
    assert.equal(ui.show(session('ssh', '/third')).rows[0].id, 'failed');
  } finally { ui.cleanup(); }
});

test('stale responses and old buttons cannot modify a different session', async () => {
  const gui = loadGui();
  const local = server(gui);
  const remote = server(gui, { rules: [{ name: 'other', title: 'Other', optional: true }], disabled: [] });
  let resolve;
  remote.rpc.list = () => new Promise((done) => { resolve = done; });
  const ui = harness(gui, { sidecar: local, ssh: remote });
  const here = session('sidecar');
  const there = session('ssh');
  try {
    ui.show(here); await flush();
    const oldButton = ui.show(here).rows.find((row) => row.id === 'my_rule-2').run;
    ui.show(there); await flush();
    oldButton(); await flush();
    assert.equal(local.calls.length, 1);
    ui.show(here); await flush();
    resolve({ rules: [{ name: 'other', title: 'Other', optional: true }], disabled: [] });
    await flush();
    assert.deepEqual(ui.show(here).rows.map((row) => row.id), ['must', 'my_rule-2']);
  } finally { ui.cleanup(); }
});

test('a background composer cannot replace or cancel the active composer request', async () => {
  const gui = loadGui();
  const local = server(gui);
  const remote = server(gui);
  let resolve;
  local.rpc.list = () => new Promise((done) => { resolve = done; });
  const here = session('sidecar');
  const there = session('ssh', '/remote');
  let current = here;
  let pill;
  const cleanup = gui.default.setup({
    options: { router: true }, t: (key) => key, add: (_, value) => { pill = value; },
    sessions: { current: () => current }, servers: { get: (id) => ({ sidecar: local, ssh: remote })[id] },
  });
  try {
    assert.equal(pill.show({ session: here }).rows[0].id, 'loading');
    await flush();
    assert.equal(pill.show({ session: there }), undefined);
    resolve({ rules, disabled: [] });
    await flush();
    assert.deepEqual(pill.show({ session: here }).rows.map((row) => row.id), ['must', 'my_rule-2']);
    assert.equal(remote.calls.length, 0);
    current = there;
    assert.equal(pill.show({ session: here }), undefined);
    assert.equal(pill.show({ session: there }).rows[0].id, 'loading');
    await flush();
    assert.equal(pill.show({ session: there }).rows[0].id, 'must');
    assert.equal(pill.show({ session: here }), undefined);
    assert.equal(pill.show({ session: there }).rows[0].id, 'must');
  } finally { cleanup(); }
});

test('rapid switches are serialized against the last committed server snapshot', async () => {
  const gui = loadGui();
  const local = server(gui);
  const ui = harness(gui, { sidecar: local });
  const here = session('sidecar');
  try {
    ui.show(here); await flush();
    const switchRule = ui.show(here).rows.find((row) => row.id === 'my_rule-2').run;
    switchRule(); switchRule();
    await flush();
    assert.deepEqual(local.calls.slice(1).map((call) => call[1]), [
      { name: 'my_rule-2', disabled: true }, { name: 'my_rule-2', disabled: false },
    ]);
    assert.equal(ui.show(here).rows.find((row) => row.id === 'my_rule-2').detail, 'tier.optional.on');
  } finally { ui.cleanup(); }
});

test('invalid names and unexpected rule content fail closed', async () => {
  const gui = loadGui();
  for (const rule of [
    { name: 'UPPER', title: 'Bad', optional: true },
    { name: 'valid\n', title: 'Bad', optional: true },
    { name: 'x'.repeat(65), title: 'Bad', optional: true },
    { name: 'good', title: 'Bad', optional: true, markdown: 'private text' },
  ]) {
    const remote = server(gui, { rules: [rule], disabled: [] });
    const ui = harness(gui, { ssh: remote });
    const here = session('ssh');
    try {
      ui.show(here); await flush();
      assert.equal(ui.show(here).rows[0].id, 'failed');
      // Malformed snapshot data is not an RPC compatibility failure, so only one list call happens.
      assert.equal(remote.calls.length, 1);
    } finally { ui.cleanup(); }
  }
});

test('router configuration never accesses local files or IPC, even when RPC is unavailable', async () => {
  let fileAccesses = 0;
  const fs = new Proxy({}, { get() { fileAccesses += 1; throw new Error('local file access'); } });
  const gui = loadGui(fs);
  for (const router of [true, null, {}, { baseURL: 'https://router.example' }]) {
    let pill;
    let ipcCalls = 0;
    let registrations = 0;
    const options = { router };
    for (const key of ['dirs', 'rulesMandatory', 'rulesOptional', 'disabledFile']) {
      Object.defineProperty(options, key, { get() { throw new Error('local path access'); } });
    }
    gui.default.main({ options, provide: () => { registrations += 1; } });
    const current = session('sidecar');
    const peer = server(gui);
    peer.rpc.list = async () => { throw new Error('RPC unavailable'); };
    const cleanup = gui.default.setup({
      options, t: (key) => key, add: (_, value) => { pill = value; },
      main: () => { ipcCalls += 1; throw new Error('legacy IPC'); },
      sessions: { current: () => current }, servers: { get: () => peer },
    });
    try {
      pill.show({ session: current }); await flush();
      assert.equal(pill.show({ session: current }).rows[0].id, 'failed');
      pill.show({ session: current }).rows[0].run(); await flush();
      assert.equal(pill.show({ session: current }).rows[0].id, 'failed');
      assert.equal(registrations, 0);
      assert.equal(ipcCalls, 0);
      assert.equal(fileAccesses, 0);
    } finally { cleanup(); }
  }
});

test('a remote without router RPC fails closed without local IPC or shell writes', async () => {
  let fileAccesses = 0;
  let ipcCalls = 0;
  let shellCalls = 0;
  const gui = loadGui(new Proxy({}, { get() { fileAccesses += 1; throw new Error('local file access'); } }));
  const current = session('ssh', '/remote');
  const peer = { connected: true, compatible: true, client: {
    shell: { create: () => { shellCalls += 1; }, get: () => { shellCalls += 1; } },
    rpc: () => ({ list: async () => { throw new Error('RPC unavailable'); } }),
  } };
  let pill;
  const cleanup = gui.default.setup({
    options: { router: true }, t: (key) => key, add: (_, value) => { pill = value; },
    main: () => { ipcCalls += 1; throw new Error('legacy IPC'); },
    sessions: { current: () => current }, servers: { get: () => peer },
  });
  try {
    pill.show({ session: current }); await flush();
    const view = pill.show({ session: current });
    assert.equal(view.rows[0].id, 'failed');
    assert.equal(view.rows[0].tone, 'danger');
    assert.equal(ipcCalls, 0);
    assert.equal(fileAccesses, 0);
    assert.equal(shellCalls, 0);
  } finally { cleanup(); }
});

test('set failure shows unavailable without local rollback or sending rule text', async () => {
  const gui = loadGui();
  const local = server(gui);
  local.rpc.setDisabled = async () => { throw new Error('secret'); };
  const ui = harness(gui, { sidecar: local });
  const here = session('sidecar');
  try {
    ui.show(here); await flush();
    ui.show(here).rows.find((row) => row.id === 'my_rule-2').run();
    await flush();
    assert.equal(ui.show(here).rows[0].id, 'failed');
  } finally { ui.cleanup(); }
});
