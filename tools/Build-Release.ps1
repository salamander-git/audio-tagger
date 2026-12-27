$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$outputDirectory = Join-Path $repoRoot 'dist'
$archivePath = Join-Path $outputDirectory 'audio-tagger.zip'

# Explicit runtime allowlist: never zip the repository root or node_modules.
$entries = @('module.json', 'scripts', 'styles', 'lang', 'packs', 'docs', 'LICENSE', 'README.md')
$paths = @($entries | ForEach-Object {
    $entryPath = Join-Path $repoRoot $_
    if (-not (Test-Path -LiteralPath $entryPath)) { throw "Missing release entry: $_" }
    $entryPath
})
$manifest = Get-Content -LiteralPath (Join-Path $repoRoot 'module.json') -Raw | ConvertFrom-Json
if ($manifest.id -ne 'audio-tagger' -or -not $manifest.version) {
    throw 'Invalid module manifest.'
}

& node (Join-Path $PSScriptRoot 'Check-RuntimeGraph.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Runtime graph validation failed.' }

New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
Compress-Archive -LiteralPath $paths -DestinationPath $archivePath -CompressionLevel Optimal -Force
Copy-Item -LiteralPath (Join-Path $repoRoot 'module.json') -Destination (Join-Path $outputDirectory 'module.json') -Force
# Validate the actual ZIP, including the absence of stale or unintended files.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$expected = @{}
foreach ($path in $paths) {
    foreach ($file in Get-ChildItem -LiteralPath $path -File -Recurse) {
        $name = $file.FullName.Substring($repoRoot.Length + 1).Replace('\','/')
        $expected[$name] = (Get-FileHash -LiteralPath $file.FullName).Hash
    }
}
$zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
try {
    foreach ($file in $zip.Entries) {
        if (!$file.Name) { continue }
        $name = $file.FullName.Replace('\','/')
        if (!$expected.ContainsKey($name)) { throw "Unexpected ZIP entry: $name" }
        $stream = $file.Open()
        try {
            if ((Get-FileHash -InputStream $stream).Hash -ne $expected[$name]) { throw "Corrupt ZIP entry: $name" }
        } finally { $stream.Dispose() }
        $expected.Remove($name)
    }
    if ($expected.Count) { throw "Missing ZIP entries: $($expected.Keys)" }
    Write-Output "Verified $($zip.Entries.Count) ZIP entries."
} finally { $zip.Dispose() }
Write-Output "Built Audio Tagger $($manifest.version): $archivePath"
Write-Output (Get-FileHash -LiteralPath $archivePath).Hash
