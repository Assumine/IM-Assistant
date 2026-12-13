# 自主研究工具与执行规则

## 授权

- 本地工作区由用户通过 `PATCH /api/bots/{id}` 提交 `{"research_enabled":true}`，可在同一次请求里指定 `model_id`。关闭时提交 `false`。
- 工作区的 `threads` 和 `workflows` 授权是前提。客户端保存时会逐项请求缺失的授权。`GET /api/state` 里对应 Bot 的有效能力包含 `research.manage` 才表示授权成功。
- 研究权限默认关闭，管理 Bot 不可代授。共用模型的其他 Bot 需要分别授权。改显示名称不影响授权。
- 新 Bot 默认没有通用工作流管理权限。已有的显式 `workflows.manage` 保持独立。研究执行和复核不继承通用工具。用户仍可在画布管理工作流。
- 在「Bot 配置」中开启「工作流管理」并保存，即可让该 Bot 在普通对话中创建工作流。对应 `PATCH /api/bots/{id}` 的 `{"workflows_enabled":true}`，只要求工作区批准 `workflows`。关闭用 `false`，不改变其他能力或已有画布。该权限还允许修改、删除自己的普通画布及按权限运行工作流。调用 `workflows_create` 只提供 `title` 时会保存空白画布，不自动执行。

## 提交任务

直接使用 Bot 工具接口 `POST /api/bots/{id}/agent-tools`。通过对话发起时，模型使用同名工具，服务端从发起消息确定来源和去重编号。可先用 `{"tool":"research_paths","arguments":{}}` 查询可选路径。传入 `workflow_id` 可查看当前图和版本。

下面的请求在本地创建一个有输入、执行和输出节点的工作流，使用给定材料试跑。换一份材料时优先复用返回的 `workflowId`，并使用新请求编号。

```json
{
  "tool": "research_start",
  "arguments": {
    "request_id": "shipment-check-001",
    "goal": "核对到货量",
    "plan": ["提取到货数量和单位", "按单位汇总并核对原句"],
    "acceptance": "逐字保留依据，不合并不同单位",
    "input": "周一到货 23 箱，周二到货 7 件。",
    "title": "按单位核对到货量",
    "method": "从 {{input}} 提取各条数量，分单位汇总，保留原文。"
  }
}
```

每次只选一种执行方式。

| 字段 | 用途 |
| --- | --- |
| `workflow_id` | 运行已有工作流。建议一并传入从目录取得的 `revision`，防止误用已改动的图。 |
| `method` | 只需一个操作块时，传入通用方法。用 `{{input}}` 代表本轮变量。 |
| `path` | 确有多种处理方向时，使用画布原生 `nodes` 和 `edges`。服务端补坐标和执行 Bot。 |

创建新方法时可传 `parent_id` 记录参考工作流及其版本，原图保持不变。新图只需一个手动入口，执行节点必须属于当前 Bot，结果出口使用 `notify`。条件支持 `contains`、`equals` 和 `empty`。下例可直接替换上面请求中的 `method` 字段，另换一个请求编号。

```json
{
  "path": {
    "nodes": [
      {"id":"in","kind":"trigger"},
      {"id":"gate","kind":"condition","fields":{"op":"contains","value":"箱"}},
      {"id":"units","kind":"agent","fields":{"task":"逐行识别箱数，另列其他单位，保留原句"}},
      {"id":"other","kind":"agent","fields":{"task":"按原文单位分别汇总并保留原句"}},
      {"id":"out","kind":"output"}
    ],
    "edges": [
      {"from":"in","to":"gate"},
      {"from":"gate","to":"units","branch":"yes"},
      {"from":"gate","to":"other","branch":"no"},
      {"from":"units","to":"out"},
      {"from":"other","to":"out"}
    ]
  }
}
```

## 运行和复核

- 响应的 `result.taskId`、`workflowId`、`runId` 对应 Thread、画布和执行记录。通过 `GET /api/threads/{taskId}` 查询 `thread.research`，通过 `GET /api/workflow-runs/{runId}` 查看逐步输入、输出及重试记录。提交回执仅反映接纳时的状态。
- 计划、图、运行和开始回执一起落库。同一 Bot 的独立接口请求用 `request_id` 去重，改内容复用同一编号返回 409。用户在 Thread 内发起时直接使用当前任务。来自群聊的任务只在原群回复，之后在任务里单独追加的内容留在任务中。
- 在群聊回执、任务详情或工作流画布打开 **研究详情**，可查看本轮目标、计划、验收要求、各次尝试及证据。三个入口指向同一个 `runId`。任务列表同步进度，完整内容按需从 `GET /api/workflow-runs/{runId}` 返回的 `run.research` 和 `run.steps` 读取。旧轮次只能查阅。
- 在 `approval` 状态下可查看问题和输入，并由用户批准或拒绝。拒绝后不能靠重试跳过审批。执行失败保留失败步骤，用户可核对后重试。进程重启时，未知结果的步骤转为失败，待复核的任务自动恢复复核。
- 步骤完成后自动进入 `review_pending` 和 `reviewing`。复核服务中断或未返回有效判定及说明时标记为 `review_failed`，原始执行结果保留。选择 **仅重试复核** 时，客户端向 `POST /api/workflow-runs/{runId}/retry-review` 提交当前的 `reviewAttempt`，例如 `{"attempt":1}`。服务端重新检查授权和轮次，同时提交的旧序号只有一次可成功。复核重试不会再次执行节点。
- 运行结束后，服务端使用独立上下文检查结果。只有有效执行节点的输出抵达出口、模型明确通过且每条证据可在本轮材料逐字找到，才写入 `completed`。语义正确性依赖复核模型。明确否决或证据与原文不符时标记为 `needs_revision`，展示原因，不能通过重复复核替代修订。停止或撤权会丢弃尚未交付的结果。
- 路径目录的 `verified_branches` 和 `untested_branches` 按条件出线记录覆盖情况。所有出线分别验证并不保证所有可能的组合都已验证。画布改版后清空覆盖记录。
