# 插件与执行路径

## 跑通一个例子

1. 在侧栏「Plugins」中展开 `web-research`，部署 `1.0.0`。部署的包保存在本服务的 SQLite 数据库，多台客户端共用。
2. 进入「Bot 配置」，选择一个 Bot，核对 `web:search`、`web:fetch` 权限后启用。其他 Bot 不会同时获得权限。
3. 打开「工作流」页，在侧栏的「路径」分组或右上角 `+` →「新建执行路径」中新建路径，并在画布顶部选择绑定的 Bot；添加「插件工具」节点后，填写插件动作（`name[@version]/action`），可用 `web-research@1.0.0/search` 或 `web-research@1.0.0/fetch`。
4. 直接在同一张可视化画布里查看路径节点（触发器、插件工具、模型推理、Python、条件、审批、输出）；点击右上角「运行路径」输入 JSON 运行，用「历史」展开全部执行记录，选中某条历史后节点会合并显示该次运行的状态与结果。`web-research` 复用服务端已配置的网页网关、公网地址检查和正文长度限制；未配置网关 Key 时直接失败，不退回示例域名。

内置目录仍保留 `vote-tally`、`research-notes` 和旧版 `web-fetch` 供已有路径和授权继续使用。计票插件只按选项计数，群聊投票的共识规则独立运行。

计票兼容示例的输入如下，只有旧路径继续使用 `vote-tally` 时才需要：

```json
{"ballots":[{"option":"A"},{"option":"B"},{"option":"B"}]}
```

原画布的 `prompt` 和 `agent` 节点仍由原运行器执行。新路径有独立定义和检查点。它复用工作流模块授权、现有 Bot 和模型配置。人类可在工作流模块授权后手动启动。具备 `workflows.manage` 的 Bot 可通过 `paths_list` 识别自己的插件和路径，通过 `paths_run` 启动本人绑定的路径，通过 `paths_status` 查询自己启动的运行。聊天模型不能为自己开启插件或批准路径。插件配置不会给普通 Bot 额外授予工作流管理权限。

## 插件动作直接作为 Bot 工具

为 Bot 启用插件后，插件声明的每个动作都会自动进入该 Bot 的工具列表，命名规则为 `plugin__<插件名>__<动作名>`（插件名和动作名中的 `-` 转为 `_`；单动作插件的动作名为 `run`）。这些工具在普通群聊、私聊、Thread 和工作流 Agent 节点中都可用，权限严格沿用该 Bot 对插件版本的授权，动作参数和输出继续经过 Schema 校验。以后新增或修改非内核能力时，优先发布新的插件版本，不再把工具写进核心代码表。仍保留内置的 `web_search` / `web_fetch` 作为兼容入口。

## 定义和执行

每条路径绑定一个 Bot。步骤 ID 唯一，最多 64 步。默认下一步是列表中的下一个节点，也可写 `next` 指定唯一后继。`condition` 必须指定不同的 `yes` 和 `no`，`output` 是终点。保存时验证可达性、循环和跨分支引用。一条分支上独有的结果不能作为汇合后必需的输入。示例以两个独立出口解决这个问题。

| 节点 | 行为 |
| --- | --- |
| `trigger` | 可省略。若指定，需放在首位，可用 `input_schema` 校验输入。 |
| `tool` | `tool` 格式为 `插件名[@版本]/动作名`；没有动作的老插件仍可只写 `插件名[@版本]`。`params` 的每个叶子必须是数据引用。首轮失败后可按 `retry.max` 最多额外重试 5 次，退避支持 `exp` 与 `fixed`，最终失败即停止。 |
| `reason` | 只发送 `task`、解析后的 `input` 和 `out_schema`。不传 Bot 聊天、记忆、工具或其他节点记录。模型配置锁定在本次运行，返回必须是符合 Schema 的 JSON。超时默认 120 秒，最长 600 秒。 |
| `condition` | `on` 读取引用，`op` 支持 `eq/ne/gt/gte/lt/lte/contains/empty`。`empty` 与布尔值比较，空值、空字符串、空数组和空对象算空。 |
| `approval` | 等待人类确认。批准后输出 true 并继续，拒绝后终止。重启不自动审批。 |
| `output` | `from` 直接返回引用指向的 JSON 值。 |

引用可写 `$trigger.input`、`$s1.out`、`$s1.out.ranked.0.option`。`out` 名称仅作标注，不形成隐式变量。运行前对全部节点预检，包括本轮未走的分支。引用固定版本时，须与该 Bot 当前启用的版本相同。未指定版本则在启动时锁定已启用版本。模型节点结果、外部页面、文件内容和脚本可能变化，只有对相同输入做纯计算的原语能保证复现。运行记录保留版本、输入摘要哈希、执行耗时、尝试次数、失败原因、输出摘要及结果。`nondeterministic` 标识模型推理步骤。

## 插件发布和权限

未配置外部仓库时使用[内置离线目录](backend/plugin_repo/manifest.json)，每份内置发布文件都能用 `release_commit` 重建包含该文件的 Git 根提交指纹。离线指纹不对应应用仓库的历史提交。

自建插件仓库的根目录放 `manifest.json`，包放在 `plugins/<name>/<version>/plugin.json`。先将包提交，再在后续提交里写目录。每个版本记录完整的 40 位提交号、原始字节的 SHA-256 和字节数，文件建议固定为 LF。提交必须在指定分支历史内。目录可为不同版本分别指定权限、最低宿主版本、类型、超时和弃用状态。已部署版本的内容和权限不可覆盖，修改后需增加版本。

在工作区数据库同目录的 `plugin-source.json` 中二选一配置本地 Git 仓库或 HTTPS 仓库。配置只允许服务管理员在本机写入，网页不接受任意仓库 URL。外部源使用 Git CLI 的现有凭据，不要把令牌写入 URL。每 5 分钟同步目录，也可手动刷新。拉取失败时保留缓存和已部署版本。Git 服务端不支持部分克隆时，首次抓取可能包含更多对象。

```json
{"path":"D:/Repos/my-plugins","branch":"main"}
```

```json
{"url":"https://github.com/OWNER/REPOSITORY.git","branch":"main"}
```

声明式包可以是单动作的 `input`、`steps`、`output`，也可以用 `actions` 把同一类能力整合成一个插件包；多动作插件为每个动作单独声明输入、输出和所需权限，并可用 `result` 显式映射返回对象。参考[网页研究插件](backend/plugin_repo/plugins/web-research/1.0.0/plugin.json)和[研究笔记插件](backend/plugin_repo/plugins/research-notes/1.0.0/plugin.json)。原语的 `in` 可以使用配置常量、`$input` 及前面原语的命名输出。v1 只识别内置操作。

- `calc` 支持 `group_count`、`sort_desc`、`count`、`sum` 和基础四则运算。
- `template.render` 按 `{{字段}}` 替换文本。`regex` 支持 `search/findall/replace`，在独立限时进程中运行。
- `http.get` 仅支持列入 `http:example.com` 等白名单的公网 HTTPS 站点，固定 443 端口，核对解析结果，禁止重定向。旧版 `web-fetch` 是兼容示例，不应作为新路径的默认选择。
- `web.search` / `web.fetch` 复用服务端网页搜索与正文读取网关，分别要求 `web:search`、`web:fetch` 权限；网关未配置或公网地址校验失败时直接失败，不绕过安全边界。
- `file.read/write` 使用隔离的 Bot 虚拟文件空间，不接受宿主机路径。`file:read:notes`、`file:write:notes` 分别授权读写这个目录。写入和步骤成功记录在同一事务中提交。跨运行只通过显式读写共享内容。
- Schema 使用 JSON Schema 子集，支持基本类型、properties、required、additionalProperties 布尔值、items、enum、const、长度、数量和数值上下界。未支持的关键字会被拒绝。单个插件包最多 512 KiB，每个输入或输出最多 256 KiB，整个运行检查点最多 3 MiB。

`code` 包须显式声明 `kind` 为 `code`、`permissions` 为空数组、`language` 为 `py` 或 `js`，用 `source` 提供脚本，输入和输出仍需 Schema。默认未启用。服务端必须配有本地 Docker 及已拉取且固定摘要的 Linux 镜像。环境变量 `IM_PLUGIN_IMAGE_PY` 或 `IM_PLUGIN_IMAGE_JS` 指向 `镜像名@sha256:完整摘要`。镜像需带 `/usr/bin/timeout` 和 `python3` 或 `node`。脚本从标准输入读取 JSON，标准输出只写 JSON。运行时不挂载宿主目录，使用非特权账户、只读文件系统、空网络白名单、CPU/内存/进程数限制和硬超时。脚本没有网络例外，需要联网时单独使用授权的声明式 HTTP 步骤。没有隔离运行时不能执行，默认目录不含脚本。

## 运行与恢复

- `GET /api/plugins` 返回目录、安装状态和授权。`POST /api/plugins/refresh`、`install`、`configure` 分别刷新目录、部署、配置。启用时传 `bot_id/name/version/enabled/confirmed/permissions`，权限必须与该版本一致。
- `GET /api/paths` 获取路径和近期运行，`POST /api/paths` 保存。更新需传原 `id` 和 `revision`。`DELETE /api/paths/{id}` 保留历史运行。
- `POST /api/paths/{id}/preflight` 接收 `revision` 和 `input`。`POST /api/paths/{id}/runs` 额外要求 `request_id`。同一路径重发同一请求可取回原运行，修改输入、版本或调用人会被拒绝。
- `GET /api/path-runs/{id}` 查询进度，运行期间省略大输入和中间输出。`POST` 到其 `/decision` 子路由需传 `step_id` 和布尔值 `approved`。`/stop` 终止，`/retry` 从失败步骤恢复。重启时进行中的运行转为可重试，等待审批的运行继续等待。
- 新版本首次执行耗尽重试后失败，配置原子回退并告警，当前运行不替换已锁定版本。需要按旧版本重跑时，应创建新运行。停用或切换插件不会删除已保存的包和历史结果。
- 部署和授权记录、路径及检查点存于工作区数据库。不要在明文输入和输出中放凭据。

从 `prototype/backend` 运行 `python -m unittest -v test_paths`。测试使用独立目录和模拟模型，不访问实际对话。
