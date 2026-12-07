const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const provider = 'cubeone-router';
const model = 'cubeone/auto-eu';
const models = ['cubeone/auto-eu', 'cubeone/architect', 'cubeone/developer', 'cubeone/explore',
  'cubeone/general', 'cubeone/quick', 'cubeone/researcher', 'cubeone/reviewer'];
const plugin = 'C:/ProgramData/opencode/cubeone/plugins/cubeone-router';
const vorgaben = 'C:/ProgramData/opencode/cubeone/plugins/cubeone-vorgaben';
const parse = (text) => JSON.parse(text.replace(/^\/\/[^\r\n]*\r?\n/gm, ''));
const snapshot = parse(fs.readFileSync(path.join(root, 'managed/opencode.jsonc'), 'utf8'));

const check = (config) => {
  const entry = config.providers[provider];
  assert.deepEqual(Object.keys(entry.models), models);
  const { models: entryModels, ...provider0 } = entry;
  assert.deepEqual(provider0, {
    name: 'cube one Router',
    package: '@opencode/ai/providers/openai-compatible',
    env: ['MODEL_ROUTER_KEY'],
    settings: { baseURL: 'https://router.cubeone.de/v1', headerTimeout: 130000, chunkTimeout: 130000 },
  });
  for (const id of models) {
    assert.deepEqual(entryModels[id].modalities, { input: ['text', 'image', 'pdf'], output: ['text'] }, id);
    assert.equal(entryModels[id].capabilities.tools, true, id);
  }
  for (const action of ['provider.use', 'integration.use']) {
    const relevant = config.policies.filter((policy) => policy.action === action
      && ['*', provider].includes(policy.resource));
    assert.deepEqual(relevant, [
      { action, resource: '*', effect: 'deny' },
      { action, resource: provider, effect: 'allow' },
    ]);
  }
  const pluginRules = config.policies.filter((policy) => policy.action === 'plugin.use');
  assert.ok(pluginRules.some((policy) => policy.resource === 'C:/ProgramData/opencode/cubeone/plugins/*'
    && policy.effect === 'allow'));
  assert.equal(config.plugins.filter((item) => item.package === plugin).length, 1);
  const options = config.plugins.find((item) => item.package === vorgaben).options;
  assert.deepEqual(options.models[provider], models);
  assert.deepEqual(options.dirs, ['C:/ProgramData/opencode/vorgaben', '~/.config/opencode/vorgaben']);
  assert.equal(options.gate, true);
  assert.equal(options.rulesMandatory, 'C:/ProgramData/opencode/rules');
  assert.equal(options.rulesOptional, '~/.config/opencode/rules/optional');
  assert.equal(options.disabledFile, '~/.config/opencode/vorgaben-deaktiviert.json');
  assert.deepEqual(config.instructions, ['C:/ProgramData/opencode/rules/*.md']);
  assert.equal(config.model, 'cubeone-router/cubeone/auto-eu');
  const defaults = { orchestrator: 'cubeone/architect', build: 'cubeone/auto-eu', ask: 'cubeone/researcher', plan: 'cubeone/architect' };
  for (const [agent, id] of Object.entries(defaults)) {
    assert.deepEqual(config.agents[agent].model, { providerID: provider, model: id }, agent);
    assert.equal(config.agents[agent].system.replace(/\r\n/g, '\n'), fs.readFileSync(path.join(root, 'agents', `${agent}.md`), 'utf8').replace(/\r\n/g, '\n').trim(), agent);
  }
  assert.equal(config.plugins.filter((item) => item.package
    === 'C:/ProgramData/opencode/cubeone/plugins/cubeone-auto-pin').length, 0);
};

test('managed snapshot registers the external router without replacing the legacy configuration', () => {
  check(snapshot);
});

test('offline generator emits the same router configuration independently of the OpenRouter Auto catalog', () => {
  const pwsh = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
  assert.equal(pwsh.status, 0, 'PowerShell 7 is required for the generator test');
  const approvedTemp = path.join(os.tmpdir(), 'opencode');
  const dir = fs.mkdtempSync(path.join(fs.existsSync(approvedTemp) ? approvedTemp : os.tmpdir(), 'router-config-'));
  try {
    const alias = '~anthropic/claude-sonnet-latest';
    const slug = 'anthropic/claude-sonnet-5.5';
    const entry = (id) => ({
      id, name: `Vendor: ${id}`, context_length: 262144,
      architecture: { input_modalities: ['text', 'image', 'file'] },
      supported_parameters: ['tools'], top_provider: { max_completion_tokens: 16384 },
      pricing: { prompt: '0.000001', completion: '0.000002' },
    });
    fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ data: [
      { ...entry(alias), alias_target: { slug } }, entry(slug),
    ] }));
    fs.writeFileSync(path.join(dir, 'zdr.json'), JSON.stringify({ data: [{
      model_id: slug, tag: 'vendor/eu', safety_retention: false, supported_parameters: ['tools'],
      pricing: { prompt: '0.000001', completion: '0.000002' },
    }] }));
    const output = path.join(dir, 'managed.jsonc');
    const result = spawnSync('pwsh', [
      '-NoProfile', '-NonInteractive', '-File', path.join(root, 'Update-OpenCodeModels.ps1'),
      '-OutFile', output, '-CatalogFile', path.join(dir, 'catalog.json'),
      '-ZdrEndpointsFile', path.join(dir, 'zdr.json'),
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, `Generator failed: ${result.stderr}`);
    const generated = parse(fs.readFileSync(output, 'utf8'));
    check(generated);
    assert.deepEqual(generated.providers[provider], snapshot.providers[provider]);
    assert.deepEqual(generated.plugins.find((item) => item.package === plugin),
      snapshot.plugins.find((item) => item.package === plugin));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
