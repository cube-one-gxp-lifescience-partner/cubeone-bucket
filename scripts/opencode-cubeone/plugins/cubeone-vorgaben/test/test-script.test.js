import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageJson = new URL('../package.json', import.meta.url);

test('the test script passes both test directory globs to Node', () => {
  const { scripts } = JSON.parse(readFileSync(packageJson, 'utf8'));
  assert.match(scripts.test, /^node --test\s/);
  assert.match(scripts.test, /"test\/\*\.test\.js"/);
  assert.match(scripts.test, /"tests\/\*\.test\.js"/);
});
