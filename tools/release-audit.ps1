# Local checks only. Neither this file nor tests, projects, run data or build paths
# belong in frontendDist or the portable directory.
function Assert-OrbNestPublicText([string]$Name, [string]$Text) {
    if ($Text -match '(?i)[a-z]:[\\/]+Users[\\/]+|[a-z]:[\\/]+Documents and Settings[\\/]+|/home/[^/]+/|/Users/[^/]+/') {
        throw "Private path in $Name"
    }
    if ($Text -match '"activeId"\s*:\s*"' -and $Text -match '"steps"\s*:\s*\[') {
        throw "Serialized OrbNest project in $Name"
    }
}

function Get-OrbNestFrontendHashes([string]$Root) {
    # The directory, not the JavaScript import graph, determines what Tauri embeds.
    $config = Get-Content -LiteralPath (Join-Path $Root 'src-tauri/tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.build.frontendDist -cne '../ui') { throw 'Review changed frontendDist before packaging.' }
    $ui = Join-Path $Root 'ui'
    $assets = @'
app.mjs atom-tools.mjs basic-view.mjs builder-core.mjs builder.css builder.mjs
catalog-data.mjs catalog-drawings.mjs catalog.mjs checkpoint-tool.mjs chrome.css chrome.mjs desktop.mjs
end-geometry.mjs energy-view.css energy-view.mjs flow.mjs geometry-tools.mjs gjf.mjs
grid-mesh.mjs grid-render.mjs grid-view.css grid-view.mjs icons.mjs index.html
interaction-view.css interaction-view.mjs jobs.css jobs.mjs layer-tool.mjs
library-preview.mjs library.css library.mjs mark.svg methods.css methods.mjs molecule.mjs
panels.css panels.mjs path-analysis.mjs path-view.css path-view.mjs periodic.css periodic.mjs
property-tools.mjs research-molecule.mjs research.css research.mjs resources.mjs
results-view.mjs results-worker.mjs results.css results.mjs rigid-scan.mjs section-checks.mjs
selection.css selection.mjs special-dialog.css special-dialog.mjs spin-view.css
spin-view.mjs style.css thermo-view.mjs visual.mjs welcome.css
batch-steps.css batch-steps.mjs figure.css figure.mjs gpu-scene.mjs gpu-view.mjs
grid-worker.mjs handles.css handles.mjs overlay-fit.mjs overlay.css overlay.mjs navigation.mjs navigation-feedback.mjs
site-map.mjs structure-check.mjs studio.css studio.mjs workspace-project.mjs workbench.css
fine-slider.css fine-slider.mjs orientation.mjs step-order.css step-order.mjs
island.css island.mjs island-arrow.mjs island-art.mjs island-shell.mjs file-feedback.mjs job-feedback.mjs
'@ -split '\s+'
    $found = foreach ($entry in @((Get-Item -LiteralPath $ui -Force)) + @(Get-ChildItem -LiteralPath $ui -Recurse -Force)) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Linked frontend assets are not allowed: $($entry.FullName)"
        }
        if (!$entry.PSIsContainer) { $entry.FullName.Substring($ui.Length+1).Replace('\','/') }
    }
    $diff = Compare-Object $assets $found -CaseSensitive
    if ($diff) { throw "Unexpected or missing frontend files: $($diff.InputObject -join ', ')" }
    foreach ($name in $found) {
        $file = Join-Path $ui $name
        $hash = (Get-FileHash -LiteralPath $file).Hash
        Assert-OrbNestPublicText $name ([IO.File]::ReadAllText($file))
        # The Tauri HTML parser rewrites index.html. Check its final text separately.
        if ($name -cne 'index.html') { $hash }
    }
}

function Assert-OrbNestEmbeddedFrontend([string]$Binary, [byte[]]$Data, [string[]]$Hashes) {
    # Tauri stores compressed bytes. Plain-text scanning of the executable misses
    # internal project names. Rust's dependency list identifies this build's blobs.
    $release = Split-Path -Parent $Binary
    $deps = Get-Content -LiteralPath ([IO.Path]::ChangeExtension($Binary, '.d')) -TotalCount 1 -Encoding UTF8
    $paths = [regex]::Matches($deps, 'build[\\/]orbnest-[a-f0-9]+[\\/]out[\\/]tauri-codegen-assets[\\/][a-f0-9]+\.[a-z0-9]+')
    if ($paths.Count -ne $Hashes.Count + 1) { throw 'Unexpected Tauri asset count. Rebuild the release.' }
    # ISO-8859-1 maps each byte to one character, allowing ordinal binary searches.
    $encoding = [Text.Encoding]::GetEncoding(28591)
    $exe = $encoding.GetString($Data)
    $actual = foreach ($path in $paths) {
        $compressed = [IO.File]::ReadAllBytes((Join-Path $release $path.Value))
        if (!$exe.Contains($encoding.GetString($compressed))) { throw 'Tauri resource does not match OrbNest.exe.' }
        $stream = [IO.MemoryStream]::new($compressed, $false)
        $asset = [IO.Compression.BrotliStream]::new($stream, [IO.Compression.CompressionMode]::Decompress)
        try {
            if ($path.Value.EndsWith('.html')) {
                $reader = [IO.StreamReader]::new($asset)
                try { Assert-OrbNestPublicText 'embedded index.html' $reader.ReadToEnd() }
                finally { $reader.Dispose() }
            } else {
                (Get-FileHash -InputStream $asset).Hash
            }
        } finally {
            $asset.Dispose()
            $stream.Dispose()
        }
    }
    if (Compare-Object $Hashes $actual -CaseSensitive) {
        throw 'Embedded assets do not match the checked frontend. Rebuild the release.'
    }
}
