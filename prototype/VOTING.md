# 四模型讨论与投票

一个群在同一时间运行一场投票。发起时选择四名群内 Bot，分别使用四个已配置模型。服务端保存参会模型名单、当前阶段、进度、裁定与历史记录。服务重启时继续处理未结束的会话，待人工裁定的会话继续等待。

## 让 Bot 从群聊发起投票

在群内发送「@DeepSeek 基于现有方案中的冲突点发起投票」。被点名的 Bot 查看当前讨论，拟定议题。没有该群授权时先在当前群创建待批准请求。用户批准后，根据该请求直接发起投票。授权仅属于当前群和该 Bot，后续在本群点名时可以直接发起，可随时在本群撤销授权。

工具可指定四名使用不同模型的群成员，省略时由服务端选定。每条来源消息最多创建一场投票。批准或拒绝可安全重试。审批期间如果本群已经有进行中的投票，批准会返回 HTTP 409，请求继续保留待批准。投票快照以 initiator_bot_id 和 source_message_id 标记发起 Bot 和来源消息。

## 接口

| 方法及路径 | 请求 | 返回 |
| --- | --- | --- |
| POST /api/groups/{group_id}/voting-sessions | topic、bot_ids，可选 phase_seconds | 新投票的快照 |
| GET /api/groups/{group_id}/voting-sessions | — | sessions 数组，包含该群投票摘要 |
| GET /api/groups/{group_id}/voting-permissions | — | granted_bot_ids 和 requests。请求含 id、group_id、bot_id、source_message_id、topic、status、created_at，status 为 pending、approved 或 rejected |
| POST /api/groups/{group_id}/voting-permissions/requests/{request_id}/decision | approved 布尔值 | request 和 session，拒绝时 session 为 null |
| DELETE /api/groups/{group_id}/voting-permissions/{bot_id} | — | 撤销该 Bot 在当前群的发起授权 |
| GET /api/voting-sessions/pending | — | sessions 数组，只包含需要人工裁定的投票 |
| GET /api/voting-sessions/{id} | 可选 after=上次收到的 revision | 当前投票快照，等待期间没有变化则返回 `{"unchanged":true}` |
| POST /api/voting-sessions/{id}/reports/{report_id}/decision | violation 布尔值，可选 reason | 裁定后的快照 |
| POST /api/voting-sessions/{id}/stop | 空对象 `{}` | 停止运行中或待裁定的投票，返回已停止快照 |
| GET /api/voting-sessions/{id}/export | — | 已完成或已停止的 JSON 记录 |

发起示例

~~~json
{
  "topic": "首版怎样处理执行电脑离线？",
  "bot_ids": ["bot-a", "bot-b", "bot-c", "bot-d"],
  "phase_seconds": 120
}
~~~

- phase_seconds 默认 120 秒，范围 5 至 3600 秒。各阶段及各次三模型举报表决分别计时。提交收齐时提前结束。草稿、投前修正和定向修订可以在截止前反复编辑和纠正校验错误。到期后忽略迟到结果。
- 用户首次按 id 读取完整快照，随后用 `?after={revision}` 等待新版本。服务端在进度写入后通知所有等待者，最长等待 10 秒，期间不占用数据库事务。版本不同或投票已结束时立即返回当前快照。群聊卡片和详情共用一次读取，断线时保留上次进度，重连后读取最新快照。投票完成或停止、隐藏页面或关闭最后一个视图后停止跟进。接口沿用现有网页登录授权。
- 用户可在群聊卡片或详情中选择 **停止投票** 并确认。同一群可以立即发起下一场。停止时保存 `stopped_at` 和已公开内容，未结束阶段不结算，`result` 为 null。多次停止同一场不会重复结算，已完成的场次返回 409。模型端已收到的请求可能在之后结束，结果不会写回。群聊模型上下文不引用这场未完成的投票。
- status 取 running、awaiting_human、complete 或 stopped。deadline 为 UTC 时间或 null，progress 为当前阶段应参与人数与已完成人数。phase 为阶段标识。mode 为 report_votes 时，当前处于对应举报窗口内的三模型表决。pending_report_id 指向当前需要人类裁定的举报。
- stage 记录当前进度，包含 phase、mode、actors、completed、pending、failures 和 report_id。actors 是本阶段应参与的模型，completed 是已完成提交的模型，pending 是仍可提交或重试的模型，failures 记录失败次数。待人工裁定时 actors、completed 保留三名表决模型及其完成状态。列表接口也返回 stage。
- 详情的 activity 按模型 ID 给出 queued、running、retrying、completed、failed 或 stopped，含尝试次数 attempt 及可用的 started_at、submitted_at、reason。私有草稿、投前查重及投前修正期间，接口隐藏草稿、错误、条目数和个别模型的进度。阶段内的私有写入也不会触发公开快照更新。
- 新投票的 phase 依次为 draft、quality_review、quality_correction、abstention_1、ballot_1、challenge、reply、revision、campaign、campaign_review、abstention_2、ballot_2、complete。语义查重只在首轮前进行一次。质疑、回复和拉票的边界举报合并到拉票之后，每个模型仍有一次举报机会，每个举报仍由被举报者之外的三名模型表决。旧场次继续使用原阶段顺序。
- items 含所有已提交条目，包括零票条目。submitted_item_count 是提交总数。条目状态为 active、locked、removed 或 withdrawn，锁定条目带 locked_round。submissions 按模型 ID 记录五个槽位的条目 ID 或 null。rounds 以字符串 1、2 为键。declarations 公开显示 true 参与、false 弃权及 null 缺席。开票后公开 actual_voter_count、counts 和 abstentions。counts 按条目 ID 提供 self、external、total、v、round、consensus 和 common_priority。
- 用户在投票期间可以查看逐人选票 submitted_ballots 和暂计票数 provisional_counts。暂计按提交顺序保留全部选择，不用于判定共识。封盘后 ballots 是实际计入的选票，若有外部票未计入，另保留原始 submitted_ballots 供核对。详情和终稿导出使用同一份记录。
- challenges、replies 和 campaigns 保存公开文本。新场次的质疑与回复含 `item_version`。回复的 `disposition` 为 clarify、decline 或 unclarified。`revisions` 保存作者、关联回复、修改前后版本、原文、终稿和逐段 `diff`。`rounds` 中的 `item_versions` 和 `item_texts` 将该轮选票绑定到当时公开的版本。reports 保存举报原文、条款、三模型表决及人工 decision。exits 保存清退记录。
- result 按 consensus、common_priority、fallback 顺序合计最多六条。首轮优先项若在二轮锁定，只列入共识。类别内共识按锁定轮次、同轮按提交顺序，优先项按提交顺序。兜底从二轮有效且未达标条目中选取，二轮总票至少两张。排序依次看二轮外部赞成数、首轮外部赞成数、以 random_seed 随机打破平手。fallback_ranking 提供 round_2_total、round_2_external、round_1_external、eligible 和 selected。result.items 保留所有提交条目的标签与两轮统计，未参与某轮时该轮为 null。读取历史终稿时用已保存的各轮统计和种子按当前规则生成结果，历史选票与计票记录原样保留。投票结束后可导出逐人选票、汇总、裁定和异常记录。

## 阶段细节

- 新场次默认鼓励每个模型只交 2–3 条关键结论，最多 5 条，每条不超过 100 字。模型先私下起草，可增删或留空。确认时校验结构、重复正文和字数，超长会指出具体槽位与超出字数。截止未确认时取最后通过结构校验的草稿，没有有效稿则视为未提交。
- 投前由名单首位模型进行一次语义查重和跑题检查。重复标记交给较晚提交的作者。作者可以区分、修正或撤回被标记的条目，未确认时保留原稿。审核只提出修改建议，结论经本轮统一公示后才成为 v1。
- 每人可提交最多 3 条质疑，可集中指向同一条目。质疑点和引用依据均必填，各最多 30 字。已锁定条目可以被质疑。作者可对同一条目的质疑作一次合并回复。
- 回复阶段结束后，只有收到质疑、且作者明确选择澄清的有效条目可修订。作者应把回复中澄清的条件写回正文、保留原核心立场。服务端校验作者、条目状态和结构，修订范围通过公开 diff 核对。未确认、未回复、不采纳和已锁定的条目均保留原稿，其中未回复的有效条目标记为「未澄清」并进入次轮。次轮独立投终稿。已修订条目的首轮票留在原版本，不参与终稿的优先项资格或兜底同分比较。
- 发起投票时会保存同群最近 12 条用户与 Bot 消息，作为每个阶段的 discussion 上下文。模型因此能看到投票前的讨论、其他成员已公开的结论、质疑、回复和拉票过程。
- 普通群聊回复会附带最近三次投票的公开结论与过程摘要。完成投票后，所有模型继续讨论时都能看到最终共识、优先、兜底、票数和举报裁定，不需要用户重复粘贴投票结果。参会模型仍独立作答。群聊和投票提示只读取已结束阶段的内容和汇总票数，不会收到其他模型本阶段的提交或逐人选票。用户快照不包含模型提示词、私有推理或凭据。
- 两轮分别声明弃权和收票。有本人有效条目时必须自投一条。外部票位按声明参与人数减一提供，外部条目数不足时相应减少。外部票按支持优先顺序提交；封盘时，声明参与但漏交有效选票的人计为弃权，已交选票只统计前 v−1 张外部票。v 为实际提交有效选票的人数。
- 当轮 v 至少为 3，条目获得作者自投及其余全部投票者支持时锁定。有效未达共识条目获 v−1 张总票且含至少一张外部票时，记为共同优先项。首轮锁定条目从第二轮票池剔除。
- 拉票限本人一条有效且尚未达到首轮共识或共同优先的条目。拉票文本可以自愿说明自己的首轮投法。贬损其他条目争取支持适用举报条款。
- 人工裁定违规时，清退违规者所有尚未锁定的有效条目，保留已锁定共识和历史票。历史票不会转移或补投。人工裁定不违规时恢复流程。
- 人工裁定挂起期间不计时，也不发起后续模型调用。没有人工结论就持续等待。人类可以通过待裁定列表进入会话。
