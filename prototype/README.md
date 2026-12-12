# Codync 本地交互原型

这个原型用独立的本地服务试验 IM-Assistant 的 Bot、群聊和执行审批交互。源码版把消息、成员和任务保存在 `prototype/.local/workspace.sqlite`。直接运行 Windows 测试包 exe 时，默认数据目录为当前用户的 `%LOCALAPPDATA%\CodyncInteractionPrototype`。包内启动脚本可以指定另一处目录。

## 可以测试的交互

- 群外创建永久 Bot 并私聊，在新群里邀请它。群内创建临时 Bot，再转为永久，回到私聊继续。原群消息会保留。私聊和不同群的上下文暂按会话隔离。
- 群聊未点名时只保存消息。使用 `@成员` 或 `@所有人` 可触发回复，多个 Bot 按群成员顺序回答。私聊发送后由当前 Bot 回答。消息右键可回复或点名，悬停头像或昵称可查看成员资料。
- 对消息添加或取消表情回应，刷新页面后仍能看到结果。点击引用可以跳回原消息。
- 首次启动为空工作区，不包含示例群、示例 Bot、示例消息、示例模型或示例设备。先创建 Bot，再在 Bot 的“设置”中配置模型、执行设备与审批模式。

## 从源码运行

前端入口位于 `frontend/dist/index.html`，React 源码位于 `frontend/src/renderer`。开发时在 `frontend` 目录执行 `npm install` 和 `npm run build`。默认监听 `127.0.0.1:19422`。

```powershell
python prototype/backend/server.py
```

`--database` 可指定独立测试数据文件，`--port` 可指定端口，`--no-browser` 只启动服务。浏览器和原型服务可以分别关闭，关闭原型进程后数据库会保留。

## 消息接口

接口在本机单用户服务上运行。不同客户端可以连接同一个服务进程。

| 接口 | 用法 |
| --- | --- |
| `POST /api/conversations/{id}/messages` | 发送正文 `text`。客户端可以生成 `message_id`，重试同一条发送时沿用该编号。可传 `reply_to`、`invoke_bots` 和 `bot_ids`。响应包含 `message` 和 `replies`。 |
| `POST /api/conversations/{id}/messages/{message_id}/cancel-send` | 撤回尚未入库的群聊或私聊发送。使用本地发送编号，成功返回 `cancelled: true` 和 `message_id`。 |
| `POST /api/threads/{id}/messages/{client_nonce}/cancel-send` | 使用同一流程撤回 Thread 内尚未入库的发送。 |
| `GET /api/messages?after=0&limit=100` | 收取所有会话的新消息。客户端处理完本页后保存返回的 `cursor`，下一次将它作为 `after`。若 `has_more` 为真，立即继续取下一页。 |
| `GET /api/conversations/{id}/messages?after=0&limit=100` | 用同样的方式收取单个会话的历史。单会话游标和全部会话游标各自保存。 |
| `GET /api/state` | 首次加载工作区和已有消息。接着用响应的 `message_cursor` 开始增量收取。 |
| `PATCH /api/groups/{id}` | 更新群名和成员列表。 |
| `DELETE /api/groups/{id}` | 删除群聊及其会话和消息，成员 Bot 保留。 |
| `DELETE /api/bots/{id}` | 删除 Bot，并从群成员、直接会话、任务和相关消息中清理引用。 |
| `GET /api/workflows`、`POST /api/workflows` | 列出或创建工作流。 |
| `GET /api/workflows/{id}`、`PATCH /api/workflows/{id}`、`DELETE /api/workflows/{id}` | 读取、保存、启停、改名或删除工作流。 |
| `POST /api/workflows/{id}/runs`、`GET /api/workflows/{id}/runs` | 启动工作流并列出历史运行。 |
| `GET /api/workflow-runs/{id}`、`POST /api/workflow-runs/{id}/stop` | 读取运行详情或停止运行。 |
| `POST /api/workflow-steps/{id}/decision` | 批准或拒绝等待中的工作流步骤。 |
| `GET /api/workflow-steps/{id}`、`POST /api/workflow-steps/{id}/retry`、`POST /api/workflow-steps/{id}/stop` | 读取、重试或停止单个步骤。 |

用户消息先写入 SQLite。若该消息触发 Bot，其他客户端可以先收取用户消息，随后按保存顺序收到 Bot 回复。发送请求在本次已有回复写入后返回。连接中断后可用上次的游标继续收取。同一个发送编号重复提交会返回已保存的消息，改用同一编号发送不同内容会返回 HTTP 409。

撤回和消息入库按服务端事务的先后顺序生效。撤回先到时，迟到发送与使用原编号的重试都返回 HTTP 409 和 `message_send_cancelled`，重复撤回仍成功。消息已入库时，撤回返回 HTTP 409 和 `message_already_sent`，此时客户端保留已发送消息。撤回后的内容可用新编号重新发送。

## Bot 文件沙盒

在 **设置 → 沙盒** 中为每个 Bot 选择关闭、只读或可编辑，也可以单独开启模型审核。聊天、Thread 和普通工作流都能就地查看申请。整份覆盖、删除及大幅改动需要人工确认。批准后，原模型收到文件操作回执，继续完成同一轮任务。文件、待审记录和可恢复的调用进度都在本地 SQLite 中。具体权限、审核模型收到的数据及重启行为见[文件沙盒](SANDBOX.md)。

## 工作流执行

- 客户端每次新运行生成一个 `requestId`，网络重发沿用该编号。Bot 工具使用 `request_id`。同一工作流内相同编号返回已有运行，即使运行已失败或服务已重启。省略编号会创建新运行。复用编号但改变 `fromNodeId` 会返回 HTTP 409。
- 运行保留启动时的画布快照。后端按连线执行，条件支持 `contains`、`equals`、`empty`、`regex`。只有匹配 `branch: "yes"` 或 `branch: "no"` 的连线传递原输入，未命中分支记为 `skipped`。辅助提示词随所选节点读取，汇合点只执行一次。无连线的线性步骤按节点数组顺序执行。循环连线和缺少分支标记的条件出线会在运行前报错。
- 审批通过后按原图继续。仅当前失败的执行步骤允许重试。重试保留旧记录，在同一运行内新增步骤编号并递增 `attempt`，沿用原输入，返回 `running` 时仍需等待结果。拒绝审批、已停止或过期的步骤不能重试。外部操作若已发生，停止不会回滚，重试前需核实结果。
- `/api/sync` 通过 `workflowActivity` 发送每个工作流最近的运行编号、步骤编号和状态。完整输入输出按需读取运行详情。请求去重覆盖已写入的运行记录，进程中断时不会自动重放未确认的外部操作。

## 自主研究

在已保存的 Bot 设置中打开 **Bot 配置**，选择支持工具调用的模型，开启 **自主研究** 后保存。首次使用需要批准 Threads 和工作流。授权只对这个 Bot 和当前模型生效。更换模型、上游模型 ID 或接口地址后需要重新授权。撤销任一模块授权也会停止在途研究并清除相关授权。

可以在私聊、明确点名的群聊或用户创建的 Thread 中试用。例如发送“请研究这两条到货记录，按箱和件分别汇总并引用原文。周一到货 23 箱，周二到货 7 件。”模型决定是否调用研究工具。研究以当条消息和直接引用的文字为材料，也可从研究画布输入新材料。节点和复核均使用同一模型的独立上下文，不能自行联网、执行命令或批准步骤。

任务记录中可查看目标、计划、验收条件、结果和依据。打开工作流画布可以检查分支、批准等待中的步骤或重试执行失败的步骤。通过复核后才记录对应版本和分支的验证进度。修改画布后重新验证。详见 [自主研究工具与执行规则](RESEARCH.md)。

## 四模型投票

群内选择四个使用不同模型的 Bot 发起一场投票。群聊卡片与投票详情实时展示每个模型的动作和已提交内容，可展开查看提案、逐人投向、暂计票数和最终计票。服务端推进两轮流程并保存完整记录。需要人工裁定时，会话挂起，等待明确裁定后再继续。[投票接口与记录格式](VOTING.md)

## 配置真实模型

在 Bot 的“设置”标签或“编辑资料”弹窗中打开“模型配置”。模型配置属于单个 Bot，群聊详情和 Bot 详情都不显示这组本地设置。新增或编辑时才展开表单。填写以下内容：

- 模型名称：在 Bot 模型选择器里显示的名称。
- 接口地址：OpenAI 兼容接口的基址，例如 `https://api.example.com/v1`。局域网可使用 `http://192.168.1.20:11434/v1` 一类的私有 IP 地址，支持私有 IPv4 和 IPv6 ULA。服务器需要能直接访问该地址。
- 上游模型 ID：可以直接输入，也可以先填写接口地址和密钥，再点击“从上游获取”，从 `/models` 返回结果中选择。
- API 密钥：可直接保存在本机后端；也可只填写环境变量名，让密钥由服务进程环境提供。
- 测试：保存后发出一次最小的 Chat Completions 请求，验证地址、密钥和模型 ID。

“测试”按钮会调用一次真实供应商接口，可能产生少量用量。提示词只要求模型回复 `OK`。头像颜色和形状通过同一资料保存流程写入后端，刷新后保留。

密钥保存在 `.local/models.json`，该目录仅 SYSTEM 和管理员可访问；模型列表和 API 响应只返回 `has_api_key` 布尔值，不返回密钥内容。模型仍被任何 Bot 使用时，删除请求会返回 409。

模型配置接口：

| 接口 | 用法 |
| --- | --- |
| `GET /api/models` | 列出演示模型和已配置模型（不含密钥）。 |
| `POST /api/models` | 新增一个 OpenAI 兼容模型。 |
| `POST /api/models/discover` | 使用当前接口地址和密钥读取上游 `/models` 列表，可传已有模型 ID 复用已保存密钥。 |
| `PATCH /api/models/{id}` | 更新名称、接口地址、上游模型 ID、密钥或密钥环境变量。 |
| `POST /api/models/{id}/test` | 发起真实连接测试。 |
| `DELETE /api/models/{id}` | 删除未被 Bot 引用的模型。 |

配置文件格式继续保留对 `api_key_env` 的支持；也可在服务端配置文件中使用 `api_key`。前端会话和前端 API 响应不会收到密钥原文。
