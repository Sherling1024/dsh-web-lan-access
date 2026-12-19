// lan-announce.mjs - a tiny read-only "bulletin board" for the current LAN URL.
//
// Why it exists: the phone hosts the hotspot and picks a new 192.168.X.0/24
// every time it starts, and campus DHCP hands out a different 10.x.x.x per
// session. The tailnet address is the only stable one, so we serve this page
// THERE and have it report the truth: which local addresses exist RIGHT NOW,
// and whether the auto-following relay answers on each of them (it rebinds by
// itself within seconds, no restart or user action needed).
//
// It must never trust lan-url.txt for the address list (that file is a snapshot
// from the last launcher run); it only borrows the token from it, because the
// token is process-wide and unchanged until the server restarts.
//
// With `auto-ts` as the first argument it follows the live tailnet address:
// a new account/address gets a listener within seconds (old ones are closed),
// so the board stays reachable without restarting DSH or the launcher.
//
// Usage: node lan-announce.mjs <listenHosts(csv)|auto-ts> <port> <urlFile> <pidFile> <dshPort>

import http from 'node:http'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'

const [, , hostsArg, portArg, urlFile, pidFile, dshPortArg] = process.argv
const rawHosts = (hostsArg ?? '').trim()
const autoTailnet = rawHosts === 'auto-ts'
const hosts = rawHosts.split(',').map((s) => s.trim()).filter(Boolean)
const port = Number(portArg)
const dshPort = Number(dshPortArg) || port - 1
if ((!autoTailnet && hosts.length === 0) || !Number.isInteger(port) || port <= 0 || !urlFile) {
  console.error('usage: node lan-announce.mjs <listenHosts(csv)|auto-ts> <port> <urlFile> <pidFile> <dshPort>')
  process.exit(2)
}

const SKIP_IFACE = /vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Bluetooth|Teredo|isatap|VPN|TAP-/i
const TAILNET = /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./

/** The token that the running DSH process was launched with (last launcher run). */
function currentToken() {
  try {
    const text = fs.readFileSync(urlFile, 'utf8')
    const match = text.match(/[?&]token=([^&\s"'<>]+)/)
    return match ? match[1] : ''
  } catch {
    return ''
  }
}

/** IPv4 addresses of physical-ish adapters plus the tailnet one, live. */
function liveAddresses() {
  const out = { lan: [], tailnet: [] }
  const ifaces = os.networkInterfaces()
  for (const [name, entries] of Object.entries(ifaces)) {
    if (SKIP_IFACE.test(name)) continue
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (entry.address.startsWith('169.254.')) continue
      if (TAILNET.test(entry.address)) out.tailnet.push(entry.address)
      else out.lan.push(entry.address)
    }
  }
  return out
}

/** Is something accepting connections on host:dshPort right now? */
function probe(host) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: dshPort })
    const done = (ok) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(500)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

async function snapshot() {
  const { lan, tailnet } = liveAddresses()
  const token = currentToken()
  const suffix = token ? `?token=${encodeURIComponent(token)}` : ''
  const lanRows = []
  for (const address of lan) {
    lanRows.push({ address, url: `http://${address}:${dshPort}/${suffix}`, ready: await probe(address) })
  }
  const tsRows = tailnet.map((address) => ({ address, url: `http://${address}:${dshPort}/${suffix}` }))
  return { lanRows, tsRows, token }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function row(html) {
  return `      <li>${html}</li>`
}

async function page() {
  const { lanRows, tsRows, token } = await snapshot()
  const now = new Date().toLocaleString('zh-CN', { hour12: false })

  const ready = lanRows.filter((r) => r.ready)
  const notReady = lanRows.filter((r) => !r.ready)

  let body = ''
  if (!token) {
    body += row('<span class="warn">还没拿到 token：DSH 可能刚启动，几秒后刷新。</span>')
  }
  if (ready.length > 0) {
    body += row('<span class="ok">✅ 现在就能用（局域网，不耗流量）</span>')
    for (const r of ready) body += row(`<a href="${escapeHtml(r.url)}">${escapeHtml(r.url)}</a><div class="dim">${escapeHtml(r.address)}</div>`)
  }
  if (notReady.length > 0) {
    body += row('<span class="warn">⚠️ 本机刚拿到这些地址，转发器正在自动跟上（几秒内）</span>')
    for (const r of notReady) body += row(`<span class="dim">${escapeHtml(r.address)}（${escapeHtml(dshPort)} 端口暂时没在听）</span>`)
    body += row('<div class="tip2">不用操作电脑，过几秒刷新本页即可。</div>')
  }
  if (lanRows.length === 0) {
    body += row('<span class="dim">没检测到局域网地址（可能只连了 tailnet / 没有网卡）。</span>')
  }
  if (tsRows.length > 0) {
    body += row('<span class="dim">tailnet 备用（打开本页 / 换网后取新链接时，手机 Tailscale 需要在线）：</span>')
    for (const r of tsRows) body += row(`<a class="ts" href="${escapeHtml(r.url)}">${escapeHtml(r.url)}</a>`)
  }

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10">
<title>DSH 局域网地址</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:20px;background:#0f1115;color:#e6e6e6}
  h1{font-size:18px;margin:0 0 4px}
  .dim{color:#8b8b8b;font-size:13px}
  .ok{color:#6ee7a8}.warn{color:#ffd479}
  ul{list-style:none;padding:0;margin:14px 0}
  li{margin:10px 0;word-break:break-all}
  a{color:#6cb6ff;text-decoration:none;font-family:ui-monospace,Consolas,monospace;font-size:14px}
  a.ts{color:#b39ddb}
  .tip{margin-top:18px;padding:12px;border-left:3px solid #6cb6ff;background:#161a22;font-size:13px;line-height:1.6}
  .tip2{margin-top:8px;padding:10px;border-left:3px solid #ffd479;background:#221d14;font-size:13px;line-height:1.6}
  code{font-family:ui-monospace,Consolas,monospace;color:#ffd479}
</style></head>
<body>
  <h1>DSH 局域网地址（实时）</h1>
  <div class="dim">检测于 ${escapeHtml(now)} · 每 10 秒自动刷新 · 端口 ${dshPort}</div>
  <ul>
${body}
  </ul>
  <div class="tip">
    这个页面只在 tailnet 内可见，打开它需要手机 Tailscale 在线（后台被电池优化杀掉也会打不开，请把 Tailscale 设为不受电池优化限制）。复制上面的局域网链接后，日常直接打开那个链接即可（不耗流量）；手机换网后地址会变，再回来刷新本页取一次新链接。
  </div>
</body></html>`
}

async function handler(req, res) {
  const url = (req.url ?? '/').split('?')[0]
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('method not allowed')
  }
  if (url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('ok')
  }
  if (url === '/urls.txt') {
    const { lanRows, tsRows } = await snapshot()
    const ready = lanRows.filter((r) => r.ready).map((r) => r.url)
    const lines = ready.length > 0 ? ready : tsRows.map((r) => r.url)
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(lines.join('\n') + (lines.length > 0 ? '\n' : ''))
  }
  if (url !== '/' && url !== '/index.html') {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('not found')
  }
  const html = await page()
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(req.method === 'HEAD' ? undefined : html)
}

const servers = new Map()

function desiredHosts() {
  return autoTailnet ? liveAddresses().tailnet : hosts
}

function makeServer(host) {
  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`internal error: ${err.message}`)
    })
  })
  server.on('error', (err) => {
    servers.delete(host)
    if (err.code === 'EADDRINUSE') {
      console.error(`announce: ${host}:${port} unavailable (${err.code})`)
      process.exit(0)
    }
    if (err.code === 'EADDRNOTAVAIL') {
      console.error(`announce: ${host}:${port} unavailable (${err.code}); will retry`)
      return
    }
    console.error(`announce: ${host}:${port} failed: ${err.message}`)
    if (!autoTailnet) process.exit(1)
  })
  servers.set(host, server)
  server.listen(port, host, () => {
    console.log(`announce: http://${host}:${port}/ (live scan, dsh port ${dshPort})`)
  })
}

function syncServers() {
  const desired = new Set(desiredHosts())
  for (const [host, server] of [...servers]) {
    if (desired.has(host)) continue
    try { server.close() } catch { }
    servers.delete(host)
  }
  for (const host of desired) {
    if (servers.has(host)) continue
    makeServer(host)
  }
}

if (pidFile) {
  try {
    fs.writeFileSync(pidFile, String(process.pid))
  } catch { }
}

syncServers()
const scanTimer = setInterval(syncServers, 5000)

function shutdown() {
  clearInterval(scanTimer)
  for (const server of servers.values()) { try { server.close() } catch { } }
  if (pidFile) { try { fs.unlinkSync(pidFile) } catch { } }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('exit', () => { if (pidFile) { try { fs.unlinkSync(pidFile) } catch { } } })
