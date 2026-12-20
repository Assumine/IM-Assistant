# IM-Assistant 正式部署

生产服务由两个 Windows 启动任务组成，均直接运行在 `D:\IM-Assistant`：

- `IM-Assistant Server`：运行 Python 后端，并同时提供已构建的 React 页面；只监听 `127.0.0.1:19422`。
- `IM-Assistant Tunnel`：运行 `cloudflared`，通过出站连接把本机服务映射到 HTTPS。当前默认使用 Quick Tunnel，不需要在路由器上开放入站端口。

## 首次安装

在 `D:\IM-Assistant` 使用 PowerShell 7：

```powershell
pwsh -NoProfile -File .\prototype\deploy\Install-Production.ps1
```

安装器会执行前端类型检查与生产构建，创建以下本地文件：

- `.local\deploy\basic-auth.json`：浏览器 会话登录 凭据摘要。
- `.local\deploy\access-password.txt`：首次登录使用的人类可读凭据；不要复制到仓库或日志。
- `.local\deploy\public-url.txt`：当前公网入口。
- `.local\deploy\logs\`：服务和隧道日志。

这些文件位于被忽略的 `.local` 目录。浏览器访问公网地址会先打开 `/login` 登录页，不再弹出浏览器或系统级 HTTP Basic Auth 对话框；用户名为 `codync`，密码从本机凭据文件读取。登录成功后使用 30 天有效的 HttpOnly 会话 Cookie，访问 `/logout` 可退出。

## 服务管理

`production.json` 的 `backendRelease` 可指定 `releases/<名称>/backend` 下的独立后端版本。该版本若包含 `frontend/index.html`，服务会同时使用同目录下的前端构建。否则使用项目原有的前端。各版本共用原工作区数据库。修改配置后重启 `IM-Assistant Server`。回退时恢复上次生产配置并重启。

```powershell
Get-ScheduledTask -TaskName 'IM-Assistant Server','IM-Assistant Tunnel'
Start-ScheduledTask -TaskName 'IM-Assistant Server','IM-Assistant Tunnel'
Stop-ScheduledTask -TaskName 'IM-Assistant Server','IM-Assistant Tunnel'
```

Quick Tunnel 的域名在隧道重启后会变化，因此适合联调。正式域名需要 Cloudflare 账号中的 Named Tunnel、托管域名和隧道凭据。将 [production.json](D:/IM-Assistant/prototype/.local/deploy/production.json) 的 `tunnel.mode` 改为 `named`、`tunnel.publicUrl` 填正式 HTTPS 地址、`tunnel.namedConfig` 指向本机 `cloudflared` 配置，再把正式域名或来源加入 `allowedHosts`、`allowedOrigins`，最后重启两个任务。

## 安全边界

- 后端不监听局域网网卡，公网流量经隧道到达回环地址。
- 所有页面和 API（健康检查除外）都要求 会话登录。
- 浏览器 POST 请求同时校验 Host、Origin 和 `Sec-Fetch-Site`。
- Cloudflare Quick Tunnel 仅放行 `*.trycloudflare.com` 的 Host 和对应 HTTPS Origin。
- 数据库、模型配置、凭据、日志和公网 URL 都不应提交到 Git。

## 当前 NATFRP 入口

固定端口入口：

`https://my.r37387722.nyat.app:47072/`

NATFRP 隧道记录：

- 隧道 ID：`30090189`
- 名称：`IM-Assistant Web 19422`
- 节点：`#68 福建三线PLUS1`
- 类型：`TCP`
- 固定远程端口：`47072`
- 本地目标：`127.0.0.1:19422`
- 自动 HTTPS：启用
- SakuraFrpService：自动启动，当前运行

生产配置已允许以下 Host 和 Origin：

- `my.r37387722.nyat.app:47072`
- `https://my.r37387722.nyat.app:47072`

Cloudflare `IM-Assistant Tunnel` 任务已禁用，保留用于紧急回滚。启用前需要先恢复生产配置中的 Quick Tunnel 允许项。
