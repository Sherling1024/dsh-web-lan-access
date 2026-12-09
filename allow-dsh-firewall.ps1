# allow-dsh-firewall.ps1
# Adds an inbound TCP rule for the DSH web port so phones/tablets on the same
# network can reach it. Run this ONLY if the phone still cannot connect while
# both listeners are up (check with: Get-NetTCPConnection -LocalPort 3080 -State Listen).
#
# It needs administrator rights: right-click -> Run with PowerShell, or run it
# from an elevated prompt and accept the UAC prompt.
#
# Remove the rule again:
#   netsh advfirewall firewall delete rule name="DSH Web 3080"

[CmdletBinding()]
param(
  [int]$Port = 3080,
  [string]$RuleName = ''
)

if (-not $RuleName) { $RuleName = "DSH Web $Port" }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
  Write-Host "Elevating for firewall change (UAC prompt follows)..."
  $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Port', "$Port", '-RuleName', "`"$RuleName`"")
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argv
  exit 0
}

Write-Host "Adding inbound rule '$RuleName' (TCP $Port, all profiles)..."
if (Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue) {
  Write-Host "Rule already exists; refreshing it."
  Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
}

New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort $Port -Profile Any -ErrorAction Stop | Out-Null

Write-Host ""
Write-Host "OK. Current rule:"
Get-NetFirewallRule -DisplayName $RuleName |
  Select-Object DisplayName, Enabled, Direction, Action, Profile |
  Format-List

Write-Host "Test from the phone with the URL in lan-url.txt."
Write-Host ""
Read-Host "Press Enter to close"
