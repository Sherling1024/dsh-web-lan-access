// lan-watch.mjs - make sure the loopback DSH listener stays alive.
//
// Network changes (campus DHCP, a fresh hotspot subnet) no longer need a DSH
// restart: lan-forward.mjs follows the interface addresses itself and rewrites
// Host/Origin to the loopback authority the server always trusts. So the only
// remaining job here is the watchdog: if 127.0.0.1:<port> stops answering for a
// minute, ask the launcher to restart DSH (cooldown prevents a restart loop).
//
// Usage: node lan-watch.mjs <dshPort> <autostartDir> [pollSeconds] [stableSeconds] [cooldownSeconds]

import net from 'node:net'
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
const cooldownFile = path.join(dir, 'lan-watch.cooldown')
const launcher = path.join(dir, 'start-dsh-web.ps1')

function log(message) {
  const line = `${new Date().toLocaleString('sv-SE')} ${message}`
  console.log(line)
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) fs.truncateSync(logFile, 0)
    fs.appendFileSync(logFile, line + '\n')
  } catch { }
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
    if (lastReported !== 'down') { lastReported = 'down'; log(`server down: 127.0.0.1:${dshPort} not answering`) }
    return
  }
  downSince = 0
  if (lastReported !== 'up') { lastReported = 'up'; log(`server up: 127.0.0.1:${dshPort}`) }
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
