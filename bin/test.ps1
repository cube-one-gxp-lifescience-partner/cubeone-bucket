#Requires -Version 5.1
#Requires -Modules @{ ModuleName = 'BuildHelpers'; ModuleVersion = '2.0.1' }
#Requires -Modules @{ ModuleName = 'Pester'; ModuleVersion = '5.2.0' }

# BuildHelpers resolves Git metadata from the current directory.
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')

# These scripts have their own test harness and call exit, so run each in a separate process.
$standaloneTests = @(
    'Install-OpenCodeCubeOne.Tests.ps1'
    'OpenCodeVmCommon.Tests.ps1'
    'RouterPackage.Tests.ps1'
    'Set-OpenCodePrincipal.Tests.ps1'
) | ForEach-Object { Join-Path "$PSScriptRoot/../scripts/opencode-cubeone/test" $_ }
$standaloneTests = @($standaloneTests | ForEach-Object { (Resolve-Path -LiteralPath $_ -ErrorAction Stop).Path })
$pesterTests = @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot '..') -Recurse -File -Filter '*.Tests.ps1' |
    Where-Object { $_.FullName -notin $standaloneTests -and $_.FullName -notmatch '[\\/]node_modules[\\/]' } |
    ForEach-Object { $_.FullName })
if ($pesterTests.Count -eq 0) { throw 'No Pester test files found.' }

$pesterConfig = New-PesterConfiguration -Hashtable @{
    Run    = @{
        Path     = $pesterTests
        PassThru = $true
    }
    Output = @{
        Verbosity = 'Detailed'
    }
}
$result = Invoke-Pester -Configuration $pesterConfig
if ($result.Result -ne 'Passed') { exit 1 }
$skippedManifests = @($result.Tests | Where-Object {
    $_.Result -eq 'Skipped' -and $_.Path[0] -eq 'Manifest validates against the schema'
})
if ($skippedManifests.Count -gt 0) {
    Write-Error 'Scoop manifest validation was skipped.'
    exit 1
}

$shellPath = (Get-Process -Id $PID).Path
foreach ($testPath in $standaloneTests) {
    & $shellPath -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $testPath
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
exit 0
