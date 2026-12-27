# Disposable upgrade with a failed manifest copy after retirement of the old files.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $root 'tools\Install-Foundry.ps1'
$run = Join-Path $root ('dist\installer-test-' + [guid]::NewGuid().ToString('N'))
$module = Join-Path $run 'modules\audio-tagger'
$backup = Join-Path $run 'backups'
$arguments = @{ Target = $module; BackupRoot = $backup }
New-Item -ItemType Directory -Path (Join-Path $module 'packs\audio-tagger-macro') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $module 'module.json') -Value '{"id":"audio-tagger","version":"1.6.22"}'
Set-Content -LiteralPath (Join-Path $module 'packs\audio-tagger-macro\CURRENT') -Value 'DO NOT CHANGE'
$custom = Join-Path $module 'scripts\user.js'
New-Item -ItemType Directory -Path (Join-Path $module 'scripts\sync') -Force | Out-Null
Set-Content -LiteralPath $custom -Value 'custom'
$legacy = Join-Path $module 'scripts\sync\ClipTimeline.js'
$baseline = Join-Path $root 'dist\baseline-1.6.23\scripts\sync\ClipTimeline.js'
Set-Content -LiteralPath $legacy -Value 'edited'
try { & $installer @arguments -PlanOnly; throw 'Expected changed file guard' }
catch { if ($_ -notmatch 'locally modified') { throw } }
if (Test-Path -LiteralPath $baseline) { Copy-Item -LiteralPath $baseline -Destination $legacy -Force }
else { Remove-Item -LiteralPath $legacy }
function Get-FixtureFiles {
    Get-ChildItem -LiteralPath $module -Recurse -File | Sort-Object FullName | ForEach-Object {
        $_.FullName + ':' + (Get-FileHash -LiteralPath $_.FullName).Hash
    }
}
$before = @(Get-FixtureFiles)
& $installer @arguments -PlanOnly | Out-Null
try { & $installer @arguments; throw 'Expected stopped-world guard' }
catch { if ($_ -notmatch 'world is stopped') { throw } }
if (Compare-Object $before @(Get-FixtureFiles)) { throw 'Preflight changed files' }
& {
    function Copy-Item([string]$LiteralPath, [string]$Destination, [switch]$Force) {
        if ($LiteralPath -eq (Join-Path $root 'module.json')) { throw 'Simulated failure' }
        Microsoft.PowerShell.Management\Copy-Item @PSBoundParameters
    }
    try { & $installer @arguments -WorldStopped; throw 'Expected rollback' }
    catch { if ($_ -notmatch 'rolled back: Simulated failure') { throw } }
}
if (Compare-Object $before @(Get-FixtureFiles)) { throw 'Rollback mismatch' }
& $installer @arguments -WorldStopped
if (Test-Path -LiteralPath $legacy) { throw 'Obsolete file remains' }
if ((Get-Content -LiteralPath $custom) -ne 'custom') { throw 'Unowned file overwritten' }
$packs = @(Get-ChildItem -LiteralPath (Join-Path $module 'packs') -File -Recurse)
if ($packs.Count -ne 1 -or (Get-Content -LiteralPath $packs[0].FullName) -ne 'DO NOT CHANGE') { throw 'Packs changed' }
$after = @(Get-FixtureFiles)
& $installer @arguments -WorldStopped
if (Compare-Object $after @(Get-FixtureFiles)) { throw 'Second installation changed files' }
Write-Output 'PASS: preview, changed-file guard, stopped-world guard, rollback, retirement, unknown files, packs, repeat installation.'
