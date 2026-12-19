# start-dsh-web.ps1
# Hidden, idempotent launcher for the DeepSeek Harness web GUI.
#
# Two goals at once:
#   1. http://127.0.0.1:3080 keeps working exactly as before (loopback bind).
#   2. Phones/tablets on the same network can open http://<LAN-IP>:3080/ too.
# Reached by NOT moving the bind address: DSH stays on 127.0.0.1, lan-forward.mjs
# reverse-proxies each local address onto the loopback port and rewrites Host /
# same-origin Origin to the loopback authority DSH always trusts (cross-origin
# requests pass through unchanged and are still rejected). The relay follows
# network changes by itself (auto mode) - a new Wi-Fi or hotspot subnet needs no
# DSH restart and no user action.
#
# Manual use:   powershell -NoProfile -ExecutionPolicy Bypass -File start-dsh-web.ps1
# Dry run:      ... -DryRun                 (print the plan, start nothing)
# Restart now:  ... -Restart                (stop listener + relay, relaunch)
# Local only:   ... -Restart -NoLan         (original behaviour: no relay, no trust)
# Pin address:  ... -LanAddress 10.194.113.12

[CmdletBinding()]
param(
  [int]$Port = 3080,
  [string]$WorkDir = 'D:\Users\22856\Desktop\DeepSeek-Harness',
  [string]$LanAddress = '',
  [switch]$NoLan,
  [switch]$Restart,
  [switch]$NoWatch,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$autostartDir = Join-Path $env:USERPROFILE '.dsh\autostart'
$logFile      = Join-Path $autostartDir 'start-dsh-web.log'
$outLog       = Join-Path $autostartDir 'dsh-web.out.log'
$errLog       = Join-Path $autostartDir 'dsh-web.err.log'
$relayScript  = Join-Path $autostartDir 'lan-forward.mjs'
$relayPidFile = Join-Path $autostartDir 'lan-forward.pid'
$relayLog     = Join-Path $autostartDir 'lan-forward.log'
$relayOutLog  = Join-Path $autostartDir 'lan-forward.out.log'
$urlFile      = Join-Path $autostartDir 'lan-url.txt'
$announceScript = Join-Path $autostartDir 'lan-announce.mjs'
$announcePidFile = Join-Path $autostartDir 'lan-announce.pid'
$announceOutLog  = Join-Path $autostartDir 'lan-announce.out.log'
$announceErrLog  = Join-Path $autostartDir 'lan-announce.err.log'
# Addresses this DSH process was launched trusting. --trusted-host is a startup
# argument, so a network change (campus DHCP, a new hotspot subnet) needs a
# restart to be trusted; this file lets the next run say so out loud.
$addrsFile       = Join-Path $autostartDir 'lan-addrs.txt'
$watchScript     = Join-Path $autostartDir 'lan-watch.mjs'
$watchPidFile    = Join-Path $autostartDir 'lan-watch.pid'
$watchOutLog     = Join-Path $autostartDir 'lan-watch.out.log'
$watchErrLog     = Join-Path $autostartDir 'lan-watch.err.log'
New-Item -ItemType Directory -Force -Path $autostartDir | Out-Null

function Write-Log([string]$Message) {
  try {
    Add-Content -LiteralPath $logFile -Encoding UTF8 -Value ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message)
  } catch { }
}

function Test-DshUp([int]$PortNumber) {
  return (Test-TcpHost '127.0.0.1' $PortNumber 500)
}

function Test-TcpHost([string]$HostName, [int]$PortNumber, [int]$TimeoutMs = 500) {
  try {
    $client = [System.Net.Sockets.TcpClient]::new()
    $pending = $client.BeginConnect($HostName, $PortNumber, $null, $null)
    if (-not $pending.AsyncWaitHandle.WaitOne($TimeoutMs)) { $client.Close(); return $false }
    $client.EndConnect($pending)
    $client.Close()
    return $true
  } catch {
    return $false
  }
}

# Addresses phones may use: IPv4 on an up, non-virtual adapter that owns a
# default route. A laptop with Wi-Fi and Ethernet up serves both at once.
function Resolve-LanIPv4s {
  $found = New-Object System.Collections.Generic.List[string]
  try {
    Get-NetIPConfiguration -ErrorAction Stop | Where-Object {
      $_.NetAdapter.Status -eq 'Up' -and
      $_.IPv4DefaultGateway -and
      $_.IPv4Address -and
      $_.InterfaceAlias -notmatch 'Loopback|Tailscale|vEthernet|Hyper-V|VMware|VirtualBox'
    } | ForEach-Object {
      $ip = $_.IPv4Address[0].IPAddress
      if ($ip -and -not $ip.StartsWith('169.254.') -and -not $found.Contains($ip)) { $found.Add($ip) }
    }
  } catch { }

  if ($found.Count -eq 0) {
    try {
      [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
        Where-Object {
          $_.OperationalStatus -eq 'Up' -and
          $_.NetworkInterfaceType -in @('Wireless80211', 'Ethernet', 'GigabitEthernet', 'FastEthernetT')
        } | ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
        Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' -and -not $_.Address.IsLoopback } |
        ForEach-Object {
          $ip = $_.Address.ToString()
          if (-not $ip.StartsWith('169.254.') -and -not $found.Contains($ip)) { $found.Add($ip) }
        }
    } catch { }
  }

  return $found.ToArray()
}

# Addresses the Tailscale client hands out (100.64.0.0/10). They are reachable
# from any device on the same tailnet, including over 4G/5G, so they belong in
# the same trust list as the LAN ones. The interface only exists after login.
function Resolve-TailscaleIPv4s {
  $found = New-Object System.Collections.Generic.List[string]
  try {
    Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object {
      $_.IPAddress -match '^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.'
    } | ForEach-Object {
      $alias = ''
      try { $alias = (Get-NetAdapter -InterfaceIndex $_.InterfaceIndex -ErrorAction Stop).InterfaceDescription } catch { }
      $alias = "$alias $($_.InterfaceAlias)"
      if ($alias -match 'Tailscale' -and -not $found.Contains($_.IPAddress)) { $found.Add($_.IPAddress) }
    }
  } catch { }
  return $found.ToArray()
}

# Tailscale's service starts at boot, but the tailnet interface (100.x) appears a
# few seconds later. If DSH is launched at logon it would otherwise bake a
# listener/trusted-host list without the tailnet address and stay LAN-only until
# the next restart, so give it a bounded chance to come up first.
function Wait-TailscaleReady {
  param([int]$TimeoutSec = 90)
  $svc = Get-Service -Name 'Tailscale' -ErrorAction SilentlyContinue
  if (-not $svc -or $svc.Status -ne 'Running') { return }
  $tsExe = 'C:\Program Files\Tailscale\tailscale.exe'
  if (Test-Path -LiteralPath $tsExe) {
    $st = (& $tsExe status 2>&1 | Out-String)
    if ($st -match 'Logged out|NeedsLogin|no current Tailscale IPs') {
      Write-Log 'tailscale: service running but not signed in; skipping wait'
      return
    }
  }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $waited = 0
  while ((Get-Date) -lt $deadline) {
    if (@(Resolve-TailscaleIPv4s).Count -gt 0) {
      if ($waited -gt 0) { Write-Log ("tailscale: ready after {0}s" -f $waited) }
      return
    }
    if ($waited -eq 0) { Write-Log ("tailscale: waiting for tailnet address (up to {0}s)" -f $TimeoutSec) }
    Start-Sleep -Seconds 3
    $waited += 3
  }
  Write-Log ("tailscale: still no tailnet address after {0}s; continuing without it" -f $TimeoutSec)
}

function Get-AnnouncedUrl {
  if (-not (Test-Path -LiteralPath $outLog)) { return '' }
  $hit = Select-String -LiteralPath $outLog -Pattern 'dsh web:\s+(https?://\S+)' -AllMatches -ErrorAction SilentlyContinue |
    Select-Object -Last 1
  if ($hit -and $hit.Matches.Count -gt 0) { return $hit.Matches[0].Groups[1].Value }
  return ''
}

function Get-RelayPid {
  if (-not (Test-Path -LiteralPath $relayPidFile)) { return 0 }
  try { return [int](Get-Content -LiteralPath $relayPidFile -TotalCount 1) } catch { return 0 }
}

function Stop-Relay {
  $relayPid = Get-RelayPid
  if ($relayPid -le 0) { return }
  try {
    $proc = Get-Process -Id $relayPid -ErrorAction Stop
    if ($proc.ProcessName -like 'node*') {
      Stop-Process -Id $relayPid -Force -ErrorAction Stop
      Write-Log ("restart: stopped relay pid {0}" -f $relayPid)
    }
  } catch { }
  Remove-Item -LiteralPath $relayPidFile -Force -ErrorAction SilentlyContinue
}

function Start-Relay([string[]]$HostNames, [string]$NodeExe) {
  if (-not (Test-Path -LiteralPath $relayScript)) {
    Write-Log 'warn: lan-forward.mjs is missing; LAN access unavailable'
    return $false
  }
  $argv = @("`"$relayScript`"", 'auto', "$Port", '127.0.0.1', "$Port")
  try {
    $relay = Start-Process -FilePath $NodeExe -ArgumentList $argv -WorkingDirectory $autostartDir `
      -WindowStyle Hidden -PassThru -RedirectStandardOutput $relayOutLog -RedirectStandardError "$relayOutLog.err"
  } catch {
    Write-Log ("warn: relay launch failed: {0}" -f $_.Exception.Message)
    return $false
  }
  for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Milliseconds 500
    foreach ($hostName in $HostNames) {
      if (Test-TcpHost $hostName $Port 400) {
        Write-Log ("relay: {0}:{1} -> 127.0.0.1:{1} (pid {2})" -f $hostName, $Port, $relay.Id)
        return $true
      }
    }
    if ($relay.HasExited) { break }
  }
  Write-Log ("warn: relay did not come up on {0}:{1} (see lan-forward.log)" -f ($HostNames -join ','), $Port)
  if (Test-Path -LiteralPath $relayLog) {
    Get-Content -LiteralPath $relayLog -Tail 3 -ErrorAction SilentlyContinue | ForEach-Object { Write-Log ("relay: {0}" -f $_) }
  }
  return $false
}

function Get-AnnouncePid {
  if (-not (Test-Path -LiteralPath $announcePidFile)) { return 0 }
  try { return [int](Get-Content -LiteralPath $announcePidFile -TotalCount 1) } catch { return 0 }
}

function Stop-Announce {
  $announcePid = Get-AnnouncePid
  if ($announcePid -le 0) { return }
  try {
    $proc = Get-Process -Id $announcePid -ErrorAction Stop
    if ($proc.ProcessName -like 'node*') {
      Stop-Process -Id $announcePid -Force -ErrorAction Stop
      Write-Log ("restart: stopped announce pid {0}" -f $announcePid)
    }
  } catch { }
  Remove-Item -LiteralPath $announcePidFile -Force -ErrorAction SilentlyContinue
}

# A read-only page on the tailnet (port+1) that always shows the CURRENT LAN URL.
# The phone hosts the hotspot, so it re-randomizes 192.168.X.0/24 every time the
# hotspot restarts; the tailnet address never changes, so this is the one stable
# place to ask "what is today's LAN link?". Skipped when there is no tailnet.
function Start-Announce([string[]]$HostNames, [string]$NodeExe) {
  if (-not (Test-Path -LiteralPath $announceScript)) {
    Write-Log 'warn: lan-announce.mjs is missing; address board unavailable'
    return $false
  }
  $announcePort = $Port + 1
  $hostArg = if ($HostNames -contains 'auto') { 'auto-ts' } else { $HostNames -join ',' }
  $argv = @("`"$announceScript`"", "`"$hostArg`"", "$announcePort", "`"$urlFile`"", "`"$announcePidFile`"", "$Port")
  try {
    $proc = Start-Process -FilePath $NodeExe -ArgumentList $argv -WorkingDirectory $autostartDir `
      -WindowStyle Hidden -PassThru -RedirectStandardOutput $announceOutLog -RedirectStandardError $announceErrLog
  } catch {
    Write-Log ("warn: announce launch failed: {0}" -f $_.Exception.Message)
    return $false
  }
  $probeHosts = if ($hostArg -eq 'auto-ts') { @(Resolve-TailscaleIPv4s) } else { @($HostNames) }
  for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 500
    foreach ($hostName in $probeHosts) {
      if (Test-TcpHost $hostName $announcePort 300) {
        Write-Log ("announce: http://{0}:{1}/ (pid {2})" -f $hostName, $announcePort, $proc.Id)
        return $true
      }
    }
    if ($proc.HasExited) { break }
  }
  Write-Log ("warn: announce did not come up on {0}:{1} (see lan-announce.err.log)" -f ($probeHosts -join ','), $announcePort)
  return $false
}

function Get-WatchPid {
  if (-not (Test-Path -LiteralPath $watchPidFile)) { return 0 }
  try { return [int](Get-Content -LiteralPath $watchPidFile -TotalCount 1) } catch { return 0 }
}

# Watchdog for the loopback listener only: network changes are handled by the
# auto-following relay, so this no longer restarts DSH on a new address.
function Start-Watch([string]$NodeExe) {
  if ($NoWatch) { Write-Log 'watch: disabled by -NoWatch'; return $false }
  if (-not (Test-Path -LiteralPath $watchScript)) {
    Write-Log 'warn: lan-watch.mjs is missing; network changes will not be followed'
    return $false
  }
  $existing = Get-WatchPid
  if ($existing -gt 0) {
    try {
      $proc = Get-Process -Id $existing -ErrorAction Stop
      if ($proc.ProcessName -like 'node*') {
        Write-Log ("watch: already running (pid {0})" -f $existing)
        return $true
      }
    } catch { }
  }
  $argv = @("`"$watchScript`"", "$Port", "`"$autostartDir`"")
  try {
    $proc = Start-Process -FilePath $NodeExe -ArgumentList $argv -WorkingDirectory $autostartDir `
      -WindowStyle Hidden -PassThru -RedirectStandardOutput $watchOutLog -RedirectStandardError $watchErrLog
  } catch {
    Write-Log ("warn: watch launch failed: {0}" -f $_.Exception.Message)
    return $false
  }
  Start-Sleep -Milliseconds 800
  if ($proc.HasExited) {
    Write-Log 'warn: watch exited immediately (see lan-watch.err.log)'
    return $false
  }
  Write-Log ("watch: server watchdog running (pid {0})" -f $proc.Id)
  return $true
}

function Format-LanUrl([string]$LocalUrl, [string]$HostName) {
  return [regex]::Replace($LocalUrl, '^https?://[^/]+', "http://${HostName}:$Port")
}

# --- decide the mode --------------------------------------------------------
if ($DryRun) { Write-Log ("run: port={0} dryrun=True restart={1} nolan={2}" -f $Port, [bool]$Restart, [bool]$NoLan) }
else { Write-Log ("run: port={0} restart={1} nolan={2} user={3}" -f $Port, [bool]$Restart, [bool]$NoLan, $env:USERNAME) }

if ((Get-Process -Id $PID).SessionId -eq 0) {
  Write-Log 'skip: running in session 0 (no interactive user session yet)'
  if ($DryRun) { Write-Output 'SKIP: session 0' }
  exit 0
}

$lanAddrs = @()
$tsAddrs = @()
if (-not $NoLan) {
  if ($LanAddress) {
    $lanAddrs = @($LanAddress.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  } else {
    Wait-TailscaleReady
    $lanAddrs = @(Resolve-LanIPv4s)
    $tsAddrs = @(Resolve-TailscaleIPv4s)
    foreach ($ts in $tsAddrs) {
      if (-not ($lanAddrs -contains $ts)) { $lanAddrs += $ts }
    }
    if ($tsAddrs.Count -gt 0) { Write-Log ("tailscale: addresses {0}" -f ($tsAddrs -join ', ')) }
    else { Write-Log 'tailscale: not logged in (no 100.64/10 address)' }
  }
  if ($lanAddrs.Count -eq 0) { Write-Log 'lan: no LAN IPv4 detected; staying loopback-only' }
  else { Write-Log ("lan: addresses {0}" -f ($lanAddrs -join ', ')) }
}
$lanMode = $lanAddrs.Count -gt 0

# --- optional restart: free both listeners ----------------------------------
if ($Restart) {
  Stop-Relay
  Stop-Announce
  $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
  foreach ($c in $listeners) {
    try {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop
      Write-Log ("restart: stopped pid {0}" -f $c.OwningProcess)
    } catch {
      Write-Log ("restart: failed to stop pid {0}: {1}" -f $c.OwningProcess, $_.Exception.Message)
    }
  }
  if ($listeners.Count -gt 0) { Start-Sleep -Seconds 3 }
}

# --- already running? -------------------------------------------------------
if (-not $Restart -and (Test-DshUp $Port)) {
  Write-Log ("skip: 127.0.0.1:{0} already listening (server is up)" -f $Port)
  if ($DryRun) { Write-Output ("SKIP: 127.0.0.1:{0} already listening" -f $Port) }
  $existing = Get-AnnouncedUrl
  if ($existing) {
    if ($lanMode) { foreach ($a in $lanAddrs) { Write-Output ("LAN   : {0}" -f (Format-LanUrl $existing $a)) } }
    Write-Output ("LOCAL : {0}" -f $existing)
  }
  if (-not $DryRun) {
    # The server is up but the address board may be missing (killed, or started
    # before Tailscale was ready) - bring it up without touching the server.
    if ($tsAddrs.Count -gt 0) {
      $boardUp = @($tsAddrs | Where-Object { Test-TcpHost $_ ($Port + 1) 300 })
      if ($boardUp.Count -eq 0) {
        $lazyNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
        if (-not $lazyNode) { $lazyNode = 'D:\Program Files\nodejs\node.exe' }
        [void](Start-Announce @('auto') $lazyNode)
      }
    }
    if ($lanMode) {
      $anchorNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
      if (-not $anchorNode) { $anchorNode = 'D:\Program Files\nodejs\node.exe' }
      [void](Start-Watch $anchorNode)
      $relayPid = Get-RelayPid
      $relayAlive = $false
      if ($relayPid -gt 0) {
        try {
          $rp = Get-Process -Id $relayPid -ErrorAction Stop
          if ($rp.ProcessName -like 'node*') { $relayAlive = $true }
        } catch { }
      }
      if (-not $relayAlive) { [void](Start-Relay $lanAddrs $anchorNode) }
    }
  }
  exit 0
}

# --- resolve node -----------------------------------------------------------
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'D:\Program Files\nodejs\node.exe' }
if (-not (Test-Path -LiteralPath $node)) {
  Write-Log ("error: node.exe not found (tried PATH and {0})" -f $node)
  if ($DryRun) { Write-Output 'ERROR: node.exe not found' }
  exit 2
}

# --- resolve @deepseek-ai/dsh entry (npx cache, newest first) ---------------
$bin = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'npm-cache\_npx') -Directory -ErrorAction SilentlyContinue |
  ForEach-Object { Join-Path $_.FullName 'node_modules\@deepseek-ai\dsh\lib\bin.js' } |
  Where-Object { Test-Path -LiteralPath $_ } |
  ForEach-Object { Get-Item -LiteralPath $_ } |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

$useNpx = $false
if (-not $bin) {
  $npx = (Get-Command npx.cmd -ErrorAction SilentlyContinue).Source
  if ($npx) {
    $useNpx = $true
    Write-Log 'warn: no cached dsh package found; falling back to npx'
  } else {
    Write-Log 'error: neither cached dsh package nor npx found'
    exit 2
  }
}

$wd = $WorkDir
if (-not (Test-Path -LiteralPath $wd)) { $wd = $env:USERPROFILE }

# The listener stays on loopback; lan mode only declares the LAN authorities as
# trusted Hosts, which the /api fence and the cookie authority derivation need.
function New-LaunchSpec([switch]$WithLanTrust) {
  if ($useNpx) {
    $exe  = $npx
    $argv = @('-y', '@deepseek-ai/dsh', 'web', '--no-open', '--port', "$Port")
  } else {
    $exe  = $node
    $argv = @("`"$($bin.FullName)`"", 'web', '--no-open', '--port', "$Port")
  }
  if ($WithLanTrust -and $lanAddrs.Count -gt 0) {
    $argv += '--trusted-host'
    $argv += $lanAddrs
  }
  return [pscustomobject]@{ Exe = $exe; Args = $argv }
}

$spec = New-LaunchSpec -WithLanTrust:$lanMode

Write-Log ("resolved: exe={0} args={1} wd={2}" -f $spec.Exe, ($spec.Args -join ' '), $wd)
if ($DryRun) {
  Write-Output ("EXE  : {0}" -f $spec.Exe)
  Write-Output ("ARG  : {0}" -f ($spec.Args -join ' '))
  Write-Output ("WD   : {0}" -f $wd)
  Write-Output ("MODE : {0}" -f $(if ($lanMode) { "loopback bind + trusted-host({0}) + relay" -f ($lanAddrs -join ',') } else { 'loopback only' }))
  Write-Output ("LOCAL: http://127.0.0.1:{0}" -f $Port)
  foreach ($a in $lanAddrs) { Write-Output ("LAN  : http://{0}:{1}" -f $a, $Port) }
  Write-Output ("PORT : {0} (dsh up={1})" -f $Port, (Test-DshUp $Port))
  exit 0
}

# --- launch hidden, detached, with output captured -------------------------
function Start-Server($launchSpec) {
  # The DSH sandbox grants ACLs on its temp dir. This user's TEMP points at
  # D:\Temp, where SetNamedSecurityInfoW(GrantWrite) fails with Win32 5, so every
  # sandboxed shell command fails before it starts. Launch DSH with the temp
  # dir on C: (verified working); only this process and its children change.
  $dshTemp = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Temp' } else { Join-Path $env:USERPROFILE 'AppData\Local\Temp' }
  if (-not (Test-Path -LiteralPath $dshTemp)) { [void](New-Item -ItemType Directory -Force -Path $dshTemp) }
  $env:TEMP = $dshTemp
  $env:TMP = $dshTemp
  try {
    return Start-Process -FilePath $launchSpec.Exe -ArgumentList $launchSpec.Args `
      -WorkingDirectory $wd -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  } catch {
    # A locked log file must not cost the user their GUI.
    Write-Log ("warn: redirect failed ({0}); starting without capture" -f $_.Exception.Message)
    return Start-Process -FilePath $launchSpec.Exe -ArgumentList $launchSpec.Args `
      -WorkingDirectory $wd -WindowStyle Hidden -PassThru
  }
}

$proc = Start-Server $spec
Write-Log ("launched pid={0} args={1}" -f $proc.Id, ($spec.Args -join ' '))

# 'up' | 'exited' | 'timeout'. A slow start is not a failure: the first launch
# after an upgrade can take minutes (past runs took 38s and 155s), so only an
# early exit means the bind was refused.
function Wait-Listening([int]$seconds) {
  for ($i = 1; $i -le $seconds; $i++) {
    Start-Sleep -Seconds 1
    if (Test-DshUp $Port) { return 'up' }
    try { if ($proc.HasExited) { return 'exited' } } catch { }
  }
  if (Test-DshUp $Port) { return 'up' }
  return 'timeout'
}

$state = Wait-Listening 300

# Exited early (stale shim, bad flag, port conflict)? Retry once without the LAN
# trust flag so the local GUI always comes back.
if ($state -eq 'exited' -and $lanMode) {
  Write-Log ("warn: exited before listening (exit={0}); retrying loopback-only" -f $proc.ExitCode)
  Start-Sleep -Seconds 2
  $lanMode = $false
  $lanAddrs = @()
  $spec = New-LaunchSpec
  $proc = Start-Server $spec
  Write-Log ("relaunched pid={0} loopback-only" -f $proc.Id)
  $state = Wait-Listening 300
}

if ($state -eq 'exited') {
  Write-Log ("error: process exited before listening (exit={0})" -f $proc.ExitCode)
  if (Test-Path -LiteralPath $errLog) {
    Get-Content -LiteralPath $errLog -Tail 8 -ErrorAction SilentlyContinue | ForEach-Object { Write-Log ("stderr: {0}" -f $_) }
  }
  exit 3
}

if ($state -eq 'timeout') {
  Write-Log ("warn: not listening after 300s but pid {0} is alive; leaving it running" -f $proc.Id)
  exit 4
}

Write-Log ("ok: pid={0} listening on 127.0.0.1:{1}" -f $proc.Id, $Port)

# --- expose the LAN addresses (relay runs beside the listener) --------------
if ($lanMode) {
  $already = @($lanAddrs | Where-Object { Test-TcpHost $_ $Port 400 })
  if ($already.Count -eq $lanAddrs.Count) {
    Write-Log ("relay: already served on {0}" -f ($lanAddrs -join ', '))
  } else {
    if ($already.Count -gt 0) { Stop-Relay; Start-Sleep -Milliseconds 500 }
    [void](Start-Relay $lanAddrs $node)
  }
  if ($tsAddrs.Count -gt 0) { [void](Start-Announce @('auto') $node) }
  else { Write-Log 'announce: skipped (no tailnet address)' }
}

# --- publish the access URLs ------------------------------------------------
# The printed URL carries this process's token (global to the process, not bound
# to an authority), and every LAN host is a trusted authority, so one token works
# on all URLs. lan-url.txt lists the phone URLs first.
$localUrl = ''
for ($i = 0; $i -lt 180; $i++) {
  $localUrl = Get-AnnouncedUrl
  if ($localUrl) { break }
  Start-Sleep -Seconds 1
}

if ($localUrl) {
  $lanUrls = @()
  if ($lanMode) { foreach ($a in $lanAddrs) { $lanUrls += (Format-LanUrl $localUrl $a) } }
  Write-Log ("url local: {0}" -f $localUrl)
  foreach ($u in $lanUrls) { Write-Log ("url lan  : {0}" -f $u) }
  Set-Content -LiteralPath $urlFile -Encoding ASCII -Value (@($lanUrls) + @($localUrl))
  if ($lanMode) { Set-Content -LiteralPath $addrsFile -Encoding ASCII -Value @($lanAddrs) }
  elseif (Test-Path -LiteralPath $addrsFile) { Remove-Item -LiteralPath $addrsFile -Force -ErrorAction SilentlyContinue }
  $forClipboard = if ($lanUrls.Count -gt 0) { $lanUrls[0] } else { $localUrl }
  try { Set-Clipboard -Value $forClipboard } catch { }
  foreach ($u in $lanUrls) { Write-Output ("LAN   : {0}" -f $u) }
  Write-Output ("LOCAL : {0}" -f $localUrl)
} else {
  Write-Log 'warn: server is listening but no URL line was captured (see dsh-web.out.log)'
  if (Test-Path -LiteralPath $outLog) {
    Get-Content -LiteralPath $outLog -Tail 5 -ErrorAction SilentlyContinue | ForEach-Object { Write-Log ("stdout: {0}" -f $_) }
  }
}

# --- follow later network changes -------------------------------------------
[void](Start-Watch $node)

exit 0
