# 方案协作 V1

在群聊的「方案」面板创建方案，填写目标、约束、主写 Bot 和正式成员。用户始终管理流程，创建时勾选参加表态后才计入表态和投票分母。起草、阅读或复核收集阶段可明确调整下一窗口的名单。历史表态和固定选项投票保留各自的名单。

同一群聊可以保留多份方案。方案面板左侧列出方案及当前阶段，右侧显示选中方案的完整进度；右上角「＋」用于新建，创建后原方案及历史记录仍保留。

方案进行中可由用户暂停和继续。暂停会停止自动协作、取消在途模型任务、冻结阶段与投票倒计时，并阻止其他方案动作；继续后按暂停前剩余时间恢复计时和自动推进。

## 从草稿到发布

1. 新方案默认自动协作。主写 Bot 逐段生成正文，其他正式成员可以一边阅读已完成段落，一边提交注释。用户可以手动编辑草稿。自动起草完成后，系统等用户确认「完成草稿」再进入全文阅读。自动起草中断后保留已完成段落，重试从下一段继续。
2. 同一轮内，同句同版本同范围的意见归入一个议题。全文阅读结束后，议题按正文顺序推进。分句质疑同时保存整句快照和 UTF-16 分句范围。单一分句议题的写回必须保留该范围之外的文字。已过期的锚点需要重新确认。
3. 每个议题由相关质疑方先发言，主写方随后回应，最多两轮。拟处理文本绑定正文版本，参与该议题的正式成员明确同意才写回。主写明确提交「保留原文」时，议题直接升级为分歧。
4. 复核先开放一轮收集，随后冻结清单。已有分歧和新问题按规则进入复核。已由主写明确拒绝的议题保留为分歧，冻结后直接检查能否投票。
5. 有可执行的备选项时，系统自动创建固定选项投票并召集该议题的相关成员。选项包含原文及已提出、可写回的修改，按相关投票名单过半决定。没有可执行的备选项、锚点发生变化或未能过半时，议题留待处理。
6. 冻结后由用户确认发布。发布版本保存正文和非阻断的待决事项。历史包含原句、分句注释、处理文本、表态、投票及写回结果。

升级前已创建的方案保留手动流程。创建 API 也可显式设置 `auto_advance: false`。

## 接口

| 方法与地址 | 功能 |
| --- | --- |
| `GET /api/groups/{group_id}/proposal` | 返回本群当前方案（活跃方案优先，否则最近已发布方案）。没有方案时 `proposal` 为 null |
| `GET /api/groups/{group_id}/proposals` | 返回本群方案列表及各自当前阶段、待决数和进行中投票数 |
| `POST /api/groups/{group_id}/proposal` | 创建方案。必填 `title`、`goal`、`writer_id`、`member_ids`。可选 `constraints`、`include_owner`、`phase_seconds`、`draft_paragraphs`、`auto_advance` |
| `GET /api/proposals/{id}` | 读取快照。可带 `?after=<revision>`，版本相同时返回 `{"unchanged":true}` |
| `POST /api/proposals/{id}/actions` | 提交动作并返回快照。可带 `revision` 拒绝旧版本请求，可带 `request_id` 去重 |

阶段依次为 `draft`、`reading`、`discussion`、`review_collect`、`review`、`frozen`、`published`。状态对象包含稳定句子 ID 和版本、注释锚点、当前议题、冻结选项、历史以及后台模型任务状态。

主要动作包括 `start_drafting`、`paragraph`、`replace_draft`、`finish_draft`、`annotate`、`merge`、`advance`、`discuss`、`propose`、`stance`、`close_issue`、`ask_bots`、`open_vote`、`vote`、`mark_blocking`、`publish`、`pause`、`resume`、`reopen`、`change_writer` 和 `set_members`。`stance` 附上 `issue_id`、`version`、`stance`。`vote` 附上 `vote_id` 和 `option_id`，后者为 null 时表示弃权。

正式成员也可以在群里被明确点名后使用 `proposal_get`、`proposal_act`。服务端校验会话、成员身份、当前模型和阶段。自动模式由服务端调度，失败或中断可重试当前窗口。手动模式通过「请 Bot 处理」请求当前窗口的模型动作。

运行 `python -m unittest -v test_proposals test_voting` 可验证发布、意见冲突、受控复议、固定选项计票和逐段并行评阅。
