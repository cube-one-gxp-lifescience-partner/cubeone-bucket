const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const rulePath = path.join(root, 'managed', 'rules', '60-pfade.md');
const installerPath = path.join(root, 'Install-OpenCodeCubeOne.ps1');

const normalize = (text) => text.replace(/\r\n/g, '\n');

test('path rule documents discovery, ambiguity and independent work safeguards', () => {
  assert.ok(fs.existsSync(rulePath), 'managed path rule is missing');
  const rule = normalize(fs.readFileSync(rulePath, 'utf8'));

  for (const requirement of [
    'nicht raten',
    'gezielt nach dem Dateinamen suchen (Glob)',
    'Ein in der Aufgabe oder durch ein Tool bekannter Pfad',
    'einmal mit einem gezielten Glob',
    'Abweichung nennen',
    '`test` nicht durch `tests` ersetzen',
    'mehrere plausible Treffer',
    'nicht willkürlich auswählen',
    'nicht mit weiteren vermuteten Pfaden fortfahren',
    'davon unabhängigen Arbeitsschritte',
    'Vor dem Anlegen den vorgesehenen Zielordner prüfen',
    'Werkzeuge sowie delegierte Arbeit an Subagents',
  ]) {
    assert.ok(rule.includes(requirement), `path rule is missing requirement: ${requirement}`);
  }
});

test('installer stages the complete managed rules directory without enumerating filenames', () => {
  const installer = normalize(fs.readFileSync(installerPath, 'utf8'));
  assert.match(installer, /Copy-Item\s+-LiteralPath\s+\(Join-Path\s+\$SourceDir\s+'managed\\rules'\)\s+-Destination\s+\$staging\s+-Recurse/i);
});
