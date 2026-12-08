# Exercises payload copying without running installers, builds or contacting a host.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $root 'Install-OpenCodeRemote.ps1'), [ref]$null, [ref]$null)
$definition = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Copy-PluginPayload'
}, $true)
. ([scriptblock]::Create($definition.Extent.Text))
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ('cursor-payload-test-' + [guid]::NewGuid().ToString('N'))
try {
    $source = Join-Path $temp 'source'
    $target = Join-Path $temp 'target'
    New-Item -ItemType Directory -Path (Join-Path $source 'bin') -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $source 'server.js'), 'fixture')
    $helper = Join-Path $source 'bin\cursor-rule-helper'
    foreach ($invalid in @('missing', 'windows')) {
        if ($invalid -eq 'windows') { [System.IO.File]::WriteAllBytes($helper, [byte[]](77, 90)) }
        $failure = ''
        try { Copy-PluginPayload -Name 'cubeone-vorgaben' -From $source -To $target } catch { $failure = $_.Exception.Message }
        if (-not $failure) { throw "Accepted $invalid Linux helper" }
    }
    $elf = New-Object byte[] 20
    $elf[0] = 127; $elf[1] = 69; $elf[2] = 76; $elf[3] = 70
    $elf[4] = 2; $elf[5] = 1; $elf[18] = 62
    [System.IO.File]::WriteAllBytes($helper, $elf)
    [System.IO.File]::WriteAllText((Join-Path $source 'bin\cursor-rule-helper.exe'), 'not for Linux')
    Copy-PluginPayload -Name 'cubeone-vorgaben' -From $source -To $target
    $actual = [System.IO.File]::ReadAllBytes((Join-Path $target 'bin\cursor-rule-helper'))
    if ([Convert]::ToBase64String($actual) -ne [Convert]::ToBase64String($elf)) { throw 'Linux helper changed' }
    if (Test-Path -LiteralPath (Join-Path $target 'bin\cursor-rule-helper.exe')) { throw 'Windows helper shipped to Linux' }
    Write-Output 'PASS Linux payload rejects missing/Windows helpers and copies Linux helper bytes'
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
