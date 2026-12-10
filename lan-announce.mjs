// lan-announce.mjs - a tiny read-only "bulletin board" for the current LAN URL.
//
// Why it exists: when the phone hosts the hotspot, it picks a random
// 192.168.X.0/24 subnet every time the hotspot starts, so the PC's LAN address
// (and therefore the phone bookmark) goes stale. The tailnet address never
// changes, so we serve this page THERE, telling the phone what the current LAN
// link is. The page is a few KB, so it opens instantly even over a DERP relay.
//
// Usage: node lan-announce.mjs <listenHosts(csv)> <port> <urlFile> <pidFile>
// The URL file is re-read on every request, so it is always current.

import http from 'node:http'
import fs from 'node:fs'

const [, , hostsArg, portArg, urlFile, pidFile] = process.argv
const hosts = (hostsArg ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const port = Number(portArg)
if (hosts.length === 0 || !Number.isInteger(port) || port <= 0 || !urlFile) {
  console.error('usage: node lan-announce.mjs <listenHosts(csv)> <port> <urlFile> [pidFile]')
  process.exit(2)
}

/** URL lines from lan-url.txt that the phone can reach inside the hotspot. */
function currentUrls() {
  let text = ''
  try {
    text = fs.readFileSync(urlFile, 'utf8')
  } catch {
    return []
  }
  const all = text.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s))
  const lan = all.filter((u) => !/^https?:\/\/(127\.|\[::1\]|localhost)/.test(u) && !/^https?:\/\/100\./.test(u))
  return lan.length > 0 ? lan : all
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function page() {
  const urls = currentUrls()
  const now = new Date().toLocaleString('zh-CN', { hour12: false })
  const items = urls.length > 0
    ? urls.map((u) => `      <li><a href="${escapeHtml(u)}">${escapeHtml(u)}</a></li>`).join('\n')
    : '      <li class="dim">（还没拿到链接：DSH 可能刚启动，稍等几秒刷新）</li>'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10">
<title>DSH 局域网地址</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:20px;background:#0f1115;color:#e6e6e6}
  h1{font-size:18px;margin:0 0 4px}
  .dim{color:#8b8b8b}
  ul{list-style:none;padding:0;margin:14px 0}
  li{margin:8px 0;word-break:break-all}
  a{color:#6cb6ff;text-decoration:none;font-family:ui-monospace,Consolas,monospace;font-size:14px}
  .tip{margin-top:18px;padding:12px;border-left:3px solid #6cb6ff;background:#161a22;font-size:13px;line-height:1.6}
  code{font-family:ui-monospace,Consolas,monospace;color:#ffd479}
</style></head>
<body>
  <h1>DSH 当前的局域网链接</h1>
  <div class="dim">读取于 ${escapeHtml(now)} · 每 10 秒自动刷新</div>
  <ul>
${items}
  </ul>
  <div class="tip">
    用法：复制上面的链接 → 关掉 Tailscale（省流量、也没有 VPN 图标）→ 用浏览器打开。<br>
    这个页面只在 tailnet 内可见，电脑换了 Wi-Fi / 热点网段变了，它都会自动跟上。
  </div>
</body></html>`
}

function handler(req, res) {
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
    const urls = currentUrls().join('\n') + (currentUrls().length > 0 ? '\n' : '')
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(urls)
  }
  if (url !== '/' && url !== '/index.html') {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('not found')
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(req.method === 'HEAD' ? undefined : page())
}

const servers = []
for (const host of hosts) {
  const server = http.createServer(handler)
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' || err.code === 'EADDRNOTAVAIL') {
      // Another instance (or a vanished address): quiet exit, the launcher retries later.
      console.error(`announce: ${host}:${port} unavailable (${err.code})`)
      process.exit(0)
    }
    console.error(`announce: ${host}:${port} failed: ${err.message}`)
    process.exit(1)
  })
  server.listen(port, host, () => {
    console.log(`announce: http://${host}:${port}/ (showing ${urlFile})`)
  })
  servers.push(server)
}

if (pidFile) {
  try {
    fs.writeFileSync(pidFile, String(process.pid))
  } catch { }
}

function shutdown() {
  for (const server of servers) { try { server.close() } catch { } }
  if (pidFile) { try { fs.unlinkSync(pidFile) } catch { } }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('exit', () => { if (pidFile) { try { fs.unlinkSync(pidFile) } catch { } } })
