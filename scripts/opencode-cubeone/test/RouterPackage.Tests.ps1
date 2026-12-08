<#
.SYNOPSIS
    Tests router packaging against the released 1.1.28 package without creating a ZIP or contacting a host.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent (Split-Path -Parent $sourceRoot)
$archive = Join-Path $repoRoot 'files\opencode-cubeone-1.1.28.zip'
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ('router-package-test-' + [guid]::NewGuid().ToString('N'))
$fixture = Join-Path $temp 'scripts\opencode-cubeone'
$capture = Join-Path $temp 'captured'
$linux = Join-Path $temp 'linux'
$routerFiles = @('package.json', 'server.js', 'router.js', 'rpc.js', 'principal.js', 'key.js', 'gui-experimental.cjs')

try {
    New-Item -ItemType Directory -Path $fixture -Force | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($archive, $fixture)
    foreach ($name in @('Build-OpenCodeCubeOne.ps1', 'Install-OpenCodeCubeOne.ps1', 'Install-OpenCodeRemote.ps1')) {
        Copy-Item -LiteralPath (Join-Path $sourceRoot $name) -Destination $fixture -Force
    }
    # The released 1.1.28 config still names the removed dcp-view plugin; the builder validates plugin references.
    Copy-Item -LiteralPath (Join-Path $sourceRoot 'managed\opencode.jsonc') -Destination (Join-Path $fixture 'managed\opencode.jsonc') -Force
    $router = Join-Path $fixture 'plugins\cubeone-router'
    New-Item -ItemType Directory -Path (Join-Path $router 'test') -Force | Out-Null
    foreach ($file in $routerFiles) {
        [System.IO.File]::WriteAllText((Join-Path $router $file), "fixture $file")
    }
    [System.IO.File]::WriteAllText((Join-Path $router 'test\not-shipped.js'), 'test only')

    $linuxHelperPath = Join-Path $temp 'cursor-rule-helper'
    $elf = New-Object byte[] 20
    $elf[0] = 127; $elf[1] = 69; $elf[2] = 76; $elf[3] = 70
    $elf[4] = 2; $elf[5] = 1; $elf[18] = 62
    [System.IO.File]::WriteAllBytes($linuxHelperPath, $elf)
    # Stub the native build boundary; this packaging regression never compiles code.
    function cargo {
        $arguments = @($args)
        $build = $arguments[$arguments.IndexOf('--target-dir') + 1]
        $release = Join-Path $build 'release'
        if ($arguments -contains '--target') {
            $release = Join-Path $build ($arguments[$arguments.IndexOf('--target') + 1] + '\release')
        }
        New-Item -ItemType Directory -Path $release -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $release 'cursor-rule-helper.exe'), 'fixture Windows helper')
        $global:LASTEXITCODE = 0
    }
    function link.exe { }

    # Intercept the archive operation and hash: the actual builder stages its files, but writes no ZIP.
    function Compress-Archive {
        param([string]$Path, [string]$DestinationPath)
        New-Item -ItemType Directory -Path $capture -Force | Out-Null
        Copy-Item -Path $Path -Destination $capture -Recurse -Force
    }
    function Get-FileHash {
        param([string]$LiteralPath, [string]$Algorithm)
        if ($LiteralPath -like '*opencode-cubeone-fixture.zip') { return [pscustomobject]@{ Hash = 'fixture' } }
        Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
    }
    foreach ($file in $routerFiles) {
        $path = Join-Path $router $file
        Remove-Item -LiteralPath $path
        $failure = ''
        try { & (Join-Path $fixture 'Build-OpenCodeCubeOne.ps1') -Version 'fixture' -LinuxHelperPath $linuxHelperPath } catch { $failure = $_.Exception.Message }
        if (-not $failure.Contains('Router plugin is incomplete, missing')) { throw "Builder accepted missing $file" }
        if (Test-Path -LiteralPath $capture) { throw "Builder staged an incomplete router: $file" }
        [System.IO.File]::WriteAllText($path, "fixture $file")
    }
    Write-Output 'PASS builder rejects each missing router runtime file before packaging'
    & (Join-Path $fixture 'Build-OpenCodeCubeOne.ps1') -Version 'fixture' -LinuxHelperPath $linuxHelperPath

    # Every original archive entry must survive unchanged, apart from the two deliberately updated installers.
    $zip = [System.IO.Compression.ZipFile]::OpenRead($archive)
    try {
        $expected = 0
        $pruned = 0
        $modules = 'plugins\cubeone-pty\node_modules\'
        foreach ($entry in $zip.Entries) {
            if (-not $entry.Name) { continue }
            $relative = $entry.FullName.Replace('/', '\')
            # The dcp-view plugin was removed on purpose.
            if ($relative.StartsWith('plugins\cubeone-dcp-view\')) { continue }
            $built = Join-Path $capture $relative
            # The builder leaves declarations, maps, docs, typescript, effect sources and .bin out of the pty modules.
            $inModules = $relative.StartsWith($modules)
            $inside = if ($inModules) { $relative.Substring($modules.Length) } else { '' }
            $isPruned = $inModules -and (
                $inside -match '^(\.bin|typescript|effect\\src)\\' -or
                ($entry.Name -match '\.d\.(ts|cts|mts)$|\.d\.ts\.map$|\.(cts|mts|map|md)$' -and
                $entry.Name -notmatch '^(LICENSE|LICENCE)'))
            if ($isPruned) {
                if (Test-Path -LiteralPath $built) { throw "Unused module file was packaged: $relative" }
                $pruned++
                continue
            }
            if (-not (Test-Path -LiteralPath $built -PathType Leaf)) { throw "Missing baseline file: $relative" }
            if ($relative -notin @('Install-OpenCodeCubeOne.ps1', 'Install-OpenCodeRemote.ps1')) {
                $original = Join-Path $fixture $relative
                $a = (Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash
                $b = (Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash
                if ($a -ne $b) { throw "Baseline file changed: $relative" }
            }
            $expected++
        }
        $count = @(Get-ChildItem -LiteralPath $capture -Recurse -File -Force).Count
        if ($count -ne ($expected + $routerFiles.Count + 2)) { throw "Unexpected staged file count: $count" }
    } finally {
        $zip.Dispose()
    }
    foreach ($file in $routerFiles) {
        $built = Join-Path $capture "plugins\cubeone-router\$file"
        if ([System.IO.File]::ReadAllText($built) -ne "fixture $file") { throw "Router file missing or changed: $file" }
    }
    if (Test-Path -LiteralPath (Join-Path $capture 'plugins\cubeone-router\test')) { throw 'Router tests were packaged' }
    if (-not (Test-Path -LiteralPath (Join-Path $capture 'plugins\cubeone-pty\node_modules\bun-pty') -PathType Container)) {
        throw 'Runtime module bun-pty was pruned'
    }
    Write-Output "PASS builder preserves $expected baseline files, prunes $pruned unused module files and packs the router runtime"

    # Load only the two payload-building functions; no SSH, WSL, registry or remote script is executed.
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $sourceRoot 'Install-OpenCodeRemote.ps1'), [ref]$null, [ref]$null)
    foreach ($name in @('Copy-PluginPayload', 'New-LinuxPayload')) {
        $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
        if (-not $definition) { throw "Missing function: $name" }
        . ([scriptblock]::Create($definition.Extent.Text))
    }
    New-Item -ItemType Directory -Path $linux -Force | Out-Null
    New-LinuxPayload -Source $capture -Destination $linux
    foreach ($file in $routerFiles) {
        $actual = Join-Path $linux "cubeone\plugins\cubeone-router\$file"
        if ([System.IO.File]::ReadAllText($actual) -ne "fixture $file") { throw "Linux router payload missing: $file" }
    }
    foreach ($path in @('cubeone\plugins\cubeone-auto-pin\server.js', 'cubeone\plugins\cubeone-ssh-hosts\gui-experimental.cjs', 'skills\design-patterns\SKILL.md')) {
        if (-not (Test-Path -LiteralPath (Join-Path $linux $path) -PathType Leaf)) { throw "Linux baseline missing: $path" }
    }
    Write-Output 'PASS opt-in Linux payload carries router and baseline plugins and skills'
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
