<#
.SYNOPSIS
    Packs the cube one OpenCode configuration into files\opencode-cubeone-<Version>.zip and prints its hash.

.DESCRIPTION
    Rebuild the plugin first (npm ci; npm run build in plugins\cubeone-stt) when its sources changed.
    Then update the independent opencode-cubeone manifest version, zip URL and hash.

.NOTES
    Author: Marvin Fenßel
    Created: 09.11.2026
    Changelog: 09.11.2026 - Document the independently versioned configuration package.
    Changelog: 10.11.2026 - Pack the Windows VM tunnel scripts.
    Changelog: 06.12.2026 - Leave type declarations, source maps, docs and unused sources out of the pty modules.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Version
)

$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$repo = Split-Path (Split-Path $root -Parent) -Parent
$out = Join-Path $repo "files\opencode-cubeone-$Version.zip"
if (Test-Path -LiteralPath $out) {
    throw "$out already exists. Published packages are immutable, pick a new version."
}

foreach ($file in @('package.json', 'server.js', 'router.js', 'rpc.js', 'principal.js', 'key.js', 'gui-experimental.cjs')) {
    $path = Join-Path $root "plugins\cubeone-router\$file"
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Router plugin is incomplete, missing $path"
    }
}

function Remove-UnusedModuleFile {
    param([Parameter(Mandatory = $true)][string]$ModuleRoot)

    # Only the staging copy is pruned. Type declarations, source maps, docs, the TypeScript compiler (an
    # optional peer of opencode-pty that nothing imports), the effect sources (its exports point to dist) and
    # the .bin links are never loaded at run time. Fewer files make every copy, hash and ACL step faster.
    if (-not (Test-Path -LiteralPath $ModuleRoot -PathType Container)) {
        return
    }
    foreach ($directory in @('.bin', 'typescript', 'effect\src')) {
        $path = Join-Path $ModuleRoot $directory
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Recurse -Force
        }
    }
    $unused = '\.d\.(ts|cts|mts)$|\.d\.ts\.map$|\.(cts|mts|map|md)$'
    Get-ChildItem -LiteralPath $ModuleRoot -Recurse -File -Force |
        Where-Object { $_.Name -match $unused -and $_.Name -notmatch '^(LICENSE|LICENCE)' } |
        Remove-Item -Force
}

$staging = Join-Path ([System.IO.Path]::GetTempPath()) ('opencode-cubeone-build-' + [guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'managed') -Destination $staging -Recurse
    Copy-Item -LiteralPath (Join-Path $root 'user') -Destination $staging -Recurse
    Copy-Item -LiteralPath (Join-Path $root 'Install-OpenCodeCubeOne.ps1') -Destination $staging
    Copy-Item -LiteralPath (Join-Path $root 'Install-OpenCodeRemote.ps1') -Destination $staging
    Copy-Item -LiteralPath (Join-Path $root 'Set-OpenCodePrincipal.ps1') -Destination $staging
    foreach ($tunnelScript in 'OpenCodeVmCommon.ps1', 'Start-OpenCodeWindowsVm.ps1', 'Maintain-OpenCodeWindowsVm.ps1') {
        Copy-Item -LiteralPath (Join-Path $root $tunnelScript) -Destination $staging
    }
    $plugin = Join-Path $staging 'plugins\cubeone-stt'
    New-Item -ItemType Directory -Path (Join-Path $plugin 'dist') -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'plugins\cubeone-stt\package.json') -Destination $plugin
    Copy-Item -LiteralPath (Join-Path $root 'plugins\cubeone-stt\dist\gui-experimental.cjs') -Destination (Join-Path $plugin 'dist')
    Copy-Item -LiteralPath (Join-Path $root 'plugins\cubeone-stt\dist\server.js') -Destination (Join-Path $plugin 'dist')
    $ptySource = Join-Path $root 'plugins\cubeone-pty'
    if (-not (Test-Path -LiteralPath (Join-Path $ptySource 'node_modules\opencode-pty'))) {
        & npm.cmd install --omit=dev --prefix $ptySource
        if ($LASTEXITCODE -ne 0) {
            throw "npm install in $ptySource failed with exit $LASTEXITCODE"
        }
    }
    Copy-Item -LiteralPath $ptySource -Destination (Join-Path $staging 'plugins\cubeone-pty') -Recurse
    Remove-UnusedModuleFile -ModuleRoot (Join-Path $staging 'plugins\cubeone-pty\node_modules')
    foreach ($name in @('cubeone-vorgaben', 'cubeone-mcp', 'cubeone-ssh-hosts', 'cubeone-cursor-skills', 'cubeone-redmine', 'cubeone-sale', 'cubeone-auto-pin', 'cubeone-router', 'cubeone-dcp-view')) {
        $target = Join-Path $staging "plugins\$name"
        New-Item -ItemType Directory -Path $target -Force | Out-Null
        Get-ChildItem -LiteralPath (Join-Path $root "plugins\$name") -File | Copy-Item -Destination $target
    }

    # Validate: every plugin path referenced in managed/opencode.jsonc must exist in the staging area.
    $configText = Get-Content -LiteralPath (Join-Path $root 'managed\opencode.jsonc') -Raw
    $pluginRefs = [System.Text.RegularExpressions.Regex]::Matches($configText, '"package"\s*:\s*"[^"]*?/plugins/([^/"]+)"') |
        ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
    foreach ($ref in $pluginRefs) {
        $refPath = Join-Path $staging "plugins\$ref"
        if (-not (Test-Path -LiteralPath $refPath)) {
            throw "Build validation failed: managed/opencode.jsonc references plugins/$ref but it was not staged. Add it to the build list."
        }
    }

    Compress-Archive -Path (Join-Path $staging '*') -DestinationPath $out
} finally {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
}

$hash = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "Built $out" -ForegroundColor Green
Write-Host "sha256: $hash"
