const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

// The generator runs on synthetic files; no network, API key or installed configuration is used.
const root = path.resolve(__dirname, '..');
const generator = path.join(root, 'Update-OpenCodeModels.ps1');
const stripComments = (text) => text.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('//')).join('\n');
const managedPath = path.join(root, 'managed/opencode.jsonc');
const managed = JSON.parse(stripComments(fs.readFileSync(managedPath, 'utf8')));
const memory = JSON.parse(stripComments(fs.readFileSync(path.join(root, 'user/opencode-mem.jsonc'), 'utf8')));
const pwsh = spawnSync('pwsh', ['-NoProfile', '-Version'], { encoding: 'utf8' });
const skip = pwsh.status === 0 ? false : 'pwsh is not available';
const ROUTER = 'cubeone-router';
const AUTO = 'cubeone/auto-eu';
const SEARCH_ALIAS = '~openai/gpt-luna-latest';
const SEARCH_MODEL = 'openai/gpt-6-luna';
const US_ALIAS = '~openai/gpt-sol-latest';
const US_MODEL = 'openai/gpt-6.1-sol';
const SONNET_ALIAS = '~anthropic/claude-sonnet-latest';
const SONNET = 'anthropic/claude-sonnet-5.5';
const SALE_MODEL = 'tencent/hy4';
const SENTINEL = '// sentinel: a failed run must leave this file alone\n';
const ROLES = ['orchestrator', 'architect', 'researcher', 'developer', 'quick', 'reviewer'];
const BUILTIN_SUBAGENTS = ['explore', 'general'];
const pluginNamed = (config, name) => config.plugins.find((plugin) => (plugin.package ?? plugin).endsWith?.(`/${name}`));

function catalogEntry(id, inputs, extra = {}) {
  return {
    id, name: `Vendor: ${id}`, context_length: 262144,
    architecture: { input_modalities: inputs }, supported_parameters: ['tools', 'reasoning'],
    top_provider: { max_completion_tokens: 16384 }, pricing: { prompt: '0.000001', completion: '0.000002' },
    ...extra,
  };
}

function endpoint(model, tag, extra = {}) {
  return {
    model_id: model, tag, safety_retention: false, supported_parameters: ['tools', 'temperature'],
    pricing: { prompt: '0.000001', completion: '0.000002', discount: 0 }, ...extra,
  };
}

function fixture() {
  const inputs = ['text', 'image', 'file'];
  return {
    catalog: [
      catalogEntry(SEARCH_ALIAS, inputs, { alias_target: { slug: SEARCH_MODEL } }),
      catalogEntry(SEARCH_MODEL, inputs),
      catalogEntry(US_ALIAS, inputs, { alias_target: { slug: US_MODEL } }),
      catalogEntry(US_MODEL, inputs),
      catalogEntry(SONNET_ALIAS, inputs, { alias_target: { slug: SONNET } }),
      catalogEntry(SONNET, inputs),
      catalogEntry(SALE_MODEL, ['text', 'image']),
    ],
    endpoints: [endpoint(SEARCH_MODEL, 'azure/eu', { native_tools: { 'openrouter:web_search': true } }),
      endpoint(US_MODEL, 'vendor/us'), endpoint(SONNET, 'amazon-bedrock/eu-west-1'),
      endpoint(SALE_MODEL, 'vendor/us')],
  };
}

function run(data, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubeone-auto-roles-'));
  try {
    const catalog = path.join(dir, 'catalog.json');
    const endpoints = path.join(dir, 'zdr.json');
    const out = path.join(dir, 'managed.jsonc');
    fs.writeFileSync(catalog, JSON.stringify({ data: data.catalog }));
    fs.writeFileSync(endpoints, JSON.stringify({ data: data.endpoints }));
    fs.writeFileSync(out, SENTINEL);
    let script = generator;
    if (options.nonAlias) {
      script = path.join(dir, 'Update-OpenCodeModels.ps1');
      const source = fs.readFileSync(generator, 'utf8').replace(/\r\n/g, '\n')
        .replace("$CuratedModels = @(\n", "$CuratedModels = @(\n    'vendor/concrete'\n");
      fs.writeFileSync(script, source);
      fs.cpSync(path.join(root, 'agents'), path.join(dir, 'agents'), { recursive: true });
    }
    const args = ['-NoProfile', '-NonInteractive', '-File', script, '-OutFile', out,
      '-CatalogFile', catalog, '-ZdrEndpointsFile', endpoints];
    if (data.euEndpoints) {
      const euFile = path.join(dir, 'eu-zdr.json');
      fs.writeFileSync(euFile, JSON.stringify({ data: data.euEndpoints }));
      args.push('-EuZdrEndpointsFile', euFile);
    }
    const result = spawnSync('pwsh', args, { encoding: 'utf8' });
    const text = fs.readFileSync(out, 'utf8');
    return { status: result.status, output: `${result.stdout}\n${result.stderr}`, untouched: text === SENTINEL,
      config: result.status === 0 ? JSON.parse(stripComments(text)) : undefined };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertRoles(config) {
  assert.equal(config.model, `${ROUTER}/${AUTO}`);
  const defaults = { orchestrator: 'cubeone/architect', build: AUTO, plan: 'cubeone/architect', ask: 'cubeone/researcher' };
  for (const name of [...ROLES, ...BUILTIN_SUBAGENTS, 'build', 'plan', 'ask']) {
    assert.deepEqual(config.agents[name].model, {
      providerID: ROUTER,
      model: defaults[name] ?? `cubeone/${name}`,
    }, name);
  }
  for (const name of BUILTIN_SUBAGENTS) {
    assert.deepEqual(Object.keys(config.agents[name]), ['model'], name);
  }
}

function assertRouter(config) {
  assert.equal(Object.keys(config.providers)[0], ROUTER);
  const provider = config.providers[ROUTER];
  assert.equal(provider.name, 'cube one Router');
  assert.equal(provider.package, '@opencode/ai/providers/openai-compatible');
  assert.deepEqual(provider.env, ['MODEL_ROUTER_KEY']);
  assert.deepEqual(provider.settings, { baseURL: 'https://router.cubeone.de/v1', headerTimeout: 130000,
    chunkTimeout: 130000 });
  assert.deepEqual(provider.models[AUTO], {
    name: 'Auto (ZDR, EU)', modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
    capabilities: { tools: true, input: ['text', 'image', 'pdf'], output: ['text'] },
    limit: { context: 1000000, output: 32000 },
  });
  for (const action of ['provider.use', 'integration.use']) {
    assert.ok(config.policies.some((rule) => rule.action === action && rule.resource === ROUTER && rule.effect === 'allow'));
  }
  assert.ok(pluginNamed(config, 'cubeone-router'));
  assert.equal(pluginNamed(config, 'cubeone-auto-pin'), undefined);
  const curated = pluginNamed(config, 'cubeone-vorgaben').options.models;
  const roleModels = [...ROLES.filter((role) => role !== 'orchestrator'), ...BUILTIN_SUBAGENTS].map((name) => `cubeone/${name}`);
  assert.deepEqual(Object.keys(provider.models).sort(), [AUTO, ...roleModels].sort());
  assert.deepEqual(curated[ROUTER], Object.keys(provider.models));
  for (const key of roleModels) {
    const name = key.slice('cubeone/'.length);
    assert.equal(provider.models[key].name, `${name[0].toUpperCase()}${name.slice(1)} (ZDR, EU)`);
    assert.deepEqual({ ...provider.models[key], name: undefined }, { ...provider.models[AUTO], name: undefined });
  }
  assert.deepEqual(curated['openrouter-zdr'], Object.keys(config.providers['openrouter-zdr'].models));
  assert.deepEqual(curated['openrouter-zdr-sale'], Object.keys(config.providers['openrouter-zdr-sale'].models));
}

test('managed root, roles, router shape, policies and plugins', () => {
  assertRoles(managed);
  assertRouter(managed);
  assert.deepEqual(Object.keys(managed.agents).sort(), [...ROLES, ...BUILTIN_SUBAGENTS, 'ask', 'build', 'plan'].sort());
  const packages = managed.plugins.map((plugin) => plugin.package ?? plugin);
  assert.equal(packages[packages.indexOf('opencode-mem@2.39.0') + 1], 'C:/ProgramData/opencode/cubeone/plugins/cubeone-router');
  assert.equal(packages[packages.indexOf('C:/ProgramData/opencode/cubeone/plugins/cubeone-router') + 1],
    'C:/ProgramData/opencode/cubeone/plugins/cubeone-sale');
});

test('managed EU aliases are pinned, SALE retains the global host and variants', () => {
  const eu = managed.providers['openrouter-zdr'];
  assert.equal(eu.name, 'OpenRouter (ZDR, EU)');
  assert.equal(eu.settings.baseURL, 'https://eu.openrouter.ai/api/v1');
  assert.deepEqual(eu.body.provider, { zdr: true, data_collection: 'deny' });
  assert.ok(Object.keys(eu.models).length > 0);
  for (const [id, model] of Object.entries(eu.models)) {
    assert.ok(id.startsWith('~') && id.endsWith('-latest'), id);
    assert.ok(model.body.provider.only.length > 0, id);
    assert.ok(model.body.provider.only.every((tag) => /(^|[/-])eu($|[/-])|eu-west|eu-central|eu-north|(^|[/-])europe($|[/-])/.test(tag)), id);
    assert.equal(model.body.provider.allow_fallbacks, false);
  }
  const sale = managed.providers['openrouter-zdr-sale'];
  assert.equal(sale.name, 'OpenRouter (ZDR, SALE)');
  assert.equal(sale.settings.baseURL, 'https://openrouter.ai/api/v1');
  assert.deepEqual(sale.models['openrouter/auto'].variants.map((variant) => variant.id), ['balanced', 'cost', 'intelligence']);
});

test('managed output is CRLF UTF-8 without BOM and has the generated header', () => {
  const bytes = fs.readFileSync(managedPath);
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = bytes.toString('utf8');
  assert.doesNotMatch(text, /(?<!\r)\n/);
  assert.match(text, /Auto \(ZDR, SALE\) follows the discounted models/);
  assert.match(text, /Auto \(ZDR, EU\) is the cube one router/);
});

test('managed prompts match agent files and do not describe role variants', () => {
  const lf = (text) => text.replace(/\r\n/g, '\n');
  for (const name of [...ROLES, 'ask']) {
    assert.equal(lf(managed.agents[name].system), lf(fs.readFileSync(path.join(root, 'agents', `${name}.md`), 'utf8')).trim(), name);
  }
  const prompt = managed.agents.orchestrator.system;
  for (const name of ROLES.filter((role) => role !== 'orchestrator')) {
    assert.ok(prompt.includes(`- \`${name}\``), name);
  }
  assert.doesNotMatch(prompt, /variant (Intelligence|Cost|Balanced)|cost tier/i);
});

test('memory seed uses the router without a variant', () => {
  assert.equal(memory.opencodeProvider, ROUTER);
  assert.equal(memory.opencodeModel, AUTO);
  assert.equal(memory.opencodeVariant, undefined);
});

test('managed web search and dictation use the EU endpoint', () => {
  assert.deepEqual(managed.websearch, { provider: 'cubeone-zdr' });
  const stt = pluginNamed(managed, 'cubeone-stt');
  assert.deepEqual(stt.options, { endpoint: 'https://eu.openrouter.ai/api/v1', model: 'mistralai/voxtral-mini-transcribe-3-0',
    search: true, search_model: SEARCH_ALIAS, search_endpoint: 'azure/eu' });
});

test('generator emits router and only EU-pinned aliases, skipping non-EU and concrete ids', { skip }, () => {
  const data = fixture();
  data.catalog.push(catalogEntry('vendor/concrete', ['text']));
  data.endpoints.push(endpoint('vendor/concrete', 'vendor/eu'));
  const result = run(data, { nonAlias: true });
  assert.equal(result.status, 0, result.output);
  assertRoles(result.config);
  assertRouter(result.config);
  const models = result.config.providers['openrouter-zdr'].models;
  assert.deepEqual(Object.keys(models), [SONNET_ALIAS, SEARCH_ALIAS]);
  assert.deepEqual(models[SONNET_ALIAS].body.provider.only, ['amazon-bedrock/eu-west-1']);
  assert.deepEqual(models[SEARCH_ALIAS].body.provider.only, ['azure/eu']);
  assert.ok(result.output.includes(`${US_ALIAS} (${US_MODEL}) has no strict ZDR EU endpoint`));
  assert.ok(result.output.includes('vendor/concrete is not a latest alias and was skipped'));
});

test('separate EU endpoints drive aliases and search while global endpoints drive SALE', { skip }, () => {
  const data = fixture();
  data.euEndpoints = data.endpoints.filter((entry) => entry.model_id !== SALE_MODEL);
  data.endpoints = [endpoint(SALE_MODEL, 'vendor/us'), endpoint(SEARCH_MODEL, 'azure')];
  const result = run(data);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.config.providers['openrouter-zdr'].models[SEARCH_ALIAS].body.provider.only, ['azure/eu']);
  assert.deepEqual(result.config.websearch, { provider: 'cubeone-zdr' });
  const sale = result.config.providers['openrouter-zdr-sale'].models['openrouter/auto'];
  assert.deepEqual(sale.body.plugins[0].allowed_models, [SALE_MODEL]);
});

test('missing native EU search drops researcher without changing the router', { skip }, () => {
  const data = fixture();
  data.euEndpoints = data.endpoints.map((entry) => ({ ...entry, native_tools: undefined }));
  const result = run(data);
  assert.equal(result.status, 0, result.output);
  assert.equal(result.config.agents.researcher, undefined);
  assert.equal(result.config.websearch, false);
  assert.deepEqual(result.config.agents.developer.model, { providerID: ROUTER, model: 'cubeone/developer' });
  assert.ok(!result.config.agents.orchestrator.permissions.some((rule) => rule.resource === 'researcher'));
});

test('missing search alias drops researcher even when another EU model is available', { skip }, () => {
  const data = fixture();
  data.catalog = data.catalog.filter((model) => model.id !== SEARCH_ALIAS);
  const result = run(data);
  assert.equal(result.status, 0, result.output);
  assert.equal(result.config.agents.researcher, undefined);
  assert.equal(result.config.websearch, false);
});

test('EU pins prefer full precision and price only the permitted endpoints', { skip }, () => {
  const data = fixture();
  data.endpoints.push(endpoint(SONNET, 'vendor/eu/fp8', {
    pricing: { prompt: '0.0000001', completion: '0.0000001' },
  }));
  data.endpoints.push(endpoint(SONNET, 'vendor/eu', {
    safety_retention: true, pricing: { prompt: '0.0000001', completion: '0.0000001' },
  }));
  const result = run(data);
  assert.equal(result.status, 0, result.output);
  const model = result.config.providers['openrouter-zdr'].models[SONNET_ALIAS];
  assert.deepEqual(model.body.provider.only, ['amazon-bedrock/eu-west-1']);
  assert.deepEqual(model.cost, { input: 1, output: 2 });
});

test('an empty EU list fails closed even when the global list contains EU endpoints', { skip }, () => {
  const data = fixture();
  data.euEndpoints = [];
  const result = run(data);
  assert.notEqual(result.status, 0);
  assert.ok(result.untouched);
});

for (const [name, change] of [
  ['no EU endpoint', (data) => { data.endpoints = data.endpoints.map((entry) => ({ ...entry, tag: 'vendor/us' })); }],
  ['all EU endpoints keep safety retention', (data) => { data.endpoints = data.endpoints.map((entry) => ({ ...entry, safety_retention: true })); }],
  ['all EU endpoints lack tools', (data) => { data.endpoints = data.endpoints.map((entry) => ({ ...entry, supported_parameters: [] })); }],
]) {
  test(`generator fails closed without writing when ${name}`, { skip }, () => {
    const data = fixture();
    change(data);
    const result = run(data);
    assert.notEqual(result.status, 0);
    assert.ok(result.untouched);
    assert.ok(result.output.includes('No curated EU model could be built'), result.output);
  });
}
