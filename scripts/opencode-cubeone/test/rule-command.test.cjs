const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');

test('managed config and generator leave Cursor commands to the isolated runtime', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'managed/opencode.jsonc'), 'utf8')
    .replace(/^\/\/[^\r\n]*\r?\n/gm, ''));
  for (const name of ['rule', 'rules', 'unrule']) assert.equal(config.commands[name], undefined);
  const source = fs.readFileSync(path.join(root, 'Update-OpenCodeModels.ps1'), 'utf8');
  const commands = source.slice(source.indexOf('    commands     = [ordered]@{'),
    source.indexOf('    agents       = $agentConfig'));
  assert.doesNotMatch(commands, /\b(?:rule|rules|unrule) = \[ordered\]/);
});

test('installers require and deploy platform-specific Cursor helpers', () => {
  const windows = fs.readFileSync(path.join(root, 'Install-OpenCodeCubeOne.ps1'), 'utf8');
  assert.match(windows, /'plugins\\cubeone-vorgaben\\bin\\cursor-rule-helper\.exe'/);
  assert.match(windows, /Copy-Item[^\r\n]+cursor-rule-helper\.exe[^\r\n]+\$helperTarget/);
  const linux = fs.readFileSync(path.join(root, 'Install-OpenCodeRemote.ps1'), 'utf8');
  assert.match(linux, /Linux payload requires bin\/cursor-rule-helper/);
  assert.match(linux, /Copy-Item -LiteralPath \$helper -Destination \$bin/);
  assert.match(linux, /chmod 755 "\$CURSOR_HELPER"/);
  assert.match(linux, /test -x "\$CURSOR_HELPER"/);
  assert.match(linux, /uname -m/);
});

test('build requires explicit Linux artifact and validates both helper outputs', () => {
  const source = fs.readFileSync(path.join(root, 'Build-OpenCodeCubeOne.ps1'), 'utf8');
  assert.match(source, /Mandatory = \$true\)\]\[string\]\$LinuxHelperPath/);
  assert.match(source, /Linux Cursor helper missing/);
  assert.match(source, /x86_64 ELF binary/);
  assert.match(source, /Windows Cursor helper build produced no executable/);
  assert.match(source, /WriteAllBytes[^\r\n]+'cursor-rule-helper'/);
});

test('native helper build selects installed GNU toolchain without an MSVC linker', () => {
  const source = fs.readFileSync(path.join(root, 'Build-OpenCodeCubeOne.ps1'), 'utf8');
  assert.match(source, /Get-Command link\.exe/);
  assert.match(source, /stable-x86_64-pc-windows-gnu/);
  assert.match(source, /--release --locked/);
  assert.match(source, /Join-Path \$helperRelease 'cursor-rule-helper\.exe'/);
});
