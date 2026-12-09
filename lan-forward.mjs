// lan-forward.mjs — expose the loopback-bound DSH web listener on LAN addresses.
//
// Why a byte-level TCP relay instead of an HTTP proxy: DSH derives the browser
// cookie from the request's Host header (`requestAudience`) and its /api fence
// accepts the Host only when it names loopback, the listener's bind address, or
// a declared `--trusted-host` authority. Forwarding TCP verbatim keeps Host and
// Origin exactly as the browser sent them, so a phone gets a cookie bound to the
// LAN authority while the local browser keeps working against 127.0.0.1 with its
// own cookie. Rewriting Host/Origin in a reverse proxy would break the
// same-authority Origin check (403).
//
// Usage: node lan-forward.mjs <listenHosts,comma,separated> <listenPort> <targetHost> <targetPort>
// Binds every listed address so the same port works on Wi-Fi and Ethernet at
// once. Writes lan-forward.pid next to this file while any listener is up.

import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pidFile = path.join(here, 'lan-forward.pid')
const logFile = path.join(here, 'lan-forward.log')

const [rawListenHosts, listenPortRaw, targetHost, targetPortRaw] = process.argv.slice(2)
const listenHosts = (rawListenHosts ?? '').split(',').map((h) => h.trim()).filter(Boolean)
const listenPort = Number(listenPortRaw)
const targetPort = Number(targetPortRaw)

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`
  try { fs.appendFileSync(logFile, line) } catch { /* logging must never break forwarding */ }
}

if (listenHosts.length === 0 || !Number.isInteger(listenPort) || !targetHost || !Number.isInteger(targetPort)) {
  log('error: usage: node lan-forward.mjs <listenHosts,comma,separated> <listenPort> <targetHost> <targetPort>')
  process.exit(2)
}

/** One relay bound to one address; retries the bind until the address exists. */
function serve(host) {
  let server = null
  let attempt = 0

  const start = () => {
    attempt += 1
    server = net.createServer((socket) => {
      socket.setNoDelay(true)
      const upstream = net.connect({ host: targetHost, port: targetPort })
      upstream.setNoDelay(true)
      // A dead or restarting DSH must only fail this one connection.
      socket.on('error', () => socket.destroy())
      upstream.on('error', () => { socket.destroy(); upstream.destroy() })
      socket.on('close', () => upstream.destroy())
      upstream.on('close', () => socket.destroy())
      socket.pipe(upstream)
      upstream.pipe(socket)
    })

    server.on('error', (error) => {
      if (error.code === 'EADDRINUSE') {
        log(`stop: ${host}:${listenPort} is already served; nothing to do`)
        return
      }
      // EADDRNOTAVAIL: the address is gone (Wi-Fi changed, DHCP moved it).
      // Keep retrying so a reconnect recovers without a relaunch.
      log(`warn: cannot bind ${host}:${listenPort} (${error.code ?? error.message}); retry ${attempt}`)
      server = null
      setTimeout(start, 15000)
    })

    server.listen({ host, port: listenPort, exclusive: true }, () => {
      attempt = 0
      try { fs.writeFileSync(pidFile, String(process.pid)) } catch { }
      log(`ok: ${host}:${listenPort} -> ${targetHost}:${targetPort} (pid ${process.pid})`)
    })
  }

  start()
  return { close: () => { try { server?.close() } catch { } } }
}

const listeners = listenHosts.map(serve)

function shutdown(signal) {
  log(`exit: ${signal}`)
  try { fs.rmSync(pidFile, { force: true }) } catch { }
  for (const listener of listeners) listener.close()
  setTimeout(() => process.exit(0), 300).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('exit', () => { try { fs.rmSync(pidFile, { force: true }) } catch { } })
