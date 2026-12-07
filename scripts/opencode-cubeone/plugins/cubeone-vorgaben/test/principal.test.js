import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { parsePrincipal, resolvePrincipal } from '../principal.js';

const synthetic = 'synthetic_principal_123456789';

test('process principal takes precedence and never accesses home', async () => {
  const home = () => { throw new Error('must not access disk'); };
  assert.equal(await resolvePrincipal({ environment: { CUBEONE_PRINCIPAL: synthetic }, home }), synthetic);
  for (const value of ['', 'invalid', `${synthetic}.`, `${synthetic}\n`, 'a'.repeat(81), null, 123]) {
    await assert.rejects(resolvePrincipal({ environment: { CUBEONE_PRINCIPAL: value }, home }), {
      message: 'Router principal unavailable',
    });
  }
});

test('SSH fallback reads one bounded regular file and conceals failure details', async () => {
  const homeDir = await mkdtemp(join(os.tmpdir(), 'opencode', 'principal-fixture-'));
  const home = () => homeDir;
  const environment = {};
  const file = join(homeDir, '.ssh', 'config');
  try {
    await assert.rejects(resolvePrincipal({ environment, home }), { message: 'Router principal unavailable' });
    await mkdir(join(homeDir, '.ssh'));
    await writeFile(file, `Host example\n    SetEnv CUBEONE_PRINCIPAL=${synthetic}\n`);
    assert.equal(await resolvePrincipal({ environment, home }), synthetic);
    await writeFile(file, `SetEnv CUBEONE_PRINCIPAL=${synthetic}\n${' '.repeat(65536)}`);
    await assert.rejects(resolvePrincipal({ environment, home }), { message: 'Router principal unavailable' });
    await rm(file);
    await mkdir(file);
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
