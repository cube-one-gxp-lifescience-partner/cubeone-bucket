const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../bucket/openwhispr.json'), 'utf8'));
const start = manifest.post_install.indexOf("$defaultsSource = @'") + 1;
const end = manifest.post_install.indexOf("'@", start);
assert.ok(start > 0 && end > start);
const source = manifest.post_install.slice(start, end).join('\n');
const unpack = (archive) => {
  const bodyOffset = 8 + archive.readUInt32LE(4);
  const header = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)));
  const entry = header.files['preload.js'];
  return { header, text: archive.subarray(bodyOffset + Number(entry.offset), bodyOffset + Number(entry.offset) + entry.size).toString() };
};
const fixture = (seedPrefix = '') => {
  const preload = Buffer.from(seedPrefix + 'globalThis.originalPreloadRan = true;');
  const header = { files: { 'preload.js': { offset: '0', size: preload.length, integrity: { algorithm: 'SHA256', blockSize: 16, hash: '', blocks: [] } }, 'untouched.txt': { offset: String(preload.length), size: 4 } } };
  const json = Buffer.from(JSON.stringify(header));
  const padded = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16 + padded);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + padded, 4);
  prefix.writeUInt32LE(4 + padded, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  return Buffer.concat([prefix, preload, Buffer.from('KEEP')]);
};
const patch = (archivePath) => vm.runInNewContext(source, { require, Buffer, process: { argv: ['node', 'defaults.cjs', archivePath] }, console: { log() {} } });
const withArchive = (context, callback) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openwhispr-defaults-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archivePath = path.join(directory, 'app.asar');
  fs.writeFileSync(archivePath, fixture());
  patch(archivePath);
  callback(archivePath);
};

test('fresh renderer receives current preferences before the original preload', (context) => {
  withArchive(context, (archivePath) => {
    const values = new Map();
    const localStorage = { get length() { return values.size; }, setItem(key, value) { values.set(key, value); }, getItem(key) { return values.get(key) ?? null; } };
    const renderer = { localStorage, console };
    vm.runInNewContext(unpack(fs.readFileSync(archivePath)).text, renderer);
    assert.equal(renderer.originalPreloadRan, true);
    assert.equal(values.get('transcriptionMode'), 'local');
    assert.equal(values.get('useLocalWhisper'), 'true');
    assert.equal(values.get('localTranscriptionProvider'), 'nvidia');
    assert.equal(values.get('parakeetModel'), 'orukeet-v0.1.0');
    assert.equal(values.get('dictationKey'), 'RightControl');
    assert.equal(values.get('cleanupProvider'), 'custom');
    assert.equal(values.get('cleanupModel'), '~anthropic/claude-haiku-latest');
    assert.equal(values.get('useDictationAgent'), 'false');
    assert.equal(values.get('enterpriseSetupMode'), 'manual');
    assert.equal(values.get('autoUpdatesEnabled'), 'false');
    assert.equal(values.get('onboardingCompleted'), 'true');
    assert.equal(values.get('authenticationSkipped'), 'true');
    assert.equal(values.get('skipAuth'), 'true');
    assert.ok(![...values.keys()].some((key) => /api.?key|token|secret/i.test(key)));
    const snapshot = [...values];
    vm.runInNewContext(unpack(fs.readFileSync(archivePath)).text, renderer);
    assert.deepEqual([...values], snapshot);
  });
});

test('existing profiles are migrated to the custom endpoint, other settings stay', (context) => {
  withArchive(context, (archivePath) => {
    const values = new Map([['onboardingCompleted', 'true'], ['dictationKey', 'F8'], ['cleanupProvider', 'openrouter']]);
    const localStorage = { get length() { return values.size; }, setItem(key, value) { values.set(key, value); }, getItem(key) { return values.get(key) ?? null; } };
    vm.runInNewContext(unpack(fs.readFileSync(archivePath)).text, { localStorage, console });
    assert.equal(values.get('cleanupProvider'), 'custom');
    assert.equal(values.get('cleanupProviderEndpoint'), 'https://eu.openrouter.ai/api/v1');
    assert.equal(values.get('onboardingCompleted'), 'true');
    assert.equal(values.get('dictationKey'), 'F8');
    assert.equal(values.size, 4);
  });
});

test('a profile already on the custom endpoint stays untouched', (context) => {
  withArchive(context, (archivePath) => {
    const values = new Map([['cleanupProvider', 'custom'], ['cleanupProviderEndpoint', 'https://eu.openrouter.ai/api/v1'], ['dictationKey', 'F8']]);
    const before = [...values];
    const localStorage = { get length() { return values.size; }, setItem(key, value) { values.set(key, value); }, getItem(key) { return values.get(key) ?? null; } };
    vm.runInNewContext(unpack(fs.readFileSync(archivePath)).text, { localStorage, console });
    assert.deepEqual([...values], before);
  });
});

test('archive patch preserves other files, updates integrity and is idempotent', (context) => {
  withArchive(context, (archivePath) => {
    const first = fs.readFileSync(archivePath);
    const { header, text } = unpack(first);
    const bodyOffset = 8 + first.readUInt32LE(4);
    const other = header.files['untouched.txt'];
    assert.equal(first.subarray(bodyOffset + Number(other.offset), bodyOffset + Number(other.offset) + other.size).toString(), 'KEEP');
    const integrity = header.files['preload.js'].integrity;
    assert.equal(integrity.hash, crypto.createHash('sha256').update(text).digest('hex'));
    const bytes = Buffer.from(text);
    for (let offset = 0; offset < bytes.length; offset += integrity.blockSize) {
      assert.equal(integrity.blocks[offset / integrity.blockSize], crypto.createHash('sha256').update(bytes.subarray(offset, offset + integrity.blockSize)).digest('hex'));
    }
    patch(archivePath);
    assert.deepEqual(fs.readFileSync(archivePath), first);
  });
});

test('upgrade replaces the earlier seed rather than stacking preloads', (context) => {
  withArchive(context, (archivePath) => {
    const legacy = '// cubeone-openwhispr-defaults-v1\n(() => {\n  globalThis.legacySeedRan = true;\n})();\n';
    fs.writeFileSync(archivePath, fixture(legacy));
    patch(archivePath);
    const text = unpack(fs.readFileSync(archivePath)).text;
    assert.ok(!text.includes('cubeone-openwhispr-defaults-v1'));
    const values = new Map();
    const renderer = { localStorage: { get length() { return values.size; }, setItem(key, value) { values.set(key, value); }, getItem(key) { return values.get(key) ?? null; } }, console };
    vm.runInNewContext(text, renderer);
    assert.equal(renderer.legacySeedRan, undefined);
    assert.equal(renderer.originalPreloadRan, true);
    assert.equal(values.get('onboardingCompleted'), 'true');
    const first = fs.readFileSync(archivePath);
    patch(archivePath);
    assert.deepEqual(fs.readFileSync(archivePath), first);
  });
});

test('unavailable browser storage does not break the original preload', (context) => {
  withArchive(context, (archivePath) => {
    let warned = false;
    const renderer = { console: { warn() { warned = true; } } };
    vm.runInNewContext(unpack(fs.readFileSync(archivePath)).text, renderer);
    assert.equal(warned, true);
    assert.equal(renderer.originalPreloadRan, true);
  });
});

test('every Orukeet model file is pinned by size and SHA256', () => {
  const hook = manifest.post_install.join('\n');
  const files = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt', 'bpe.vocab', 'LICENSE-WEIGHTS', 'NOTICE.md'];
  for (const name of files) {
    const line = hook.split('\n').find((text) => text.includes(`'${name}' = @{`));
    assert.ok(line, `missing pin for ${name}`);
    assert.match(line, /Size = \[int64\]\d+; Sha256 = '[0-9a-f]{64}'/);
  }
});

test('a model file with the right size but a wrong SHA256 fails the check', { skip: process.platform !== 'win32' }, (context) => {
  const { spawnSync } = require('node:child_process');
  const hook = manifest.post_install;
  const s = hook.indexOf('$expected = @{');
  const e = hook.indexOf('$ready = Test-OrukeetFiles');
  assert.ok(s > 0 && e > s);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orukeet-check-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const names = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt', 'bpe.vocab', 'LICENSE-WEIGHTS', 'NOTICE.md'];
  // Fixture files are small, so the pinned sizes are replaced by the fixture sizes.
  // That way only the SHA256 comparison can reject them.
  for (const name of names) fs.writeFileSync(path.join(directory, name), Buffer.from('not the pinned model'));
  const body = hook.slice(s, e + 1).join('\n').replace(/Size = \[int64\]\d+/g, `Size = [int64]${Buffer.byteLength('not the pinned model')}`);
  const script = path.join(directory, 'check.ps1');
  const dirPs = directory.replace(/'/g, "''");
  fs.writeFileSync(script, `$modelDir = '${dirPs}'\n${body}\nWrite-Host "READY=$ready"\n`, 'utf8');
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { encoding: 'utf8' });
  assert.match(result.stdout, /has SHA256 /);
  assert.match(result.stdout, /READY=False/);
});

test('manifest uses the application runtime and matches first-start hotkey', () => {
  const hook = manifest.post_install.join('\n');
  assert.ok(hook.includes("$env:ELECTRON_RUN_AS_NODE = '1'"));
  assert.ok(hook.includes('$env:ELECTRON_RUN_AS_NODE = $savedRunAsNode'));
  assert.ok(hook.includes('DICTATION_KEY=RightControl'));
  assert.ok(!hook.includes('$envText ='));
});

const portPatchStart = manifest.post_install.indexOf("$portPatchSource = @'") + 1;
const portPatchEnd = manifest.post_install.indexOf("'@", portPatchStart);
assert.ok(portPatchStart > 0 && portPatchEnd > portPatchStart);
const portPatchSource = manifest.post_install.slice(portPatchStart, portPatchEnd).join('\n');
// 1.11.0 shipped the statement with LF endings, 1.12.7 assigns a local with CRLF.
const PORT_BODIES = {
  '1.11.0': 'const x = 1;\n    this.port = await findAvailablePort(PORT_RANGE_START, PORT_RANGE_END);\nmodule.exports = x;\n',
  '1.12.7': 'const x = 1;\r\n\r\n    const port = await findAvailablePort(PORT_RANGE_START, PORT_RANGE_END, {\r\n      startAfter: this.takenPort,\r\n    });\r\n    stopSignal.throwIfAborted();\r\n    this.port = port;\r\nmodule.exports = x;\r\n',
};
const portFixture = (version = '1.11.0') => {
  const parakeet = Buffer.from(PORT_BODIES[version]);
  const header = {
    files: {
      src: {
        files: {
          helpers: {
            files: {
              'parakeetWsServer.js': {
                offset: '0',
                size: parakeet.length,
                integrity: { algorithm: 'SHA256', blockSize: 16, hash: '', blocks: [] },
              },
              'untouched.js': { offset: String(parakeet.length), size: 4 },
            },
          },
        },
      },
    },
  };
  const json = Buffer.from(JSON.stringify(header));
  const padded = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16 + padded);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + padded, 4);
  prefix.writeUInt32LE(4 + padded, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  return Buffer.concat([prefix, parakeet, Buffer.from('KEEP')]);
};
const readEntry = (archivePath, name) => {
  const archive = fs.readFileSync(archivePath);
  const bodyOffset = 8 + archive.readUInt32LE(4);
  const header = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)));
  const files = header.files.src.files.helpers.files;
  const entry = files[name];
  const start = bodyOffset + Number(entry.offset);
  return { archive, header, entry, text: archive.subarray(start, start + entry.size).toString() };
};
const portPatch = (archivePath) =>
  vm.runInNewContext(portPatchSource, {
    require,
    Buffer,
    process: { argv: ['node', 'port-patch.cjs', archivePath] },
    console: { log() {} },
  });

test('the port patch replaces the fixed range with an OS-assigned port', (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openwhispr-port-patch-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archivePath = path.join(directory, 'app.asar');
  fs.writeFileSync(archivePath, portFixture());
  portPatch(archivePath);
  const { header, text } = readEntry(archivePath, 'parakeetWsServer.js');
  assert.ok(!text.includes('findAvailablePort(PORT_RANGE_START'));
  assert.ok(text.includes('server.listen({ port: 0, host: "0.0.0.0" }'));
  // The patched content was appended and the header points at it.
  const bodyOffset = 8 + fs.readFileSync(archivePath).readUInt32LE(4);
  assert.equal(Number(header.files.src.files.helpers.files['parakeetWsServer.js'].offset) + bodyOffset,
    fs.readFileSync(archivePath).length - text.length);
  const integrity = header.files.src.files.helpers.files['parakeetWsServer.js'].integrity;
  assert.equal(integrity.hash, crypto.createHash('sha256').update(text).digest('hex'));
  const other = readEntry(archivePath, 'untouched.js');
  assert.equal(other.text, 'KEEP');
  // Running the patch again changes nothing.
  const before = fs.readFileSync(archivePath);
  portPatch(archivePath);
  assert.deepEqual(fs.readFileSync(archivePath), before);
});

test('the port patch handles the 1.12.7 CRLF layout and keeps the downstream assignment', (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openwhispr-port-patch-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archivePath = path.join(directory, 'app.asar');
  fs.writeFileSync(archivePath, portFixture('1.12.7'));
  portPatch(archivePath);
  const { text } = readEntry(archivePath, 'parakeetWsServer.js');
  assert.ok(!text.includes('findAvailablePort(PORT_RANGE_START'));
  assert.ok(text.includes('const port = await new Promise((resolve, reject) =>'));
  assert.ok(text.includes('server.listen({ port: 0, host: "0.0.0.0" }'));
  // `this.port = port;` after the replaced call must survive unchanged.
  assert.ok(text.includes('stopSignal.throwIfAborted();\n    this.port = port;'));
  const before = fs.readFileSync(archivePath);
  portPatch(archivePath);
  assert.deepEqual(fs.readFileSync(archivePath), before);
});

test('the port patch refuses an unexpected parakeet layout', (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openwhispr-port-patch-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archivePath = path.join(directory, 'app.asar');
  const archive = portFixture();
  // Drop the statement the patch expects; the patched code must never be guessed at.
  const bodyOffset = 8 + archive.readUInt32LE(4);
  const header = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)));
  const entry = header.files.src.files.helpers.files['parakeetWsServer.js'];
  archive.subarray(bodyOffset + Number(entry.offset), bodyOffset + Number(entry.offset) + entry.size)
    .write('const changed = true;');
  fs.writeFileSync(archivePath, archive);
  assert.throws(() => portPatch(archivePath), /port code not found/);
  assert.deepEqual(readEntry(archivePath, 'parakeetWsServer.js').text.startsWith('const changed'), true);
});
