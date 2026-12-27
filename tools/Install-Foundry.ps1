[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Target,
    [string]$BackupRoot,
    [string]$ExpectedInventory,
    [switch]$PlanOnly,
    [switch]$WorldStopped
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$destination = [IO.Path]::GetFullPath($Target).TrimEnd('\', '/')
if ((Split-Path -Leaf $destination) -ne 'audio-tagger' -or
    (Split-Path -Leaf (Split-Path -Parent $destination)) -ne 'modules') {
    throw 'Expected a Foundry modules/audio-tagger directory.'
}
if (!$BackupRoot) { $BackupRoot = Join-Path $root 'dist' }
$BackupRoot = [IO.Path]::GetFullPath($BackupRoot)
if (($BackupRoot + '\').StartsWith($destination + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Backups must be outside the installation.'
}
$existing = Test-Path -LiteralPath (Join-Path $destination 'module.json') -PathType Leaf
if (!$existing -and (Test-Path -LiteralPath $destination) -and (Get-ChildItem -LiteralPath $destination -Force)) {
    throw 'Refusing to overwrite an unidentified directory.'
}
$manifest = Get-Content -Raw -LiteralPath (Join-Path $root 'module.json') | ConvertFrom-Json
if ($manifest.id -ne 'audio-tagger') { throw 'Incorrect source module.' }
if ($existing) {
    $old = Get-Content -Raw -LiteralPath (Join-Path $destination 'module.json') | ConvertFrom-Json
    if ($old.id -ne 'audio-tagger') { throw 'Incorrect target module.' }
    if ([version]$old.version -gt [version]$manifest.version) { throw 'Refusing to downgrade the installed module.' }
}

function Get-RuntimeInventory([string]$Directory, [switch]$IncludePacks) {
    $entries = @('scripts','styles','lang','docs','LICENSE','README.md','module.json')
    if ($IncludePacks) { $entries += 'packs' }
    $files = @{}
    foreach ($entry in $entries) {
        $path = Join-Path $Directory $entry
        if (!(Test-Path -LiteralPath $path)) { continue }
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link in runtime: $path" }
        foreach ($file in Get-ChildItem -LiteralPath $path -Recurse -Force) {
            if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link in runtime: $file" }
            if ($file.PSIsContainer) { continue }
            $name = $file.FullName.Substring($Directory.Length + 1).Replace('\','/')
            $files[$name] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
        }
    }
    return $files
}

function Copy-VerifiedFile([string]$From, [string]$To, [string]$Name, [string]$Hash) {
    $path = Join-Path $To $Name
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
    Copy-Item -LiteralPath (Join-Path $From $Name) -Destination $path -Force
    if ((Get-FileHash -LiteralPath $path).Hash -ne $Hash) { throw "Copy failed verification: $Name" }
}

$source = Get-RuntimeInventory $root -IncludePacks:(!$existing)
$before = Get-RuntimeInventory $destination
if ($ExpectedInventory) {
    $expected = Get-Content -LiteralPath $ExpectedInventory -Raw | ConvertFrom-Json
    if (@($expected.PSObject.Properties).Count -ne $before.Count) { throw 'Target file list changed since review.' }
    foreach ($property in $expected.PSObject.Properties) {
        if ($before[$property.Name] -ne $property.Value) { throw "Target changed since review: $($property.Name)" }
    }
}
$retired = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'Retired-Files.json') | ConvertFrom-Json
$obsolete = @()
foreach ($name in $before.Keys) {
    if ($source.ContainsKey($name)) { continue }
    $known = $retired.PSObject.Properties[$name]
    if (!$known) { Write-Warning "Preserving extra file: $name"; continue }
    if ($known.Value -ne $before[$name]) { throw "Retired file was locally modified: $name" }
    $obsolete += $name
}
$changes = @($source.Keys | Where-Object { $before[$_] -ne $source[$_] } | Sort-Object)
Write-Output "Audio Tagger $($manifest.version): $($changes.Count) updates, $($obsolete.Count) retired files, $($source.Count) required files."
if ($PlanOnly) {
    $changes | ForEach-Object { Write-Output "Install $_" }
    $obsolete | ForEach-Object { Write-Output "Retire $_" }
    return
}
if (!$WorldStopped) { throw 'Confirm that the world is stopped before installing (-WorldStopped).' }
if (!$changes.Count -and !$obsolete.Count) { Write-Output 'All runtime hashes match.'; return }

$backup = Join-Path $BackupRoot ('foundry-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $backup | Out-Null
foreach ($name in $before.Keys) { Copy-VerifiedFile $destination $backup $name $before[$name] }
Write-Output "Verified backup: $backup"
$touched = [Collections.Generic.List[string]]::new()
try {
    # Install the manifest last. Never enumerate packs when updating an existing module.
    $ordered = @($changes | Where-Object { $_ -ne 'module.json' }) + $obsolete
    if ($changes -contains 'module.json') { $ordered += 'module.json' }
    foreach ($name in $ordered) {
        $path = Join-Path $destination $name
        $actual = if (Test-Path -LiteralPath $path) { (Get-FileHash -LiteralPath $path).Hash }
        if ($actual -ne $before[$name]) { throw "Target changed during installation: $name" }
        $touched.Add($name)
        if ($source.ContainsKey($name)) { Copy-VerifiedFile $root $destination $name $source[$name] }
        else { Remove-Item -LiteralPath $path -Force }
    }
    $after = Get-RuntimeInventory $destination -IncludePacks:(!$existing)
    foreach ($name in $source.Keys) {
        if ($after[$name] -ne $source[$name]) { throw "Installed file mismatch: $name" }
    }
    foreach ($name in $obsolete) { if ($after.ContainsKey($name)) { throw "Retired file remains: $name" } }
} catch {
    $failure = $_
    $errors = @()
    $touched.Reverse()
    foreach ($name in $touched) {
        try {
            if ($before.ContainsKey($name)) { Copy-VerifiedFile $backup $destination $name $before[$name] }
            elseif (Test-Path -LiteralPath (Join-Path $destination $name) -PathType Leaf) {
                Remove-Item -LiteralPath (Join-Path $destination $name) -Force
            }
        } catch { $errors += $_.Exception.Message }
    }
    if ($errors.Count) { throw "Installation failed ($failure). Restore from $backup. Errors: $errors" }
    throw "Installation rolled back: $failure"
}
Write-Output "Verified Audio Tagger $($manifest.version) at $destination."
