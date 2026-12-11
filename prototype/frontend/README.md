# Codync React 交互原型前端

前端以 Codync v2.57.2 的 React renderer 为基线，入口源码在 `src/renderer`，共享模型在 `src/shared`。本地 Python 原型通过 `src/renderer/demo/local-host.ts` 映射为 Codync Host API。

## 开发与构建

```powershell
cd D:\IM-Assistant\prototype\frontend
npm install
npm run typecheck
npm run build
```

`npm run build` 输出到 `dist/`。Python 服务检测到 `frontend/dist/index.html` 后会直接托管这个构建结果。

生产构建以 Safari 12 的 JavaScript 语法基线输出，供 iPhone iOS 14 的 Safari 正常解析；`src/renderer/demo/compat.ts` 会在应用启动前补齐旧 Safari 缺少的数组、克隆、UUID、超时信号和微任务 API。兼容代码只作用于浏览器原型入口，不改变原生 Electron renderer。

## 运行

```powershell
cd D:\IM-Assistant\prototype
python backend/server.py
```

默认地址为 `http://127.0.0.1:19422/`。

启用 `--auth-file` 时，未登录页面会跳转到 `/login`，由标准 HTML 表单完成登录并写入 30 天有效的 HttpOnly 会话 Cookie；API 只返回 JSON 401，不发送浏览器 Basic Auth 挑战。`/logout` 用于退出当前设备。

## 当前适配范围

- Bots 页面读取本地 bots、groups、conversations、models 和 devices。
- 群聊与 Bot 直接会话读取本地消息、引用和表情。
- 发送消息保留本地 `message_id` 幂等语义，并按 `@成员` 触发本地 Bot 回复。
- 表情回应写回现有 `PATCH /api/messages/:id/reactions`。
- Bot 的原版 Settings 面板和“编辑资料”弹窗中加入本地模型、设备和审批配置；群聊详情保持原版布局。
- 待审批任务可以在详情面板中批准或拒绝。
- 支持新建 Bot、新建群聊、编辑群成员、删除群聊、删除 Bot 和临时 Bot 转永久。
- Threads 使用上游原版列表与 transcript，本地任务会映射为可打开的执行线程。
- 工作流使用上游原版画布与运行 HUD，支持模拟执行、步骤结果、历史记录、审批暂停、停止和重试。
- 工作流和运行记录保存在 SQLite workspace JSON，新建、改名、启停、画布保存、运行和删除可跨刷新保留。
- “设置 → 沙盒”接入了真实的本机命令执行入口。每次运行创建独立工作目录，默认超时 5 秒（最大 15 秒），输出最多 64 KiB（接口最大 256 KiB），并只向子进程传递最小环境变量。
- 文件上传、语音、账号、远端电脑和 Codync Cloud 属于原生能力，在浏览器原型中保持不可用。

## 当前移除的产品入口

- Extensions 页面与 Marketplace。
- Usage 页面。
- Codync Cloud、账号入口和云电脑附件。
- Create template 与分享 Bot。
- Analytics 收集与上报。
- Fast mode。
- Connectors、Composio 与外部 Skills 安装区。
- Bot 详情中的 Computer 页签。
- 原生 Agent 后端安装、登录配置和多登录配置区。

这些模块仍保留在上游源码中，作为以后接入真实 Host API 时恢复的基础，但当前界面不提供入口。

## 上游来源

React renderer 和 shared models 来源于 Codync v2.57.2，遵循 Apache-2.0。许可证和来源文件保存在 `UPSTREAM-LICENSE`、`UPSTREAM-NOTICE` 与 `UPSTREAM-README.md`。
