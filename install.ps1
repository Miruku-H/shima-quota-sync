<#
.SYNOPSIS
Installs shima-quota-sync as an official zero-UI Antigravity background sidecar plugin.

.DESCRIPTION
Copies the plugin files into %USERPROFILE%\.gemini\config\plugins\shima-quota-sync.
Never modifies other installed plugins or Antigravity's config.json.
Pass -WithShortcut to opt in to configuring Antigravity .lnk shortcuts for CDP fallback.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = '',
    [switch]$WithShortcut,
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-NodeVersion {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        throw 'Node.js >= 22.0.0 is required, but `node` was not found on PATH.'
    }
    $verText = (& $nodeCmd.Source -v).Trim()
    if ($verText -notmatch '^v(\d+)\.') {
        throw "Unable to parse Node.js version: $verText"
    }
    $major = [int]$Matches[1]
    if ($major -lt 22) {
        throw "Node.js >= 22.0.0 is required (found $verText)."
    }
    return $verText
}

$sourceRoot = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        throw 'USERPROFILE environment variable is not set; specify -InstallDir explicitly.'
    }
    $InstallDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\shima-quota-sync'
}

$resolvedTarget = [System.IO.Path]::GetFullPath($InstallDir)
$resolvedSource = [System.IO.Path]::GetFullPath($sourceRoot)

if ($resolvedTarget -eq [System.IO.Path]::GetPathRoot($resolvedTarget)) {
    throw "Refusing to install into a drive root: $resolvedTarget"
}
if ($env:USERPROFILE -and ($resolvedTarget.TrimEnd('\') -ieq [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\'))) {
    throw "Refusing to install directly into the user profile root: $resolvedTarget"
}
if (-not $Force -and ((Split-Path -Leaf $resolvedTarget) -ine 'shima-quota-sync')) {
    throw "Install directory must end with 'shima-quota-sync' (pass -Force to override): $resolvedTarget"
}
if ($resolvedTarget.TrimEnd('\') -ieq $resolvedSource.TrimEnd('\')) {
    throw 'Install directory cannot be the same as the source repository directory.'
}

$nodeVersion = Assert-NodeVersion

$requiredFiles = @('plugin.json', 'package.json', 'LICENSE', 'README.md', 'README.en.md')
$requiredDirs = @('lib', 'bin', 'sidecars')

foreach ($f in $requiredFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $resolvedSource $f))) {
        throw "Source file missing: $f"
    }
}
foreach ($d in $requiredDirs) {
    if (-not (Test-Path -LiteralPath (Join-Path $resolvedSource $d))) {
        throw "Source directory missing: $d"
    }
}

New-Item -ItemType Directory -Path $resolvedTarget -Force | Out-Null

foreach ($f in $requiredFiles) {
    Copy-Item -LiteralPath (Join-Path $resolvedSource $f) -Destination (Join-Path $resolvedTarget $f) -Force
}

foreach ($d in $requiredDirs) {
    $srcSub = Join-Path $resolvedSource $d
    $destSub = Join-Path $resolvedTarget $d
    # Update in place: a running sidecar keeps sidecars\quota-sync as its working directory,
    # so deleting the folder fails halfway and leaves it empty. Overwrite files instead and
    # prune only files that no longer exist upstream.
    New-Item -ItemType Directory -Path $destSub -Force | Out-Null
    Get-ChildItem -LiteralPath $srcSub -Recurse -Force | ForEach-Object {
        $relative = $_.FullName.Substring($srcSub.Length).TrimStart('\', '/')
        $targetPath = Join-Path $destSub $relative
        if ($_.PSIsContainer) {
            New-Item -ItemType Directory -Path $targetPath -Force | Out-Null
        } else {
            Copy-Item -LiteralPath $_.FullName -Destination $targetPath -Force
        }
    }
    Get-ChildItem -LiteralPath $destSub -Recurse -File -Force | ForEach-Object {
        $relative = $_.FullName.Substring($destSub.Length).TrimStart('\', '/')
        if (-not (Test-Path -LiteralPath (Join-Path $srcSub $relative))) {
            Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
        }
    }
}

Write-Host "Installed shima-quota-sync (Node $nodeVersion) to:" -ForegroundColor Green
Write-Host "  $resolvedTarget"

if ($WithShortcut) {
    $shortcutScript = Join-Path $resolvedSource 'setup-shortcut.ps1'
    if (Test-Path -LiteralPath $shortcutScript) {
        Write-Host ''
        Write-Host 'Configuring Antigravity shortcuts for opt-in CDP fallback...' -ForegroundColor Cyan
        & $shortcutScript
    }
}

Write-Host ''
Write-Host 'Next steps:' -ForegroundColor Cyan
Write-Host '  1. Restart Antigravity so the background sidecar plugin starts automatically.'
Write-Host '  2. Or run standalone without plugin mode:'
Write-Host "     node `"$resolvedTarget\bin\shima-quota-sync.mjs`" --daemon"
Write-Host '  3. Check status at any time:'
Write-Host "     node `"$resolvedTarget\bin\shima-quota-sync.mjs`" --status"
