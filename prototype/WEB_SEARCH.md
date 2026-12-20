# Bot 网页搜索与读取

`web_search` 用关键词搜索公开网页。`web_fetch` 打开指定的公开 HTTP(S) 链接并读取文字，可用于核对搜索结果或总结用户给出的链接。

在运行 IM-Assistant **服务端进程**的环境里设置 `IM_WEB_SEARCH_KEY`，值为 Agent2API 网关 Key。服务重新加载环境后，会用 Bearer 令牌连接 `http://192.168.1.155:3065/mcp/web-search`。设置成功后，启用了聊天工具的 Bot 会自动获得这两项工具。浏览器和 PC 执行进程继续连接原 IM-Assistant 地址。

示例消息可以是「搜索 SQLite WAL 官方文档，打开最相关的页面，用中文解释检查点，并给出链接」。也可以直接发一个公网 URL，请 Bot 打开读取。

网关请求只包含搜索关键词或指定网址。局域网这一段使用明文 HTTP。`web_fetch` 会先拒绝解析到私网的初始 URL，网关仍需在实际连接和跟随重定向时检查目标地址。网页文字会带有长度上限。

生产配置可用 `webSearchCredentialModel` 引用同一网关下已配置的模型凭据。若本机代理把公网域名映射到 `198.18.0.0/15`，可启用 `webSearchPublicDns`，仅在收到这类地址时向 Cloudflare DNS 发送域名复查。

若 Agent2API 的抓取供应商尚未配置，可启用 `webSearchDirectFetch`。此时搜索仍走网关。网关确认缺少抓取配置时，服务端直接读取公网 HTTPS 页面，对每次跳转重新检查目标，并按原域名验证 TLS 证书。备用请求不携带网关 Key、浏览器登录凭据或 Cookie。
