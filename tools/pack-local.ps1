[CmdletBinding()]
param([switch]$ListFiles)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$files = [ordered]@{'OrbNest.exe'='src-tauri\target\release\OrbNest.exe';'README.md'='docs\portable.md';'LICENSE'='LICENSE'}
foreach ($name in @('README.md','rust-notices.txt','COPYRIGHT-library.html','rust-MIT.txt','webview2-rs.txt','WebView2-SDK.txt','RDKit.txt')) {
    $files["notices\$name"] = "notices\$name"
}
if ($ListFiles) { return $files.Keys }
. (Join-Path $PSScriptRoot 'release-audit.ps1')
$version = (Get-Content -LiteralPath (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version
$headings = @{
    'README.md' = "# OrbNest $version · Windows x64 便携版"
    'notices\README.md' = "# OrbNest $version 第三方软件与数据来源"
    'notices\rust-notices.txt' = "OrbNest $version for Windows"
}
foreach ($guide in $headings.Keys) {
    $heading = Get-Content -Encoding UTF8 -LiteralPath (Join-Path $root $files[$guide]) -TotalCount 1
    if ($heading -cne $headings[$guide]) {
        throw "Check product name and release version in $guide"
    }
}
$binary = Get-Item -LiteralPath (Join-Path $root $files['OrbNest.exe'])
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $binary.VersionInfo.ProductName -cne 'OrbNest' -or
    $binary.VersionInfo.ProductVersion -cne $version) {
    throw "Expected a matching OrbNest release build ($version)."
}
$frontend = Get-OrbNestFrontendHashes $root
$out = Join-Path $root "out\OrbNest-$version-win-x64-Portable"
if (Test-Path -LiteralPath $out) {
    $out += '-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
}
$hashes = [ordered]@{}
foreach ($relative in $files.Values) {
    $src = Join-Path $root $relative
    if (!(Test-Path -LiteralPath $src -PathType Leaf)) { throw "Missing $relative" }
    if ((Get-Item -LiteralPath $src -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Linked package input: $relative"
    }
    $data = [System.IO.File]::ReadAllBytes($src)
    if ($relative -ceq $files['OrbNest.exe']) {
        Assert-OrbNestEmbeddedFrontend $src $data $frontend
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hashes[$relative] = [BitConverter]::ToString($sha.ComputeHash($data)).Replace('-','') }
    finally { $sha.Dispose() }
    foreach ($encoding in @([Text.Encoding]::UTF8,[Text.Encoding]::Unicode)) {
        $text = $encoding.GetString($data)
        Assert-OrbNestPublicText $relative $text
        if ($text.Contains($env:USERPROFILE) -or $text.Contains($root)) {
            throw "Personal build path in $relative"
        }
    }
}
[void](New-Item -ItemType Directory -Path $out)
[void](New-Item -ItemType Directory -Path (Join-Path $out 'notices'))
$manifest = foreach ($item in $files.GetEnumerator()) {
    $src = Join-Path $root $item.Value
    $dest = Join-Path $out $item.Key
    # Copy only the default stream. Do not carry NTFS metadata or alternate data streams.
    $inputStream = [IO.File]::OpenRead($src)
    try {
        $outputStream = [IO.File]::Open($dest, 'CreateNew', 'Write', 'None')
        try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
    } finally { $inputStream.Dispose() }
    if ($hashes[$item.Value] -ne (Get-FileHash -LiteralPath $dest).Hash) {
        throw "Copy mismatch $dest"
    }
    $hashes[$item.Value] + '  ' + $item.Key.Replace('\','/')
}
$manifest | Out-File -LiteralPath (Join-Path $out 'SHA256SUMS.txt') -NoClobber -Encoding ascii
Get-FileHash -LiteralPath (Join-Path $out 'OrbNest.exe') | Format-List
