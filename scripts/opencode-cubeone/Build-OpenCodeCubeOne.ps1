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
    [Parameter(Mandatory = $true)][string]$Version,
    # Build on Linux/WSL with cargo build --release --locked --target x86_64-unknown-linux-gnu.
    [Parameter(Mandatory = $true)][string]$LinuxHelperPath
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

if (-not (Test-Path -LiteralPath $LinuxHelperPath -PathType Leaf)) {
    throw 'Linux Cursor helper missing. Supply -LinuxHelperPath from a locked x86_64-unknown-linux-gnu build on Linux/WSL.'
}
$linuxHelper = [System.IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $LinuxHelperPath).Path)
if ($linuxHelper.Length -lt 20 -or $linuxHelper[0] -ne 127 -or
    $linuxHelper[1] -ne 69 -or $linuxHelper[2] -ne 76 -or $linuxHelper[3] -ne 70 -or
    $linuxHelper[4] -ne 2 -or $linuxHelper[5] -ne 1 -or
    $linuxHelper[18] -ne 62 -or $linuxHelper[19] -ne 0) {
    throw 'Linux Cursor helper must be an x86_64 ELF binary, not a Windows executable.'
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

    # Build the native mutation boundary from locked sources; never package a stale working-tree binary.
    $helperSource = Join-Path $root 'native\cursor-rule-helper'
    $helperBuild = Join-Path $staging 'cursor-helper-build'
    # Use the installed GNU toolchain when the MSVC linker is unavailable.
    $helperToolchain = @()
    $helperRelease = Join-Path $helperBuild 'release'
    if (-not (Get-Command link.exe -ErrorAction SilentlyContinue)) {
        # The Rust GNU toolchain ships its own MinGW linker and libgcc_eh; a separate GCC often lacks the latter.
        $gnuSysroot = (& rustc +stable-x86_64-pc-windows-gnu --print sysroot).Trim()
        $gnuLib = Join-Path $gnuSysroot 'lib\rustlib\x86_64-pc-windows-gnu'
        $gnuLinker = Join-Path $gnuLib 'bin\self-contained\x86_64-w64-mingw32-gcc.exe'
        $gnuLibs = Join-Path $gnuLib 'lib\self-contained'
        if (-not (Test-Path -LiteralPath $gnuLinker -PathType Leaf) -or
            -not (Test-Path -LiteralPath (Join-Path $gnuLibs 'libgcc_eh.a') -PathType Leaf)) {
            throw 'Cursor helper needs either the MSVC linker or the Rust stable-x86_64-pc-windows-gnu toolchain.'
        }
        $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = $gnuLinker
        $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS = '-Lnative=' + $gnuLibs.Replace('\', '/')
        $helperToolchain = @('+stable-x86_64-pc-windows-gnu', '--target', 'x86_64-pc-windows-gnu')
        $helperRelease = Join-Path $helperBuild 'x86_64-pc-windows-gnu\release'
    }
    if ($helperToolchain.Count) {
        & cargo $helperToolchain[0] build --target $helperToolchain[2] --release --locked --manifest-path (Join-Path $helperSource 'Cargo.toml') --target-dir $helperBuild
    } else {
        & cargo build --release --locked --manifest-path (Join-Path $helperSource 'Cargo.toml') --target-dir $helperBuild
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Cursor rule helper build failed with exit $LASTEXITCODE"
    }
    $helperBin = Join-Path $staging 'plugins\cubeone-vorgaben\bin'
    New-Item -ItemType Directory -Path $helperBin -Force | Out-Null
    $windowsHelper = Join-Path $helperRelease 'cursor-rule-helper.exe'
    if (-not (Test-Path -LiteralPath $windowsHelper -PathType Leaf)) {
        throw 'Windows Cursor helper build produced no executable.'
    }
    Copy-Item -LiteralPath $windowsHelper -Destination $helperBin
    [System.IO.File]::WriteAllBytes((Join-Path $helperBin 'cursor-rule-helper'), $linuxHelper)
    Remove-Item -LiteralPath $helperBuild -Recurse -Force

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
