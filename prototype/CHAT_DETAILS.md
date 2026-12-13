# 会话详情

本项目沿用 [Codync v2.57.2](https://github.com/leepokai/Codync/tree/v2.57.2) 的面板和方法名。Web 客户端通过登录后的 `POST /api/details/{method}` 访问 Python 服务。记忆和资料以本服务的工作区为准，不导入桌面版的账号、聊天记录和本地文件。

## 记忆

在私聊里告诉 Bot「请记住我希望先看结论」，然后在「记忆 → 这个 Bot」查看。要求所有 Bot 共享时，应明确说明。模型需支持工具调用。具备聊天工具的 Bot 可通过 `edit_memory`、`read_memory`、`search_memory` 编辑和查找笔记，`search_history` 只检索本次私聊。

- 「关于你」的开关控制当前 Bot 对共享层的使用。用户仍可查看共享层。群聊不注入私聊记忆。管理 Bot 创建的成员默认关闭共享。
- 「梦境」记录主记忆超出容量后移入笔记的旧内容。该操作不额外调用模型，也不运行桌面版的后台梦境任务。
- 记忆保存在 SQLite，聊天同步仅携带修订号和共享开关。清除 Bot 记忆会一并清除其私聊和关联资料，保留共享层。

## 资料库

资料库按会话列出最近 500 条含文件的消息和当前作品。Bot 可用 `send_file` 发送文本快照，或用 `publish_artifact` 创建和更新 HTML 作品。来源为正文或本人获准读取的沙盒文件。单份内容上限 5 MiB。预览仅显示静态内容，不运行脚本。下载保留原文。

## 绑定原生终端

终端供已登录用户操作。模型不能调用终端。未绑定、设备离线、只读或身份不匹配时拒绝连接。不会在服务端创建 Shell。

1. 在执行机运行 Codync 原生 Host。用已认证的私有隧道将其本机 HTTP 端口转发到服务端的独立回环端口，仅监听 127.0.0.1。不要将执行机 Host 直接暴露到公网。
2. 将执行机 Host 的认证令牌注入服务器进程的环境变量。配置中只填变量名。修改环境变量后需让服务进程重新加载环境。
3. 在工作区数据库同目录创建 `terminal-devices.json`。以下为示意值。用工作区 Bot 的实际编号替换 local-bot-id，用对应执行机上原生 Bot 的编号替换 remote-bot-id。Thread 需单独绑定，键取终端请求中的 botId，值为执行机上对应 Thread 的原生 Bot 编号。

```json
{
  "work-pc": {
    "name": "工作 PC",
    "terminal": true,
    "port": 29100,
    "computerId": "paired-computer-id",
    "tokenEnv": "IM_EXEC_PC_TOKEN",
    "bindings": {
      "direct:local-bot-id": "remote-bot-id"
    }
  }
}
```

4. 在 Bot 配置里选择对应的执行设备并保存。打开终端时服务核对 Host 的 `/health` 返回的 computerId，再调用原生 `botTerminal`。浏览器通过 `GET /api/term/{id}` 接收输出。标签页关闭时转发关闭请求。解除绑定会撤销服务端访问，远端进程如需终止请先关闭终端标签页。

## 验证

在 `prototype/backend` 下运行 `python -m unittest -v test_chat_details`。测试会创建独立工作区和模拟执行机，不会打开真实 Shell。
