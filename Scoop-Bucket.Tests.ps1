if (!$env:SCOOP_HOME) { $env:SCOOP_HOME = Resolve-Path (scoop prefix scoop) }
# Limit Scoop's file-style checks to manifests, excluding binary assets and generated plugins.
# Validate all manifests: Scoop's CI changed-file filter would otherwise include JSON outside the bucket.
$originalCi = $env:CI
try {
    $env:CI = 'false'
    . "$env:SCOOP_HOME\test\Import-Bucket-Tests.ps1" -BucketPath (Join-Path $PSScriptRoot 'bucket')
} finally {
    $env:CI = $originalCi
}

Describe 'Project PowerShell syntax' {
    BeforeAll {
        $scripts = Get-ChildItem -LiteralPath $PSScriptRoot -Recurse -File |
            Where-Object { $_.Extension -in '.ps1', '.psm1' -and $_.FullName -notmatch '[\\/]node_modules[\\/]' }
    }

    It 'parses all project scripts without errors' {
        $invalid = foreach ($script in $scripts) {
            $tokens = $null
            $parseErrors = $null
            [void][System.Management.Automation.Language.Parser]::ParseFile($script.FullName, [ref]$tokens, [ref]$parseErrors)
            if ($parseErrors.Count -gt 0) { $script.FullName }
        }
        @($invalid) | Should -BeNullOrEmpty
    }
}
