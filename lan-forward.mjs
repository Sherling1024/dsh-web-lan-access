// lan-forward.mjs — adaptive reverse proxy for the loopback-bound DSH web UI.
//
// DSH's `/api` Host fence and its authority-bound browser cookie only accept a
// Host that names loopback, the listener's bind address, or a `--trusted-host`
// authority fixed at process start. Forwarding raw TCP therefore breaks the
// moment the machine moves to a new Wi-Fi/hotspot subnet: the new address is
// not trusted and fixing it used to need a full DSH restart (which is impossible
// when the laptop is shut in a bag).
//
// This proxy removes that dependency. It rewrites Host (and, for same-origin
// requests, Origin) to the always-trusted loopback authority before handing the
// request to DSH, and rewrites nothing on the way back. The browser still sees
// and stores its cookie for the address it actually used; DSH issues and checks
// it against 127.0.0.1:3080, which is consistent for every request that passes
// through this proxy. A request whose Origin is NOT the external Host is passed
// through untouched, so the cross-site fence still holds.
//
// With `auto` as the first argument it discovers every current non-loopback
// IPv4 address itself and rescans periodically, so a new network address gets a
// listener within seconds — no restart of DSH, the relay, or any user action.
//
// Usage: node lan-forward.mjs [hosts,comma,separated|auto] <listenPort> <targetHost> <targetPort>

import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pidFile = path.join(here, 'lan-forward.pid')
const logFile = path.join(here, 'lan-forward.log')

const [rawListenHosts, listenPortRaw, targetHost, targetPortRaw] = process.argv.slice(2)
const dynamic = (rawListenHosts ?? '').trim() === 'auto'
const explicitHosts = (rawListenHosts ?? '').split(',').map((h) => h.trim()).filter(Boolean)
const listenPort = Number(listenPortRaw)
const targetPort = Number(targetPortRaw)

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) fs.truncateSync(logFile, 0)
    fs.appendFileSync(logFile, line)
  } catch { /* logging must never break forwarding */ }
}

if ((!dynamic && explicitHosts.length === 0) || !Number.isInteger(listenPort) || !targetHost || !Number.isInteger(targetPort)) {
  log('error: usage: node lan-forward.mjs [hosts|auto] <listenPort> <targetHost> <targetPort>')
  process.exit(2)
}

const canonicalAuthority = `${targetHost.includes(':') ? `[${targetHost}]` : targetHost}:${targetPort}`
const canonicalOrigin = `http://${canonicalAuthority}`

const SKIP_IFACE = /vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Bluetooth|Teredo|isatap|VPN|TAP-/i

function liveHosts() {
  const out = []
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (SKIP_IFACE.test(name)) continue
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (entry.address.startsWith('169.254.')) continue
      if (!out.includes(entry.address)) out.push(entry.address)
    }
  }
  return out.sort()
}

const HOP_BY_HOP = new Set(['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'])

function rewriteOrigin(origin, externalHost) {
  try {
    const parsed = new URL(origin)
    if (externalHost && parsed.host.toLowerCase() === externalHost.toLowerCase()) return canonicalOrigin
  } catch { /* leave malformed Origin untouched: DSH will reject it */ }
  return origin
}

function forwardedHeaders(incoming) {
  const externalHost = typeof incoming.headers.host === 'string' ? incoming.headers.host : ''
  const headers = {}
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (HOP_BY_HOP.has(name) || name === 'host' || value === undefined) continue
    headers[name] = value
  }
  headers.host = canonicalAuthority
  if (typeof incoming.headers.origin === 'string') {
    headers.origin = rewriteOrigin(incoming.headers.origin, externalHost)
  }
  return headers
}

function makeServer() {
  const server = http.createServer((req, res) => {
    const proxyReq = http.request({
      host: targetHost,
      port: targetPort,
      method: req.method,
      path: req.url,
      headers: forwardedHeaders(req),
    })
    proxyReq.on('response', (upRes) => {
      const headers = {}
      for (const [name, value] of Object.entries(upRes.headers)) {
        if (HOP_BY_HOP.has(name.toLowerCase())) continue
        headers[name] = value
      }
      res.writeHead(upRes.statusCode ?? 502, headers)
      upRes.pipe(res)
    })
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('DSH web is not reachable\n')
      } else {
        res.destroy()
      }
    })
    res.on('close', () => { if (!res.writableEnded) proxyReq.destroy() })
    req.on('aborted', () => proxyReq.destroy())
    req.pipe(proxyReq)
  })

  // WebSocket / other upgrades: raw tunnel with the same Host/Origin rewrite.
  server.on('upgrade', (req, clientSocket, head) => {
    const externalHost = typeof req.headers.host === 'string' ? req.headers.host : ''
    const upstream = net.connect({ host: targetHost, port: targetPort })
    upstream.setNoDelay(true)
    clientSocket.setNoDelay(true)
    upstream.on('connect', () => {
      const lines = [`${req.method} ${req.url ?? '/'} HTTP/1.1`]
      let hostWritten = false
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]
        let value = req.rawHeaders[i + 1]
        const lower = name.toLowerCase()
        if (lower === 'host') {
          if (hostWritten) continue
          hostWritten = true
          value = canonicalAuthority
        } else if (lower === 'origin') {
          value = rewriteOrigin(value, externalHost)
        }
        lines.push(`${name}: ${value}`)
      }
      if (!hostWritten) lines.push(`Host: ${canonicalAuthority}`)
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head && head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    const fail = () => { clientSocket.destroy(); upstream.destroy() }
    upstream.on('error', fail)
    clientSocket.on('error', fail)
    clientSocket.on('close', () => upstream.destroy())
    upstream.on('close', () => clientSocket.destroy())
  })

  return server
}

const servers = new Map()
const lastFail = new Map()
const reportedInUse = new Set()

function bindHost(host) {
  if (servers.has(host)) return
  const server = makeServer()
  servers.set(host, server)
  server.on('error', (error) => {
    servers.delete(host)
    lastFail.set(host, Date.now())
    try { server.close() } catch { }
    if (error.code === 'EADDRINUSE') {
      if (!reportedInUse.has(host)) {
        reportedInUse.add(host)
        log(`note: ${host}:${listenPort} is already served by another relay; will take over if it goes away`)
      }
    } else {
      log(`warn: cannot bind ${host}:${listenPort} (${error.code ?? error.message}); will retry`)
    }
  })
  server.listen({ host, port: listenPort, exclusive: true }, () => {
    lastFail.delete(host)
    reportedInUse.delete(host)
    try { fs.writeFileSync(pidFile, String(process.pid)) } catch { }
    log(`ok: ${host}:${listenPort} -> ${targetHost}:${targetPort} (pid ${process.pid})`)
  })
}

function scan() {
  const hosts = dynamic ? liveHosts() : explicitHosts
  for (const host of hosts) {
    if (servers.has(host)) continue
    if (Date.now() - (lastFail.get(host) ?? 0) < 15000) continue
    bindHost(host)
  }
  if (dynamic) {
    // Drop stale entries for addresses that disappeared so a returning address
    // gets a fresh listener instead of keeping a dead one.
    const alive = new Set(hosts)
    for (const host of [...servers.keys()]) {
      if (alive.has(host)) continue
      const server = servers.get(host)
      servers.delete(host)
      try { server.close() } catch { }
    }
  }
}

try { fs.writeFileSync(pidFile, String(process.pid)) } catch { }
log(`start: ${dynamic ? 'auto' : explicitHosts.join(',')} port ${listenPort} -> ${canonicalAuthority} (pid ${process.pid})`)
scan()
const scanTimer = setInterval(scan, 5000)

function shutdown(signal) {
  log(`exit: ${signal}`)
  clearInterval(scanTimer)
  try { fs.rmSync(pidFile, { force: true }) } catch { }
  for (const server of servers.values()) { try { server.close() } catch { } }
  setTimeout(() => process.exit(0), 300).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('exit', () => { try { fs.rmSync(pidFile, { force: true }) } catch { } })
