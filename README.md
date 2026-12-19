# dsh-web-lan-access

![适用场景：局域网专用](https://img.shields.io/badge/%E9%80%82%E7%94%A8%E5%9C%BA%E6%99%AF-%E5%B1%80%E5%9F%9F%E7%BD%91%E4%B8%93%E7%94%A8-blue)
![平台：Windows](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%2010%2F11-0078D4)
![依赖：Node.js](https://img.shields.io/badge/%E4%BE%9D%E8%B5%96-Node.js%2018%2B-339933)

> **🏷️ 标签：局域网专用（可用于校园网、家庭内网络等）**
>
> 本仓库解决的是「**同一个局域网内**（同一个 Wi-Fi、宿舍/家里同一个路由器、校园网同一网段）从手机访问电脑上的 DSH Web」。
> 前提是手机与电脑能互相看到对方的内网 IP（`192.168.x.x` / `10.x.x.x`）。
>
> 如果你要在**互联网上任意位置**访问（4G/5G、异地），局域网方案覆盖不到——那需要一层虚拟专网，
> 推荐 [Tailscale](https://tailscale.com/)：把电脑和手机加进同一个 tailnet，电脑上多出一张 `100.64.0.0/10` 的网卡，
> 本方案只需把该地址加进信任名单和转发列表即可复用（见 README 末尾「跨互联网访问」）。

让 **DeepSeek Harness（DSH）Web GUI** 在**保留 `http://127.0.0.1:3080` 照常可用**的前提下，同时能被同一网络里的手机 / 平板访问：

```
本机:  http://127.0.0.1:3080/            ← 原样，不动
手机:  http://10.194.113.12:3080/        ← 新增，同一 Wi-Fi 直接打开
```

纯 Windows + PowerShell 5.1 + Node.js，无第三方依赖、不需要常驻后台服务，也不需要把 DSH 换成别的启动方式。

---

## 为什么不能简单地「绑到局域网 IP」

DSH 的 web 监听有两道硬约束（`@deepseek-ai/dsh` 内部实现）：

1. **`--host` 只接受一个具体地址，且拒绝 `0.0.0.0`**。
   上游的理由很明确：绑定所有网卡等于把远程代码执行能力暴露给整个网络。
   于是 `--host <局域网IP>` 虽然能让手机连上，却会让 `127.0.0.1:3080` 直接失效——
   本机浏览器也得改用它，这通常不可接受。
2. **`/api` 有 Host / Origin 栅栏**，只接受：loopback、监听器自己的绑定地址、`--trusted-host` 列出的 authority；
   并且要求 **Origin 与 Host 属于同一 authority**（`originUrl.host === hostUrl.host`）。
   所以「前面挂一个会改写 Host 的反向代理」（例如 `cloudflared --http-host-header`）会被 **403** 拒掉。

还有第三个容易忽略的点：**登录 cookie 是按 authority 派生的**
（cookie 名 `dsh-auth-<hash(authority)>`，载荷里带 `authority`），
所以手机和本机各拿各的 cookie，一个进程级启动 token 对两者都有效——这正好可以被利用。

## 思路：把「监听」和「可达」拆开

```
手机 ──HTTP──▶ 192.168.42.10:3080 ┐
                                   ├─ lan-forward.mjs ──HTTP 反向代理──▶ 127.0.0.1:3080 ──▶ DSH
本机 ──HTTP──▶ 127.0.0.1:3080  ────┘   (Host/同源 Origin 改写为 127.0.0.1:3080)
```

三件事配合：

| 部件 | 作用 |
| --- | --- |
| DSH 照旧绑 `127.0.0.1`（不传 `--host`） | 本机访问行为完全不变 |
| 启动参数加 `--trusted-host <每个局域网 IPv4>` | 兼容旧路径；反向代理已把 Host 归一为 loopback |
| `lan-forward.mjs` 在每个本机地址上同端口做**HTTP 反向代理** | 转发前把 `Host` 与同源 `Origin` 改写为 `127.0.0.1:3080`（跨站 Origin 原样透传仍被 403）；响应透传；`upgrade` 手工建上游 socket 支持 WebSocket。`auto` 模式每 5 秒扫描网卡，地址变化时自动绑定新地址 |

结果：一个 DSH 进程、一个 token、两条访问路径、两套互不干扰的 cookie。

## 快速开始

```powershell
# 1. 直接跑一次（自动探测局域网 IPv4，启动 DSH + 转发，打印访问链接）
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-dsh-web.ps1

# 2. 让它在每次登录 Windows 后自动启动（可选）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1
```

跑完会打印并写入 `lan-url.txt`（第一行是手机链接，已复制到剪贴板）：

```
LAN   : http://10.194.113.12:3080/?token=xxxx
LOCAL : http://127.0.0.1:3080/?token=xxxx
```

把这个链接发到手机（微信文件传输助手 / QQ 等）打开一次，DSH 会给该 authority 种一个 **30 天**有效 cookie，
之后直接访问 `http://10.194.113.12:3080/` 就行。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `start-dsh-web.ps1` | 主启动器：探测 IP → 启动 DSH（带 `--trusted-host`）→ 等监听 → 起自动反向代理 → 取带 token 的 URL |
| `lan-forward.mjs` | 自动跟随反向代理：`node lan-forward.mjs auto <端口> 127.0.0.1 <端口>` |
| `lan-watch.mjs` | 看门狗：仅在 `127.0.0.1:<端口>` 连续 60 秒无应答时触发重启 |
| `lan-restart.cmd` | 双击重启（重启电脑 / 升级 DSH / 代理进程被误杀时用） |
| `install-autostart.ps1` | 在「启动」文件夹里放一个隐藏启动项（`-Remove` 撤销） |
| `allow-dsh-firewall.ps1` | 仅当手机连不上时才需要：提权添加端口的入站放行规则 |
| `block-tailscale-peer.ps1` | 管理员运行：用 Windows 防火墙入站 Block 规则封禁指定 tailnet 对端访问本机任意端口（`-Remove` 解封，`-RestartAnnounce` 停掉公告板待下次启动器重起） |
| `lan-url.txt` | **运行产物**（已 gitignore）：最近一次的访问链接，含 token，等于密码 |
| `*.log` | **运行产物**（已 gitignore）：`start-dsh-web.log` / `lan-forward.log` / `dsh-web.out.log` 等 |

## 常用参数

```powershell
.\start-dsh-web.ps1                        # 启动（已在跑则跳过，幂等）
.\start-dsh-web.ps1 -Restart               # 结束监听+转发后重启，重新探测 IP
.\start-dsh-web.ps1 -NoLan                 # 只回 loopback，不信任任何局域网 authority
.\start-dsh-web.ps1 -LanAddress 10.0.0.5,192.168.1.7   # 手动指定地址（多网卡/固定 IP 场景）
.\start-dsh-web.ps1 -Port 4000             # 换端口
.\start-dsh-web.ps1 -DryRun                # 只打印将要执行什么，不启动
Get-Content .\lan-url.txt                  # 取当前链接
```

## 行为细节（都是踩过坑之后才这么写的）

- **多网卡**：自动收集所有「已连通 + 有默认网关 + 非虚拟网卡（WSL/Hyper-V/VMware/VirtualBox/Tailscale）」的 IPv4，
  去重后**全部**加进 `--trusted-host` 并**全部**起转发，因此有线 + 无线同时在线的笔记本，两个网段都能开。
  探测不到就优雅退回 loopback，不会启动失败。
- **慢启动不是失败**：DSH 冷启动实测 38s~155s，所以最多等 300s；只有「进程在监听前就退出」才算失败，
  那时会自动**去掉 `--trusted-host` 重试一次**，保证本机 GUI 一定能回来。
- **幂等**：端口已有监听就直接退出并打印现成链接，可被开机项 / 快捷键反复触发，不会起第二个实例。
- **会话 0 直接退出**：开机但还没登录时触发没有任何意义，跳过以免留下「能动但驱动不了桌面会话」的僵尸进程。
- **转发器自动跟随**：`auto` 模式每 5 秒枚举网卡；新地址出现即绑定（`EADDRINUSE` 记一次 note，15s 重试），旧地址消失即关闭监听。换网/换热点不需要重启 DSH。
- 不自动打开浏览器（`--no-open`）。

## 已验证（Windows 11 + DSH 0.2.2-rc.5 + Node 22）

| 检查项 | 结果 |
| --- | --- |
| 本机 `http://127.0.0.1:3080/?token=` | `303` + 种 cookie |
| 手机路径 `http://<LAN-IP>:3080/?token=`（经转发） | `303` → 带 cookie `GET /` **200 / 44058 字节** |
| 第二张网卡（有线 + 无线同时在线） | 同样 `303` → `200` |
| 经转发带 cookie 请求 `/api/...` | `404`（不是 `403`，说明通过了栅栏） |
| 伪造 `Host: evil.example` | **403**（栅栏仍在生效） |
| WebSocket `/api/remote.mux` | **101 Switching Protocols**（前端功能完整，不只是能看首页） |
| 转发是否改写头 | 是（反向代理）：`Host` 与同源 `Origin` → `127.0.0.1:3080`；跨站 Origin 原样透传 → 403 |
| 换网/新地址自动绑定 | 代理每 5s 扫描 `os.networkInterfaces()`，无需重启 DSH、无需用户操作 |

## 排障

手机打不开时按顺序查：

1. **同一网段吗** —— 电脑 `lan-url.txt` 里的 IP 与手机 Wi-Fi 是否同一网段（例如都是 `192.168.x` / `10.194.x`）。
2. **两个监听都在吗** ——
   ```powershell
   Get-NetTCPConnection -LocalPort 3080 -State Listen |
     ForEach-Object { "{0}:{1} pid={2}" -f $_.LocalAddress, $_.LocalPort, $_.OwningProcess }
   ```
   应看到 `127.0.0.1`（DSH）与局域网 IP（转发器）各一条。只有前者 → 转发器没起来，看 `lan-forward.log`。
3. **防火墙拦了吗** —— 以管理员身份运行 `.\allow-dsh-firewall.ps1`。
4. **IP 变了** —— `auto` 代理会在几秒内自动跟上，刷新公告板即可；只有代理进程本身挂了才需要 `.\\lan-restart.cmd`。
5. **token 过期 / 换了进程** —— 每次重启 DSH 进程都会换 token，但已种下的 cookie 在 30 天内仍有效；彻底不行就用 `lan-url.txt` 里的新链接。

`start-dsh-web.log` 是启动器的完整流水，`dsh-web.err.log` 是 DSH 自己的 stderr，两者通常足以定位问题。

## 跨互联网访问（Tailscale）

上面的方案只在**同一网段**有效。要在 4G/5G、异地 Wi-Fi 下打开家里的 DSH，用 [Tailscale](https://tailscale.com/) 把设备拉进同一个虚拟局域网（tailnet）：

1. 电脑安装并登录（需要管理员权限装服务）：
   ```powershell
   winget install --id Tailscale.Tailscale -e
   & "C:\Program Files\Tailscale\tailscale.exe" up    # 会打印一个登录链接，浏览器里授权本机
   ```
2. 手机安装 Tailscale（App Store / Google Play），登录**同一个账号**。
3. 查电脑的 tailnet 地址：
   ```powershell
   & "C:\Program Files\Tailscale\tailscale.exe" ip -4   # 形如 100.101.102.103
   ```
4. 新版代理已 `auto` 跟随所有网卡（包括 tailnet）；若还在旧版 TCP 转发，需要跑一次 `lan-restart.cmd`。`.\lan-restart.cmd`。
   启动器会自动把 `100.64.0.0/10` 的 Tailscale 地址同时加进 `--trusted-host` 和转发列表，
   `start-dsh-web.log` 里能看到 `tailscale: addresses 100.x.y.z`，`lan-url.txt` 里会多一条
   `http://100.x.y.z:3080/?token=…`。
5. 手机开着 Tailscale，打开那条链接即可 —— 和局域网用法一模一样（cookie 30 天有效，下次直接开）。

### 开机自启（Tailscale 侧）

Tailscale 装上后**不需要往「启动」文件夹里加任何东西**，它的 Windows 服务本身就是开机自启的：

```powershell
Get-Service Tailscale        # Status: Running, StartType: Automatic
& "C:\Program Files\Tailscale\tailscale.exe" set --unattended   # 注销/无人登录也保持在线
& "C:\Program Files\Tailscale\tailscale.exe" debug prefs | Select-String ForceDaemon  # true
```

`set --unattended` 等价于 GUI 菜单里的 **Run unattended**：不加它，节点会在最后一个用户注销后掉线；加上后 tailnet 一直在线，随时可以从手机连回来。

启动器这边也做了对应处理：开机/登录时它会**最多等 90 秒**让 tailnet 地址出现（日志里是
`tailscale: waiting for tailnet address (up to 90s)` → `tailscale: ready after Ns`），
避免 DSH 比 Tailscale 先起来、只拿到局域网地址而漏掉 `100.x`。若 Tailscale 未登录，
日志会写 `tailscale: service running but not signed in; skipping wait` 并正常继续。

一个已知边界：DSH 本身仍然是**登录后**才启动的（会话 0 会主动退出）。所以「开机但还没登录」
这个窗口里，tailnet 在线、`3080` 端口没起来 —— 这是有意设计，DSH 需要交互式会话才能跑。

要点：

- DSH 仍然只监听 `127.0.0.1`，Tailscale 地址由同一个转发器负责，本机 `127.0.0.1:3080` 不受影响。
- 反向代理把 `Host` / 同源 `Origin` 归一为 `127.0.0.1:3080`，所以 `/api` 校验对 `100.x` 和对 `192.168.x` 一样成立。
- 只在 tailnet 内可见：没登录你账号的设备连不上；免费版个人使用足够，打洞失败时才走 DERP 中继（端到端仍然加密）。
- 用 IP 访问最省事。MagicDNS 名字（`host.tailXXXX.ts.net`）需要额外的信任条目，且转发器只监听 IP，默认不处理。

### 换 Tailscale 账号 / 换 tailnet IP 后

- `lan-announce.mjs` 的 `auto-ts` 模式每次枚举网卡时都会取当前 `100.64/10` 地址：新地址自动绑定，旧地址自动关闭。
  所以换账号或 tailnet IP 变化后**不用重启 DSH**；若公告板还是旧进程/旧代码，重启启动器即可：
  ```powershell
  .\start-dsh-web.ps1 -Restart
  ```
- `lan-url.txt` / `lan-addrs.txt` 是启动器启动时写下的快照；换 IP 后跑一次启动器即可同步。公告板页面
  每次请求都实时探测网卡，显示的 LAN 链接始终是当前地址。
- 只想阻断某个 tailnet 对端访问本机**所有端口**（Windows 防火墙入站 Block 规则，重启后依然生效）：

  ```powershell
  # 管理员 PowerShell；地址填该 peer 的 tailnet IPv4 和 IPv6（入站 Block，所有协议/端口/配置文件）
  .\block-tailscale-peer.ps1 -RuleName "Block desktop-f0kr320" -Addresses 100.119.136.27,fd7a:115c:a1e0::64fd:881c
  # 解封
  .\block-tailscale-peer.ps1 -RuleName "Block desktop-f0kr320" -Remove
  ```

  `-RestartAnnounce` 只额外停掉当前公告板进程（下次启动器启动时拉起新进程），一般不需要。
  这是主机防火墙层规则，地址是写死的，对端换了 tailnet 地址后要按新地址重设；想在 tailnet 层彻底隔离，
  可在 Tailscale 管理后台 ACL 中把该设备与自己的设备隔开。

### 控制面连不上（DNS 被拦截的 Wi-Fi）

现象：`tailscale status` 的 Health check 出现 `You are logged out` / `x509: certificate signed by unknown authority`
或 `Tailscale hasn't received a network map from the coordination server`，手机对端一直 offline。
常见于校园网 / 访客 Wi-Fi：系统 DNS 把 `controlplane.tailscale.com` 解析到一个内网拦截地址（如 `10.122.x.x`），
TLS 证书不被信任；直接连真实 IP（`192.200.0.x`）也时好时坏。

排查：

```powershell
nslookup controlplane.tailscale.com              # 返回内网 IP -> 被劫持
nslookup -type=A controlplane.tailscale.com 223.5.5.5  # 正常应为 192.200.0.x
curl.exe -x http://127.0.0.1:10808 -s -o NUL -w "%{http_code}`n" https://controlplane.tailscale.com/   # 302 = 本机代理可用
```

修法：给 Tailscale 服务单独配代理（只影响这个服务，需要管理员权限）：

```powershell
reg add "HKLM\SYSTEM\CurrentControlSet\Services\Tailscale" /v Environment /t REG_MULTI_SZ /d "HTTPS_PROXY=http://127.0.0.1:10808\0HTTP_PROXY=http://127.0.0.1:10808\0NO_PROXY=localhost,127.0.0.1,100.64.0.0/10" /f
Restart-Service Tailscale
```

为什么必须服务级：`tailscaled` 以 LocalSystem 运行，读不到用户会话里的 IE 代理（`HKCU\...\Internet Settings` → `127.0.0.1:10808`），
只能直连、直连又被劫持。代价是依赖代理软件（如 v2rayN 的 sing-box）在跑，所以把 `v2rayN.exe` 放进「启动」文件夹。
撤掉：`reg delete "HKLM\SYSTEM\CurrentControlSet\Services\Tailscale" /v Environment /f` 后重启服务。

### 本机浏览器打开 tailnet 地址报 Bad Gateway / 打不开（系统代理绕过）

现象：本机 `curl` 直连 `http://100.x.y.z:3081/health` 返回 `ok`，但浏览器打开 `100.x.y.z:3080/3081`
报 `Bad Gateway` 或超时，手机也打不开 `3081`（手机 Tailscale 离线时）。

原因：Windows 系统代理（如 v2rayN `127.0.0.1:10808`）已开启，而绕过列表里只有 `localhost;127.*;10.*;192.168.*`，
没有 Tailscale 的 `100.64.0.0/10`，浏览器于是把 `100.x` 也交给代理，代理访问不到就返回 502。
另外，公告板页面只在 tailnet 内可见：**打开 3081 时手机 Tailscale 必须在线**；如果后台被 Android 电池优化杀掉，
先开启 Tailscale（最好设为“不受电池优化限制”）。拿到局域网链接后日常直接用局域网链接即可。

修法：

1. 系统代理绕过加入 `100.*`：v2rayN → 设置 → 系统代理绕过（或注册表
   `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\ProxyOverride` 末尾追加 `;100.*`），重启浏览器生效。
   本次已同时写入 `guiNConfig.json` 的 `SystemProxyExceptions`，v2rayN 重启后也会保留。
2. 手机打不开 3081 时，先确认手机 Tailscale 是开启、在线状态。

## 地址变了，如何让手机自己找到（地址公告板）

手机给电脑开热点时，Android 每次启动热点都会**重新随机挑一个 `192.168.X.0/24` 网段**
（实测：昨天 `192.168.65.x`、今天 `192.168.59.x`，网关主机号也跟着变）。电脑只能接受手机 DHCP 的分配，
改不了。于是「手机书签里的 LAN 链接」会因为一次热点重启、一次睡眠就失效。

解决办法不是去固定 LAN 地址（做不到），而是给手机一个**永远不变的查询入口**：
tailnet 地址不会变，所以在它上面挂一个只读小页面，实时显示当前的 LAN 链接。

```
手机开 Tailscale  →  打开 http://100.x.y.z:3081/   →  复制里面的 LAN 链接
                  →  关掉 Tailscale            →  用浏览器打开那个 LAN 链接
```

- 端口固定为 `DSH 端口 + 1`（默认 `3081`），只监听 **tailnet 地址**，不监听局域网、也不监听别的网卡。
- 页面**不缓存、不看旧文件**：每次请求都用 `os.networkInterfaces()` 重新枚举当前网卡，再用 TCP 连接实测
  「`3080` 在这个地址上到底通不通」。所以它显示的三态是真的：
  - ✅ **现在就能用**：本机有这个地址，且转发器已在监听 → 链接可直接用；
  - ⚠️ **本机有新地址，代理正在自动跟上**：几秒后刷新即可，不用操作电脑；
  - 备用区：tailnet 链接，永远可用（代价是保持 Tailscale 开启、可能走 DERP 中继）。
- token 从 `lan-url.txt` 里取（进程级、重启才变），地址一律**实时探测**，不再照抄文件——
  这正是「换了校园网还显示旧热点地址」那个 bug 的修法。
- 额外端点：`/urls.txt`（纯文本，只给**当前可用**的 LAN 链接，没有则退回 tailnet 链接）、`/health`。
- 需要一条防火墙入站规则（和 3080 同样的方式）：
  ```powershell
  .\allow-dsh-firewall.ps1 -Port 3081
  ```
- 启动器负责它的生命周期：`-Restart` 时一起停、开机时一起起、发现 DSH 已在跑但公告板没起时也会补起；
  日志里是 `announce: http://100.x.y.z:3081/ (pid N)`，进程号写在 `lan-announce.pid`。
- Tailscale 未登录（没有 `100.64/10` 地址）时自动跳过，日志写 `announce: skipped (no tailnet address)`。

### 换了网络：为什么现在不用重启了

新版 `lan-forward.mjs` 改成**反向代理**：转发前把 `Host` 和同源 `Origin` 改写成 `127.0.0.1:3080`，这个 authority 永远可信；跨站 `Origin` 原样透传，仍然 403。cookie 因此统一落在 loopback authority 上，LAN 地址和 tailnet 地址都能用同一个 cookie。旧版是 TCP 透传，新地址的 Host 不在 `--trusted-host` 里 → 首页 200、`/api/*` 403，所以当时只能重启 DSH。

- `auto` 模式每 5 秒枚举一次网卡，**自动绑定新出现的 IPv4、关闭消失的 IP**，不需要重启 DSH，也不需要用户操作电脑；
- 实测（临时端口 18080）：经代理伪造 `Host: 192.168.40.197:18080` → token 303、首页 200、`/api/` 同源 404（通过栅栏）、跨源 403；真实 WebSocket `/api/remote.mux` 升级 **101**，跨源升级 403；
- 启动器不再做漂移检测，桌面 `局域网访问DSH.cmd` 只在代理进程被误杀时兜底；旧日志里的 `DRIFT` 字样可忽略。

**代价与边界**：多一个常驻 node 进程（约 20 MB 内存）和一条 `TCP 3081` 的白名单入站规则；页面本身**没有鉴权**，但只监听 tailnet —— 能读到它的设备本来就能访问你的 DSH。它把你带 token 的 LAN 链接以明文呈现给 tailnet 成员，和 `lan-url.txt` 是同一种敏感级别，别把 tailnet 分享给别人即可。

### 看门狗（`lan-watch.mjs`）

启动器会顺手拉起一个小守护进程：

- 只做一件事：每 10 秒探测 `127.0.0.1:3080`，连续 **60 秒无人应答**才执行一次 `start-dsh-web.ps1 -Restart`，5 分钟冷却防循环；
- **不再因为换网/新 IP 重启 DSH**（换网由 `auto` 代理自己跟随，旧版的 `change:`/`restart:` 逻辑已删除）；
- 两个守护只会有一个（`lan-watch.pid` + 单实例检查）；日志：`lan-watch.log`；
- 不想要它就 `start-dsh-web.ps1 -NoWatch`（或直接杀掉 `lan-watch.pid` 里的进程）。

## 安全边界

- 本方案只把 GUI 暴露给**同一局域网**。要跨网络（4G / 别人的 Wi-Fi）访问，请用 **Tailscale**（组虚拟局域网，自己的设备之间直连）
  或 **Cloudflare 隧道**——注意隧道必须**保留浏览器 Host 头**并把隧道域名加进 `--trusted-host`，否则 `/api` 会被 403。
- `lan-url.txt` 与打印出来的链接里的 `token` 就是登录凭证，等同于密码，不要发到公开群 / 截图 / 公共仓库。
- DSH 的 web 端能执行代码（它就是编码代理的界面），所以「信任名单」这种事必须清楚自己在放宽什么：
  `--trusted-host` 只应列出你当前局域网里的地址，不要让 `-LanAddress` 指向不受控的网段。

## 许可证

MIT，见 [LICENSE](LICENSE)。
