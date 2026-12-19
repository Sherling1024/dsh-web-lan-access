# block-tailscale-peer.ps1
# Blocks ALL inbound traffic (any protocol / port / profile) from the given
# Tailscale peer address(es) with a Windows Firewall block rule.
#
# Must be run from an elevated PowerShell (Administrator):
#   .\block-tailscale-peer.ps1 -RuleName "Block desktop-f0kr320" -Addresses 100.119.136.27,fd7a:115c:a1e0::64fd:881c
# Remove the rule again:
#   .\block-tailscale-peer.ps1 -RuleName "Block desktop-f0kr320" -Remove

[CmdletBinding()]
param(
  [string[]]$Addresses = @(),
  [string]$RuleName = 'Block tailscale peer',
  [switch]$Remove,
  # Stop the running address-board process (lan-announce.pid) so the next
  # launcher run starts it with fresh code / the new tailnet address.
  [switch]$RestartAnnounce
)

$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  throw 'This script must be run from an elevated PowerShell (Administrator).'
}

if ($RestartAnnounce) {
  $pidFile = Join-Path $PSScriptRoot 'lan-announce.pid'
  if (Test-Path -LiteralPath $pidFile) {
    try {
      $announcePid = [int](Get-Content -LiteralPath $pidFile -TotalCount 1)
      if ($announcePid -gt 0) {
        $proc = Get-Process -Id $announcePid -ErrorAction Stop
        if ($proc.ProcessName -like 'node*') {
          Stop-Process -Id $announcePid -Force
          Write-Output "Stopped announce pid $announcePid"
        }
      }
    } catch {
      Write-Output "Announce process not running: $($_.Exception.Message)"
    }
  }
}

if ($Remove) {
  $existing = @(Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue)
  if ($existing.Count -eq 0) {
    Write-Output "No rule named '$RuleName'."
  } else {
    $existing | Remove-NetFirewallRule
    Write-Output "Removed rule '$RuleName'."
  }
  return
}

if (-not $Addresses -or $Addresses.Count -eq 0) {
  throw 'Addresses is required (or use -Remove).'
}

Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Action Block -Protocol Any `
  -Profile Any -RemoteAddress $Addresses -Enabled True | Out-Null

$rule = Get-NetFirewallRule -DisplayName $RuleName
$af = $rule | Get-NetFirewallAddressFilter
$pf = $rule | Get-NetFirewallPortFilter
Write-Output ("Rule '{0}': Direction={1} Action={2} Enabled={3} Profile={4} Protocol={5} RemoteAddress={6}" -f `
  $RuleName, $rule.Direction, $rule.Action, $rule.Enabled, $rule.Profile, $pf.Protocol, ($af.RemoteAddress -join ','))
