[CmdletBinding()]
param(
    [string]$DevEnv,
    [ValidateSet(1, 2)][int]$Jobs = 2
)

$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot 'src-tauri'
$target = Join-Path $root 'target'
$before = [Environment]::GetEnvironmentVariables()
Push-Location -LiteralPath $root
try {
    if ($DevEnv) { . $DevEnv }
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
        throw 'Cargo was not found. Load the Rust/MSVC toolchain or pass -DevEnv with an absolute path.'
    }
    . (Join-Path $PSScriptRoot 'tools/release-audit.ps1')
    [void](Get-OrbNestFrontendHashes $PSScriptRoot)
    # Rust panic locations may embed the builder's absolute source paths.
    $sep = [char]31
    $flags = @()
    if ($env:CARGO_ENCODED_RUSTFLAGS) { $flags += $env:CARGO_ENCODED_RUSTFLAGS.Split($sep) }
    elseif ($env:RUSTFLAGS) { $flags += $env:RUSTFLAGS -split '\s+' }
    foreach ($prefix in @($env:USERPROFILE, $env:CARGO_HOME, $PSScriptRoot)) {
        if ($prefix) { $flags += "--remap-path-prefix=$prefix=/build" }
    }
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join $sep
    & cargo build --release --offline --locked --target-dir $target --jobs $Jobs
    if ($LASTEXITCODE -ne 0) { throw "Cargo build failed ($LASTEXITCODE)." }
    Get-Item -LiteralPath (Join-Path $target 'release/OrbNest.exe')
}
finally {
    Pop-Location
    if ($DevEnv -or $env:CARGO_ENCODED_RUSTFLAGS) {
        $after = [Environment]::GetEnvironmentVariables()
        foreach ($key in $after.Keys) {
            if (-not $before.Contains($key)) {
                [Environment]::SetEnvironmentVariable($key, [NullString]::Value, 'Process')
            }
        }
        foreach ($entry in $before.GetEnumerator()) {
            if ($after[$entry.Key] -cne $entry.Value) {
                [Environment]::SetEnvironmentVariable($entry.Key, $before[$entry.Key], 'Process')
            }
        }
    }
}
