// lan-watch.mjs - follow the network so the LAN link keeps working.
//
// The one thing that cannot be changed at runtime is DSH's `--trusted-host`
// list: it is a startup argument, and `/api` answers 403 to any authority that
// was not trusted at launch. So when the machine moves to a new network
// (campus DHCP, a hotspot with a fresh subnet), the only fix is a restart.
// This watcher notices, waits for the address to settle, and then does that one
// restart - with a cooldown so it can never turn into a restart loop.
//
// Usage: node lan-watch.mjs <dshPort> <autostartDir> [pollSeconds] [stableSeconds] [cooldownSeconds]

import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const [, , portArg, dirArg, pollArg, stableArg, cooldownArg] = process.argv
const dshPort = Number(portArg) || 3080
const dir = dirArg ?? path.join(process.env.USERPROFILE ?? '.', '.dsh', 'autostart')
const pollSeconds = Number(pollArg) || 10
const stableSeconds = Number(stableArg) || 25
const cooldownSeconds = Number(cooldownArg) || 300

const logFile = path.join(dir, 'lan-watch.log')
const pidFile = path.join(dir, 'lan-watch.pid')
const trustedFile = path.join(dir, 'lan-addrs.txt')
const cooldownFile = path.join(dir, 'lan-watch.cooldown')
const launcher = path.join(dir, 'start-dsh-web.ps1')

const SKIP_IFACE = /vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Bluetooth|Teredo|isatap|VPN|TAP-/i
const TAILNET = /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./
const isTailnet = (address) => TAILNET.test(address)

function log(message) {
  const line = `${new Date().toLocaleString('sv-SE')} ${message}`
  console.log(line)
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) fs.truncateSync(logFile, 0)
    fs.appendFileSync(logFile, line + '\n')
  } catch { }
}

function currentLan() {
  const out = []
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (SKIP_IFACE.test(name)) continue
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (entry.address.startsWith('169.254.')) continue
      if (isTailnet(entry.address)) continue
      out.push(entry.address)
    }
  }
  return out.sort()
}

function trustedLan() {
  try {
    return fs.readFileSync(trustedFile, 'utf8')
      .split(/\r?\n/).map((s) => s.trim())
      .filter((s) => s && !isTailnet(s))
      .sort()
  } catch {
    return null // never launched with this version: nothing to compare against
  }
}

function serverUp() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: dshPort })
    const done = (ok) => { socket.removeAllListeners(); socket.destroy(); resolve(ok) }
    socket.setTimeout(700)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function cooling() {
  try {
    const last = Number(fs.readFileSync(cooldownFile, 'utf8').trim())
    return Number.isFinite(last) && Date.now() - last < cooldownSeconds * 1000
  } catch {
    return false
  }
}

function restart(reason) {
  if (cooling()) {
    log(`hold: ${reason} (cooldown ${cooldownSeconds}s not expired)`)
    return
  }
  try { fs.writeFileSync(cooldownFile, String(Date.now())) } catch { }
  log(`restart: ${reason}`)
  try {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-Restart',
    ], { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
  } catch (err) {
    log(`restart failed: ${err.message}`)
  }
}

// Single instance: if the recorded pid is alive and runs this script, stand down.
try {
  const other = Number(fs.readFileSync(pidFile, 'utf8').trim())
  if (other > 0 && other !== process.pid) {
    try { process.kill(other, 0); log(`another watcher is alive (pid ${other}); exiting`); process.exit(0) } catch { }
  }
} catch { }
try { fs.writeFileSync(pidFile, String(process.pid)) } catch { }

log(`watch: port ${dshPort}, poll ${pollSeconds}s, stable ${stableSeconds}s, cooldown ${cooldownSeconds}s`)

let stableKey = ''
let stableSince = 0
let downSince = 0
let lastReported = ''

async function tick() {
  const up = await serverUp()
  const now = Date.now()

  if (!up) {
    if (downSince === 0) downSince = now
    else if (now - downSince > 60_000) {
      downSince = now
      restart(`server is not answering on 127.0.0.1:${dshPort} for a minute`)
    }
    return
  }
  downSince = 0

  const current = currentLan()
  const trusted = trustedLan()
  if (trusted === null) return // the launcher has not recorded a trusted set yet

  const key = current.join(',')
  if (key === trusted.join(',')) {
    stableKey = ''
    if (lastReported !== 'in-sync') { lastReported = 'in-sync'; log(`in sync: [${key || 'no lan address'}]`) }
    return
  }

  if (key !== stableKey) {
    stableKey = key
    stableSince = now
    log(`change: trusted [${trusted.join(',')}] -> now [${key || 'none'}]; waiting ${stableSeconds}s to settle`)
    return
  }
  if (now - stableSince < stableSeconds * 1000) return

  lastReported = ''
  stableKey = ''
  restart(`network settled on [${key || 'no lan address'}], trusted set was [${trusted.join(',')}]`)
}

setInterval(() => { tick().catch((err) => log(`tick error: ${err.message}`)) }, pollSeconds * 1000)
tick().catch((err) => log(`tick error: ${err.message}`))

function shutdown() {
  try { fs.unlinkSync(pidFile) } catch { }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('exit', () => { try { fs.unlinkSync(pidFile) } catch { } })
