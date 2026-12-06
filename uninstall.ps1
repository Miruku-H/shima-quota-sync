<#
.SYNOPSIS
Cleanly removes the shima-quota-sync Antigravity plugin installation.

.DESCRIPTION
Removes only the shima-quota-sync plugin directory (and optionally its own
plugin_data directory when -RemoveData is explicitly specified).
Intentionally leaves all other plugins, config.json, and desktop/Start Menu
shortcuts and launch flags completely untouched.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = '',
    [switch]$RemoveData
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        throw 'USERPROFILE environment variable is not set; specify -InstallDir explicitly.'
    }
    $InstallDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\shima-quota-sync'
}

$resolvedTarget = [System.IO.Path]::GetFullPath($InstallDir)

if ((Split-Path -Leaf $resolvedTarget) -ine 'shima-quota-sync') {
    throw "Refusing to uninstall non-shima-quota-sync directory: $resolvedTarget"
}

if (Test-Path -LiteralPath $resolvedTarget) {
    $manifestPath = Join-Path $resolvedTarget 'plugin.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        throw "Refusing to remove directory without plugin.json: $resolvedTarget"
    }
    $manifestText = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
    $manifest = $manifestText | ConvertFrom-Json
    if ($manifest.name -ne 'shima-quota-sync') {
        throw "Refusing to remove directory whose plugin.json name is '$($manifest.name)'."
    }

    Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
    Write-Host "Removed shima-quota-sync plugin from:" -ForegroundColor Green
    Write-Host "  $resolvedTarget"
} else {
    Write-Host "Plugin directory not found (already uninstalled): $resolvedTarget" -ForegroundColor Yellow
}

if ($RemoveData) {
    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        throw 'USERPROFILE environment variable is not set; cannot locate plugin_data directory.'
    }
    $dataDir = [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\shima-quota-sync'))
    if ((Split-Path -Leaf $dataDir) -ine 'shima-quota-sync') {
        throw "Refusing to remove unexpected data directory: $dataDir"
    }
    if (Test-Path -LiteralPath $dataDir) {
        Remove-Item -LiteralPath $dataDir -Recurse -Force
        Write-Host "Removed shima-quota-sync data directory:" -ForegroundColor Green
        Write-Host "  $dataDir"
    } else {
        Write-Host "Data directory not found: $dataDir" -ForegroundColor Yellow
    }
} else {
    Write-Host 'Local quota snapshot data was preserved (pass -RemoveData to delete it too).'
}

Write-Host 'Other plugins, config.json, and Antigravity shortcuts were not modified.'
