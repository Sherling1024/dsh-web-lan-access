# install-autostart.ps1
# Registers (or removes) a per-user autostart entry: at logon Windows runs a tiny
# VBScript that launches start-dsh-web.ps1 hidden, so the GUI comes up silently.
#
#   powershell -ExecutionPolicy Bypass -File install-autostart.ps1
#   powershell -ExecutionPolicy Bypass -File install-autostart.ps1 -Remove
#
# No administrator rights needed: the entry lives in the current user's Startup
# folder. It only starts the GUI when you log on (not a machine-wide service).

[CmdletBinding()]
param(
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$launcher = Join-Path $here 'start-dsh-web.ps1'
$startupDir = [Environment]::GetFolderPath('Startup')
$entry = Join-Path $startupDir 'dsh-web-autostart.vbs'

if ($Remove) {
  if (Test-Path -LiteralPath $entry) {
    Remove-Item -LiteralPath $entry -Force
    Write-Host "Removed: $entry"
  } else {
    Write-Host "Nothing to remove: $entry does not exist."
  }
  exit 0
}

if (-not (Test-Path -LiteralPath $launcher)) {
  throw "start-dsh-web.ps1 not found next to this script ($here)"
}

$vbs = @"
' dsh-web-autostart.vbs - silent launcher for the DSH web GUI (generated)
Option Explicit
Dim shell, cmd
Set shell = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$launcher"""
shell.Run cmd, 0, False
"@

New-Item -ItemType Directory -Force -Path $startupDir | Out-Null
Set-Content -LiteralPath $entry -Encoding ASCII -Value $vbs

Write-Host "Installed: $entry"
Write-Host "It runs at every logon:"
Write-Host "  $launcher"
Write-Host ""
Write-Host "Start it now without logging off:"
Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$launcher`""
Write-Host ""
Write-Host "Remove it again:"
Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Remove"
