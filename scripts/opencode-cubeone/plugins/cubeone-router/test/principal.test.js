import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePrincipal, resolvePrincipal } from '../principal.js';

const synthetic = 'synthetic_principal_123456789';
const testDirectory = dirname(fileURLToPath(import.meta.url));

test('process principal takes precedence, is validated and does not access the home directory', async () => {
  const home = () => { throw new Error('must not access disk'); };
  assert.equal(await resolvePrincipal({ environment: { CUBEONE_PRINCIPAL: synthetic }, home }), synthetic);
  for (const value of ['', 'invalid', `${synthetic}.`, `${synthetic}\n`, 'a'.repeat(81)]) {
    await assert.rejects(resolvePrincipal({ environment: { CUBEONE_PRINCIPAL: value }, home }), {
      message: 'Router principal unavailable',
    });
  }
});

test('SSH fallback reads one bounded regular file and fails closed without revealing paths or values', async () => {
  const homeDir = await mkdtemp(join(testDirectory, 'principal-fixture-'));
  const home = () => homeDir;
  const environment = {};
  const path = join(homeDir, '.ssh', 'config');
  try {
    await assert.rejects(resolvePrincipal({ environment, home }), { message: 'Router principal unavailable' });
    await mkdir(join(homeDir, '.ssh'));
    await writeFile(path, `Host example\n    SetEnv CUBEONE_PRINCIPAL=${synthetic}\n`);
    assert.equal(await resolvePrincipal({ environment, home }), synthetic);
    await writeFile(path, `SetEnv CUBEONE_PRINCIPAL=${synthetic}\n${' '.repeat(65536)}`);
    await assert.rejects(resolvePrincipal({ environment, home }), { message: 'Router principal unavailable' });
    await rm(path);
    await mkdir(path);
    await assert.rejects(resolvePrincipal({ environment, home }), { message: 'Router principal unavailable' });
  } finally {
    await rm(homeDir, { recursive: true });
  }
});

test('ambiguous, dynamic and unsupported SSH syntax is rejected', () => {
  for (const value of [
    `SetEnv CUBEONE_PRINCIPAL=${synthetic}\nSetEnv CUBEONE_PRINCIPAL=${synthetic}`,
    `Include other\nSetEnv CUBEONE_PRINCIPAL=${synthetic}`,
    `Match all\nSetEnv CUBEONE_PRINCIPAL=${synthetic}`,
    'SetEnv CUBEONE_PRINCIPAL=${OTHER}',
    `SetEnv cubeone_principal=${synthetic}`,
    `SetEnv CUBEONE_PRINCIPAL="${synthetic}"`,
    `SetEnv CUBEONE_PRINCIPAL=${synthetic}.extra`,
  ]) assert.throws(() => parsePrincipal(value), { message: 'Router principal unavailable' });
});
