<#
.SYNOPSIS
Opt-in Windows shortcut helper to add, check, or restore --remote-debugging-port=0
on Antigravity .lnk shortcuts for CDP fallback mode.

.DESCRIPTION
When running shima-quota-sync standalone or without third-party plugins that enable
Antigravity's DevTools port, this opt-in script adds --remote-debugging-port=0 to
Antigravity.exe .lnk shortcuts and records the original arguments so -Restore can
revert only shortcuts modified by this script.

.PARAMETER Check
Read-only check: inspects Antigravity shortcuts and reports whether the flag is set.

.PARAMETER Restore
Restores original arguments only for shortcuts recorded in the backup state file.

.PARAMETER SearchDirs
Optional override list of directories to scan for .lnk shortcuts.

.PARAMETER StateFile
Optional override path for the JSON backup state file.
#>
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Restore,
    [string[]]$SearchDirs = @(),
    [string]$StateFile = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($Check -and $Restore) {
    throw 'Cannot combine -Check and -Restore in the same invocation.'
}

$debugFlagPattern = '(?:^|\s)--remote-debugging-port(?:=\S+|\s+\d+|\b)'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if ([string]::IsNullOrWhiteSpace($StateFile)) {
    $baseHome = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
    $StateFile = Join-Path $baseHome '.gemini\antigravity\plugin_data\shima-quota-sync\shortcut-backup.json'
}

function Read-BackupState([string]$path) {
    $map = @{}
    if (-not (Test-Path -LiteralPath $path)) {
        return $map
    }
    try {
        $raw = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
        $parsed = $raw | ConvertFrom-Json
        if ($parsed -and $parsed.shortcuts) {
            foreach ($prop in $parsed.shortcuts.PSObject.Properties) {
                $map[$prop.Name] = [string]$prop.Value
            }
        }
    } catch {
        # Treat unreadable state as empty rather than crashing read-only checks.
    }
    return $map
}

function Write-BackupState([string]$path, [hashtable]$map) {
    $dir = Split-Path -Parent $path
    if (-not [string]::IsNullOrWhiteSpace($dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    if ($map.Count -eq 0) {
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Force
        }
        return
    }
    $payload = [ordered]@{
        schemaVersion = 1
        updatedAt = (Get-Date).ToUniversalTime().ToString('o')
        shortcuts = $map
    }
    $json = ($payload | ConvertTo-Json -Depth 4) + "`n"
    $tmp = "$path.tmp-$PID"
    [System.IO.File]::WriteAllText($tmp, $json, $utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $path -Force
}

function Get-DefaultSearchDirs {
    $candidates = @()
    foreach ($folder in @('Desktop', 'CommonDesktopDirectory', 'Programs', 'CommonPrograms')) {
        try {
            $p = [Environment]::GetFolderPath($folder)
            if (-not [string]::IsNullOrWhiteSpace($p)) { $candidates += $p }
        } catch {}
    }
    try {
        $appData = [Environment]::GetFolderPath('ApplicationData')
        if (-not [string]::IsNullOrWhiteSpace($appData)) {
            $candidates += (Join-Path $appData 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
        }
    } catch {}
    return @($candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique)
}

function Get-AntigravityShortcuts([string[]]$dirs) {
    $lnkPaths = @()
    foreach ($d in $dirs) {
        if (-not (Test-Path -LiteralPath $d)) { continue }
        try {
            Get-ChildItem -LiteralPath $d -File -Filter '*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
                $lnkPaths += $_.FullName
            }
            Get-ChildItem -LiteralPath $d -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '(?i)^antigravity$' } | ForEach-Object {
                Get-ChildItem -LiteralPath $_.FullName -File -Filter '*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
                    $lnkPaths += $_.FullName
                }
            }
        } catch {}
    }

    $ws = New-Object -ComObject WScript.Shell
    $results = @()
    foreach ($p in ($lnkPaths | Select-Object -Unique)) {
        try {
            $sc = $ws.CreateShortcut($p)
            $target = [string]$sc.TargetPath
            if ([string]::IsNullOrWhiteSpace($target)) { continue }
            $leaf = Split-Path -Leaf $target
            if ($leaf -match '(?i)^antigravity\.exe$') {
                $argsText = [string]$sc.Arguments
                $hasFlag = $argsText -match $debugFlagPattern
                $results += [PSCustomObject]@{
                    Path = $p
                    HasDebugPortFlag = [bool]$hasFlag
                    Arguments = $argsText
                }
            }
        } catch {}
    }
    return $results
}

if ($Restore) {
    $state = Read-BackupState $StateFile
    if ($state.Count -eq 0) {
        $summary = [ordered]@{
            mode = 'restore'
            restored = 0
            skipped = 0
            note = 'No shortcut backup entries recorded by setup-shortcut.ps1.'
        }
        Write-Output ($summary | ConvertTo-Json -Depth 4)
        exit 0
    }

    $ws = New-Object -ComObject WScript.Shell
    $restoredCount = 0
    $skippedCount = 0
    $remaining = @{}

    foreach ($entry in $state.GetEnumerator()) {
        $lnkPath = [string]$entry.Key
        $origArgs = [string]$entry.Value
        if (-not (Test-Path -LiteralPath $lnkPath)) {
            $skippedCount++
            continue
        }
        try {
            $sc = $ws.CreateShortcut($lnkPath)
            $leaf = Split-Path -Leaf ([string]$sc.TargetPath)
            if ($leaf -notmatch '(?i)^antigravity\.exe$') {
                $skippedCount++
                $remaining[$lnkPath] = $origArgs
                continue
            }
            $sc.Arguments = $origArgs
            $sc.Save()
            $restoredCount++
        } catch {
            $skippedCount++
            $remaining[$lnkPath] = $origArgs
        }
    }

    Write-BackupState $StateFile $remaining
    $summary = [ordered]@{
        mode = 'restore'
        restored = $restoredCount
        skipped = $skippedCount
    }
    Write-Output ($summary | ConvertTo-Json -Depth 4)
    exit 0
}

$dirsToScan = if ($SearchDirs -and $SearchDirs.Count -gt 0) { $SearchDirs } else { Get-DefaultSearchDirs }
$found = @(Get-AntigravityShortcuts $dirsToScan)

if ($Check) {
    $configured = @($found | Where-Object { $_.HasDebugPortFlag }).Count
    $missing = $found.Count - $configured
    $summary = [ordered]@{
        mode = 'check'
        found = $found.Count
        configured = $configured
        missing = $missing
        shortcuts = @($found | ForEach-Object {
            [ordered]@{
                name = Split-Path -Leaf $_.Path
                hasDebugPortFlag = $_.HasDebugPortFlag
            }
        })
    }
    Write-Output ($summary | ConvertTo-Json -Depth 4)
    if ($found.Count -eq 0) { exit 2 }
    if ($missing -gt 0) { exit 1 }
    exit 0
}

$state = Read-BackupState $StateFile
$ws = New-Object -ComObject WScript.Shell
$updatedCount = 0
$alreadyCount = 0
$failedCount = 0

foreach ($item in $found) {
    if ($item.HasDebugPortFlag) {
        $alreadyCount++
        continue
    }
    try {
        $sc = $ws.CreateShortcut($item.Path)
        $origArgs = [string]$sc.Arguments
        if (-not $state.ContainsKey($item.Path)) {
            $state[$item.Path] = $origArgs
        }
        $sc.Arguments = ($origArgs + ' --remote-debugging-port=0').Trim()
        $sc.Save()
        $updatedCount++
    } catch {
        $failedCount++
    }
}

if ($updatedCount -gt 0) {
    Write-BackupState $StateFile $state
}

$result = [ordered]@{
    mode = 'apply'
    found = $found.Count
    updated = $updatedCount
    alreadyConfigured = $alreadyCount
    failed = $failedCount
}
Write-Output ($result | ConvertTo-Json -Depth 4)
if ($failedCount -gt 0) { exit 1 }
exit 0
