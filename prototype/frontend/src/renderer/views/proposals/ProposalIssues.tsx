import { useMemo, useRef, useState } from 'react'
import type { Bot } from '@shared/models'
import {
  activityBelongsToIssue,
  activityBelongsToVote,
  activityEntries,
  activityLabelForSlot,
  activityStateLabel,
  activeIssue,
  activeSentences,
  annotationKindLabel,
  annotationStatusLabel,
  annotationStatusTone,
  asRecord,
  canOpenVote,
  canReopenIssue,
  cycleLabel,
  editKindLabel,
  findIssue,
  findSentence,
  formatCountdown,
  formatDateTime,
  historySummary,
  isContiguousSelection,
  issueDiscussionParticipants,
  issueStatusLabel,
  issueStatusToneFor,
  issueTurnDeadline,
  issueTurnStageLabel,
  issueVoters,
  parseProposalTime,
  sortByDocumentOrder,
  stanceLabel,
  stanceSummary,
  truncateText,
  voteThreshold,
  type EditKind,
  type ProposalAnnotation,
  type ProposalIssue,
  type ProposalSnapshot,
  type ProposalVote,
  type Stance,
} from '@shared/proposal'
import { Button, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { Dialog } from '../../components/Overlay'
import type { RunProposalAction } from './proposal-api'
import { ActorTag, actorName } from './ProposalActor'
import { ProposalAnnotationContent } from './ProposalTextDiff'

interface ProposalIssuesProps {
  proposal: ProposalSnapshot
  members: Bot[]
  now: number
  busy: string | null
  runAction: RunProposalAction
  askBots: (voteId?: string) => Promise<boolean>
  selectedIssueId: string | null
  setSelectedIssueId: (id: string | null) => void
}

type IssueFilter = 'all' | 'open' | 'done' | 'backlog'
const FINISHED = new Set(['resolved', 'decided', 'merged'])

export function ProposalIssues({
  proposal,
  members,
  now,
  busy,
  runAction,
  askBots,
  selectedIssueId,
  setSelectedIssueId,
}: ProposalIssuesProps) {
  const [filter, setFilter] = useState<IssueFilter>('all')
  const active = activeIssue(proposal)
  const selected = findIssue(proposal, selectedIssueId) ?? active ?? proposal.issues[0] ?? null
  const counts = useMemo(() => ({
    all: proposal.issues.length,
    open: proposal.issues.filter((issue) => !FINISHED.has(issue.status)).length,
    done: proposal.issues.filter((issue) => FINISHED.has(issue.status)).length,
    backlog: proposal.issues.filter((issue) => issue.cycle === 'backlog' && !FINISHED.has(issue.status)).length,
  }), [proposal.issues])

  const visibleIssues = useMemo(() => {
    const ordered = [...proposal.issues].sort((a, b) => {
      if (a.id === proposal.active_issue_id) return -1
      if (b.id === proposal.active_issue_id) return 1
      if (FINISHED.has(a.status) !== FINISHED.has(b.status)) return FINISHED.has(a.status) ? 1 : -1
      return 0
    })
    if (filter === 'open') return ordered.filter((issue) => !FINISHED.has(issue.status))
    if (filter === 'done') return ordered.filter((issue) => FINISHED.has(issue.status))
    if (filter === 'backlog') return ordered.filter((issue) => issue.cycle === 'backlog' && !FINISHED.has(issue.status))
    return ordered
  }, [proposal.issues, proposal.active_issue_id, filter])

  if (!proposal.issues.length) {
    return (
      <div className="proposal-tab-content proposal-issues-tab">
        <div className="proposal-empty-state">
          <div className="proposal-empty-title">还没有分歧议题</div>
          <div className="proposal-copy proposal-copy-muted">在正文中选择句子并提交补充或质疑后，系统会自动生成议题。讨论阶段会按正文位置逐项打开。</div>
        </div>
      </div>
    )
  }

  const filters: { id: IssueFilter; label: string; count: number }[] = [
    { id: 'all', label: '全部', count: counts.all },
    { id: 'open', label: '待处理', count: counts.open },
    { id: 'done', label: '已完成', count: counts.done },
    { id: 'backlog', label: '后续', count: counts.backlog },
  ]

  return (
    <div className="proposal-tab-content proposal-issues-tab">
      <div className="proposal-issue-browser">
        <div className="proposal-filter-row" role="tablist" aria-label="筛选议题">
          {filters.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={filter === item.id}
              className={`proposal-filter-chip${filter === item.id ? ' on' : ''}`}
              onClick={() => setFilter(item.id)}
            >
              {item.label}<span>{item.count}</span>
            </button>
          ))}
        </div>
        {proposal.issues.length > 1 ? (
          <div className="proposal-issue-list" aria-label="议题列表">
            {visibleIssues.map((issue) => {
              const isActive = issue.id === proposal.active_issue_id
              const isSelected = issue.id === selected?.id
              return (
                <button
                  key={issue.id}
                  type="button"
                  className={`proposal-issue-row${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
                  onClick={() => setSelectedIssueId(issue.id)}
                >
                  <span className={`proposal-status-dot tone-${issueStatusToneFor(issue)}`} />
                  <span className="proposal-issue-row-title">{issue.title}</span>
                  {issue.blocking && !FINISHED.has(issue.status) ? <span className="proposal-tiny-badge danger">阻断</span> : null}
                  {isActive ? <span className="proposal-tiny-badge accent">当前</span> : null}
                  <span className="proposal-issue-row-meta">{cycleLabel(issue.cycle)} · {issueStatusLabel(issue.status, issue.close_reason)}</span>
                </button>
              )
            })}
            {!visibleIssues.length ? <div className="proposal-empty-inline">这个筛选下没有议题。</div> : null}
          </div>
        ) : null}
      </div>

      {selected ? (
        <IssueDetail
          key={selected.id}
          proposal={proposal}
          issue={selected}
          members={members}
          now={now}
          busy={busy}
          runAction={runAction}
          askBots={askBots}
          isActive={selected.id === proposal.active_issue_id}
          onSelectIssue={setSelectedIssueId}
        />
      ) : null}
    </div>
  )
}

function IssueDetail({ proposal, issue, members, now, busy, runAction, askBots, isActive, onSelectIssue }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  members: Bot[]
  now: number
  busy: string | null
  runAction: RunProposalAction
  askBots: (voteId?: string) => Promise<boolean>
  isActive: boolean
  onSelectIssue: (id: string | null) => void
}) {
  const [closeDialog, setCloseDialog] = useState(false)
  const issueAnnotations = proposal.annotations.filter((annotation) => issue.annotation_ids.includes(annotation.id) || annotation.issue_id === issue.id)
  const issueActivity = activityEntries(proposal).filter((job) => activityBelongsToIssue(job.slot, issue.id))
  const runningIssueActivity = issueActivity.filter((job) => job.state === 'running').length
  const failedIssueActivity = issueActivity.filter((job) => job.state === 'failed' || job.state === 'interrupted').length
  const activePhase = ['discussion', 'review'].includes(proposal.phase)
  const canDiscuss = isActive && activePhase
  const closed = FINISHED.has(issue.status)
  const autoMode = proposal.auto_advance !== false
  const participants = issueDiscussionParticipants(proposal, issue)
  const writerName = actorName(participants.writerId, members)
  const challengerNames = participants.challengerIds.length
    ? participants.challengerIds.map((actorId) => actorName(actorId, members)).join('、')
    : '质疑方'
  const issueSpans = [...new Map(issueAnnotations.flatMap((annotation) => {
    const span = annotation.span
    return span && span.text ? [[`${span.sentence_id}:${span.start}:${span.end}`, span] as const] : []
  })).values()]
  const writerRejected = Boolean(issue.writer_rejected) || (issue.proposal?.kind === 'keep' && issue.proposal.author_id === proposal.writer_id)
  const hasVote = proposal.votes.some((vote) => vote.issue_id === issue.id)
  const escalated = writerRejected || ['disputed', 'ready_to_vote', 'voting'].includes(issue.status) || hasVote
  const turnDeadlineText = formatCountdown(issueTurnDeadline(issue), now)
  const turnExpired = Boolean(issue.turn?.expired)
  const closeReason = issue.close_reason
  const closeReasonText = issueStatusLabel(issue.status, closeReason)
  const missingMaterialBasis = closeReason === 'missing_material' ? issue.proposal?.basis?.trim() ?? '' : ''
  const missingMaterialTitle = closeReason === 'missing_material' ? '需要你补充材料' : ''
  const original = findIssue(proposal, issue.reopens)
  const mergedTarget = findIssue(proposal, issue.merged_into)
  const dependencyIssues = issue.depends_on.flatMap((id) => {
    const dependency = findIssue(proposal, id)
    return dependency ? [dependency] : []
  })
  const windowNoun = proposal.phase === 'review' ? '复核' : '讨论'
  const closeMessage = (() => {
    if (writerRejected) return '主写已拒绝该质疑，结束讨论后会将本议题保留为分歧，等待后续复核与固定选项投票。'
    if (!issue.proposal) return `尚未拟定处理方案。结束${windowNoun}后，本议题会记录为「${issueStatusLabel(issue.status, 'no_draft')}」并打开下一项。`
    const summary = stanceSummary(proposal, issue)
    if (summary.voters.length > 0 && summary.counts.agree === summary.voters.length) {
      return issue.proposal.kind === 'defer'
        ? `全体已同意暂不决策，本议题会记录为「需要补充材料」，并打开下一项。`
        : `全体已同意当前处理方案，将写回正文并打开下一项。`
    }
    if (summary.counts.disagree > 0) return `当前存在不同意，本议题会保留为未解决分歧并打开下一项。`
    const missing = summary.voters.some((actor) => !issue.stances[actor])
    const reason = missing ? 'missing_stances' : 'unconfirmed'
    return `尚未取得全体明确同意，本议题会记录为「${issueStatusLabel('awaiting', reason)}」并打开下一项。`
  })()

  return (
    <article className="proposal-card proposal-issue-detail">
      <div className="proposal-issue-head">
        <div className="proposal-issue-title-row">
          <h3 className="proposal-issue-title">{issue.title}</h3>
          <div className="proposal-issue-badges">
            {isActive ? <span className="proposal-tiny-badge accent">当前窗口</span> : null}
            {writerRejected ? <span className="proposal-tiny-badge danger">主写拒绝质疑</span> : null}
            {escalated && issue.status !== 'disputed' ? <span className="proposal-tiny-badge attention">已升级为分歧</span> : null}
            <span className={`proposal-tiny-badge tone-${issueStatusToneFor(issue)}`}>{closeReasonText}</span>
            <span className="proposal-tiny-badge">{cycleLabel(issue.cycle)}</span>
          </div>
        </div>
        {original ? (
          <button type="button" className="proposal-link-button" onClick={() => onSelectIssue(original.id)}>
            重开自：{truncateText(original.title, 32)}
          </button>
        ) : null}
        {mergedTarget ? (
          <button type="button" className="proposal-link-button" onClick={() => onSelectIssue(mergedTarget.id)}>
            已并入：{truncateText(mergedTarget.title, 32)}
          </button>
        ) : null}
        {issue.turn && !turnExpired ? (
          <div className="proposal-turn-row">
            <span className="proposal-turn-who">
              <ActorTag actorId={issue.turn.actor_id} members={members} size={16} />
              <span>{issueTurnStageLabel(issue.turn.stage)}</span>
            </span>
            <span className={`proposal-turn-timer${turnDeadlineText === '已到期' ? ' expired' : ''}`}>
              {turnDeadlineText ? `当前 Bot 剩余 ${turnDeadlineText}` : '当前 Bot 正在处理'}
            </span>
          </div>
        ) : null}
      </div>

      {closeReason ? (
        <div className={`proposal-close-reason${closeReason === 'missing_material' ? ' needs-material' : ''}`}>
          <div className="proposal-close-reason-head">
            <span className="proposal-close-reason-label">{missingMaterialTitle || '结束原因'}</span>
            {!missingMaterialTitle ? <span className="proposal-close-reason-value">{closeReasonText}</span> : null}
          </div>
          {missingMaterialBasis ? (
            <div className="proposal-close-reason-basis">
              <span>缺项与影响</span>
              <strong>{missingMaterialBasis}</strong>
            </div>
          ) : null}
        </div>
      ) : null}

      {issueSpans.length ? (
        <div className="proposal-issue-scopes">
          <span className="proposal-meta-label">分歧分句</span>
          {issueSpans.map((span) => (
            <span key={`${span.sentence_id}:${span.start}:${span.end}`} className="proposal-span-chip">{span.text}</span>
          ))}
        </div>
      ) : null}

      {!closed && (writerRejected || escalated) ? (
        <div className={`proposal-escalation-banner${writerRejected ? ' rejected' : ''}`}>
          <Icon name="exclamationmark.triangle" size={15} />
          <div>
            <strong>{writerRejected ? '主写拒绝该质疑，已升级为分歧' : '该议题已升级为分歧'}</strong>
            <span>
              {writerRejected
                ? '主写保留原句并给出拒绝依据，不再按普通建议直接关闭；系统会继续进入复核和固定选项投票。'
                : '自动流程将继续进入复核与固定选项投票，由全体成员决定是否采纳修改。'}
            </span>
          </div>
        </div>
      ) : null}

      {dependencyIssues.length ? (
        <div className="proposal-dependency-row">
          <span className="proposal-meta-label">依赖已解决议题</span>
          {dependencyIssues.map((dependency) => (
            <button key={dependency.id} type="button" className="proposal-link-button" onClick={() => onSelectIssue(dependency.id)}>
              {truncateText(dependency.title, 22)}
            </button>
          ))}
        </div>
      ) : null}

      {issueActivity.length ? (
        <div className="proposal-issue-activity">
          {issueActivity.map((job) => (
            <div key={job.slot} className={`proposal-activity-row ${job.state}`}>
              {job.state === 'running' ? <Spinner size={12} /> : <span className={`proposal-status-dot tone-${job.state === 'complete' ? 'success' : 'danger'}`} />}
              <div className="proposal-activity-copy">
                <div className="proposal-activity-title">
                  {actorName(job.actor_id, members)} · {activityLabelForSlot(job.slot)} · {activityStateLabel(job.state)}
                </div>
                {job.reason ? <div className="proposal-activity-reason">{job.reason}</div> : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {isActive && activePhase ? (
        autoMode ? (
          <div className="proposal-auto-discussion">
            <div className="proposal-auto-panel">
              <span className={`proposal-auto-pill${runningIssueActivity > 0 ? ' running' : failedIssueActivity > 0 ? ' failed' : ''}`}>
                {runningIssueActivity > 0 ? <Spinner size={11} /> : failedIssueActivity > 0 ? <Icon name="exclamationmark.triangle" size={12} /> : <Icon name="sparkles" size={12} />}
                <span>
                  {runningIssueActivity > 0
                    ? `自动讨论中 · ${runningIssueActivity} 位`
                    : failedIssueActivity > 0
                      ? `自动讨论中断 · ${failedIssueActivity} 项`
                      : issue.messages.length ? '等待下一位自动发言' : '自动讨论排队中'}
                </span>
              </span>
              {failedIssueActivity > 0 ? (
                <Button kind="secondary" disabled={Boolean(busy)} onClick={() => void askBots()}>重试自动讨论</Button>
              ) : null}
            </div>
            <span className="proposal-field-hint">
              {challengerNames} 先说明，{writerName} 再回应；后一位会读取前一位完整消息，主写可选择采纳、修改或拒绝质疑。
            </span>
          </div>
        ) : (
          <div className="proposal-issue-window-actions">
            <span className="proposal-field-hint">每次请求只让相关 Bot 在当前窗口发言、拟稿或表态。</span>
            <Button kind="secondary" disabled={Boolean(busy) || runningIssueActivity > 0} onClick={() => void askBots()}>
              {runningIssueActivity ? 'Bot 正在处理当前议题…' : '请 Bot 处理当前议题'}
            </Button>
          </div>
        )
      ) : null}

      <IssueAnnotations proposal={proposal} issue={issue} annotations={issueAnnotations} members={members} />

      <IssueMessages issue={issue} members={members} busy={busy} canDiscuss={canDiscuss} runAction={runAction} />

      <IssueProposalEditor proposal={proposal} issue={issue} members={members} busy={busy} canEdit={canDiscuss} runAction={runAction} />

      {issue.proposal && !writerRejected ? (
        <StancePanel proposal={proposal} issue={issue} members={members} busy={busy} canStance={canDiscuss} runAction={runAction} />
      ) : null}

      <VoteSection proposal={proposal} issue={issue} members={members} now={now} busy={busy} runAction={runAction} askBots={askBots} onSelectIssue={onSelectIssue} />
      {canReopenIssue(proposal, issue) ? <ReopenForm proposal={proposal} issue={issue} busy={busy} runAction={runAction} /> : null}
      <IssueHistory proposal={proposal} issue={issue} members={members} />

      {isActive && activePhase ? (
        <div className="proposal-issue-danger-row">
          <Button kind="destructive" disabled={Boolean(busy)} onClick={() => setCloseDialog(true)}>提前结束{windowNoun}</Button>
        </div>
      ) : null}

      <Dialog
        open={closeDialog}
        title={`结束当前${windowNoun}？`}
        message={closeMessage}
        cancel={`继续${windowNoun}`}
        onClose={() => setCloseDialog(false)}
        actions={[{ title: `结束当前${windowNoun}`, action: () => void runAction('close_issue', { issue_id: issue.id }, `当前${windowNoun}已结束`) }]}
      />
    </article>
  )
}

function IssueAnnotations({ proposal, issue, annotations, members }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  annotations: ProposalAnnotation[]
  members: Bot[]
}) {
  return (
    <section className="proposal-subsection">
      <div className="proposal-section-head">
        <div className="proposal-subsection-title">意见与质疑</div>
        <span className="proposal-count-pill">{annotations.length} 条</span>
      </div>
      {annotations.length ? (
        <div className="proposal-issue-annotations">
          {annotations.map((annotation) => {
            const sentenceText = annotation.sentence_ids.map((id) => findSentence(proposal, id)?.text ?? '').join('')
            return (
              <div key={annotation.id} className={`proposal-issue-annotation status-${annotation.status}`}>
                <div className="proposal-annotation-head">
                  <ActorTag actorId={annotation.author_id} members={members} size={18} />
                  <span className={`proposal-tiny-badge kind-${annotation.kind}`}>{annotationKindLabel(annotation.kind)}</span>
                  {annotation.status !== 'stale' ? (
                    <span className={`proposal-tiny-badge tone-${annotationStatusTone(annotation.status)}`}>{annotationStatusLabel(annotation.status)}</span>
                  ) : null}
                  <span className="proposal-annotation-time">{formatDateTime(annotation.at)}</span>
                </div>
                <ProposalAnnotationContent annotation={annotation} sentenceText={sentenceText} />
              </div>
            )
          })}
        </div>
      ) : (
        <div className="proposal-empty-inline">{issue.reopens ? '重开议题沿用原议题意见，原记录不会覆盖。' : '这个议题暂时没有注释记录。'}</div>
      )}
    </section>
  )
}

function IssueMessages({ issue, members, busy, canDiscuss, runAction }: {
  issue: ProposalIssue
  members: Bot[]
  busy: string | null
  canDiscuss: boolean
  runAction: RunProposalAction
}) {
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [composerOpen, setComposerOpen] = useState(false)
  const used = issue.round_messages?.owner ?? 0
  const remaining = Math.max(0, 2 - used)
  const orderedMessages = useMemo(() => issue.messages
    .map((message, index) => ({ message, index, time: parseProposalTime(message.at) }))
    .sort((left, right) => {
      if (left.time !== null && right.time !== null && left.time !== right.time) return left.time - right.time
      if (left.time !== null && right.time === null) return -1
      if (left.time === null && right.time !== null) return 1
      return left.index - right.index
    })
    .map((row) => row.message), [issue.messages])
  const canCompose = canDiscuss && !FINISHED.has(issue.status)

  async function send() {
    const clean = text.trim()
    if (!clean) {
      setError('请输入讨论内容')
      return
    }
    if (clean.length > 3000) {
      setError('单次发言最多 3000 字')
      return
    }
    setError('')
    const ok = await runAction('discuss', { issue_id: issue.id, text: clean }, '讨论发言已提交')
    if (ok) {
      setText('')
      setComposerOpen(false)
    }
  }

  return (
    <section className="proposal-subsection">
      <div className="proposal-section-head">
        <div className="proposal-subsection-title">讨论记录</div>
        <div className="proposal-discussion-head-actions">
          <span className="proposal-count-pill">{orderedMessages.length} 条</span>
          {canCompose ? (
            <button
              type="button"
              className={`proposal-discussion-add${composerOpen ? ' on' : ''}`}
              aria-label="补充发言"
              aria-expanded={composerOpen}
              title="补充发言"
              onClick={() => setComposerOpen((previous) => !previous)}
            >
              <Icon name="plus" size={13} />
            </button>
          ) : null}
        </div>
      </div>

      {orderedMessages.length ? (
        <div className="proposal-message-list">
          {orderedMessages.map((message, index) => (
            <div key={`${message.at ?? index}-${index}`} className="proposal-message">
              <div className="proposal-message-head">
                <ActorTag actorId={message.author_id} members={members} size={18} />
                <span className="proposal-message-time">{formatDateTime(message.at)}</span>
              </div>
              <div className="proposal-message-text">{message.text}</div>
            </div>
          ))}
        </div>
      ) : (
        <div className="proposal-empty-inline">暂无讨论记录</div>
      )}

      {composerOpen && canCompose ? (
        <div className="proposal-discussion-compose">
          <textarea
            className="proposal-textarea"
            rows={2}
            maxLength={3000}
            autoFocus
            value={text}
            disabled={remaining === 0 || Boolean(busy)}
            placeholder={remaining === 0 ? '本轮讨论的发言名额已用完' : '说明你的理由、反例或需要补充的信息…'}
            onChange={(event) => { setText(event.target.value); setError('') }}
          />
          {error ? <div className="proposal-field-error">{error}</div> : null}
          <div className="proposal-inline-actions">
            <span className="proposal-field-hint">剩余 {remaining}/2 次</span>
            <Button kind="secondary" disabled={remaining === 0 || Boolean(busy)} onClick={() => void send()}>
              {busy === 'discuss' ? '正在发送…' : '发表讨论'}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
function IssueProposalEditor({ proposal, issue, members, busy, canEdit, runAction }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  members: Bot[]
  busy: string | null
  canEdit: boolean
  runAction: RunProposalAction
}) {
  const edit = issue.proposal
  const writerRejected = Boolean(issue.writer_rejected) || (edit?.kind === 'keep' && edit.author_id === proposal.writer_id)
  const attemptsFull = issue.attempts >= 3
  return (
    <section className="proposal-subsection proposal-submission-section">
      <div className="proposal-section-head">
        <div className="proposal-subsection-title">处理方案</div>
        {edit ? <span className="proposal-count-pill">v{edit.version} · 已修订 {issue.attempts}/3</span> : null}
      </div>
      {edit ? (
        <div className="proposal-edit-card">
          <div className="proposal-edit-head">
            <ActorTag actorId={edit.author_id} members={members} size={18} />
            <span className="proposal-tiny-badge accent">{editKindLabel(edit.kind)}</span>
            <span className="proposal-field-hint">v{edit.version}</span>
          </div>
          {edit.kind === 'replace' || edit.kind === 'append' ? (
            <div className="proposal-edit-text">{edit.text}</div>
          ) : (
            <div className="proposal-edit-text muted">
              {edit.kind === 'keep'
                ? writerRejected
                  ? '主写拒绝该质疑：保留原句，自动升级为分歧。'
                  : '拒绝该质疑：保留原句，提交后进入分歧流程。'
                : edit.kind === 'delete'
                  ? '删除所选句子。'
                  : '暂不决策，记为需要补充材料。'}
            </div>
          )}
          <div className="proposal-annotation-meta"><span className="proposal-meta-label">依据</span>{edit.basis}</div>
          {edit.anchors.length ? (
            <div className="proposal-anchor-quotes">
              {edit.anchors.map((anchor) => (
                <div key={anchor.id} className="proposal-anchor-quote compact">
                  <span className="proposal-anchor-version">v{anchor.version}</span>
                  <span>{truncateText(anchor.text, 110)}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="proposal-empty-inline">尚未拟定处理方案。主写会自动整合质疑并给出处理方案；你也可以手动修订。</div>
      )}

      {canEdit && !attemptsFull ? (
        edit ? (
          <details className="proposal-disclosure proposal-propose-editor">
            <summary>
              <span className="proposal-disclosure-title">修订处理方案</span>
              <span className="proposal-disclosure-meta">新版本会重置当前表态</span>
            </summary>
            <ProposeForm key={`${issue.id}:${edit.version}`} proposal={proposal} issue={issue} busy={busy} runAction={runAction} />
          </details>
        ) : (
          <details className="proposal-disclosure proposal-propose-editor">
            <summary>
              <span className="proposal-disclosure-title">手动拟定处理方案</span>
              <span className="proposal-disclosure-meta">自动流程由主写生成</span>
            </summary>
            <ProposeForm key={`${issue.id}:0`} proposal={proposal} issue={issue} busy={busy} runAction={runAction} />
          </details>
        )
      ) : attemptsFull ? (
        <div className="proposal-field-hint">本轮处理方案已达到 3 次修订上限，自动流程会继续推进复核和投票。</div>
      ) : null}
    </section>
  )
}

function ProposeForm({ proposal, issue, busy, runAction }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  busy: string | null
  runAction: RunProposalAction
}) {
  const active = activeSentences(proposal)
  const activeSet = new Set(active.map((sentence) => sentence.id))
  const sentenceOptions = issue.sentence_ids.filter((id) => activeSet.has(id))
  const [kind, setKind] = useState<EditKind>(issue.proposal?.kind ?? 'replace')
  const [text, setText] = useState(issue.proposal?.text ?? '')
  const [basis, setBasis] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>(() => sortByDocumentOrder(proposal, sentenceOptions))
  const [error, setError] = useState('')
  const requiresText = kind === 'replace' || kind === 'append'
  const usesSentencePicker = kind !== 'keep' && kind !== 'defer' && sentenceOptions.length > 1
  const contiguous = kind !== 'replace' && kind !== 'delete' || isContiguousSelection(proposal, selectedIds)

  function toggleSentence(id: string) {
    setSelectedIds((previous) => (previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]))
    setError('')
  }

  async function submit() {
    if (issue.attempts >= 3) {
      setError('本轮处理文本已达到修订次数上限')
      return
    }
    if (!sentenceOptions.length) {
      setError('议题锚定的句子已不在正文中，请重开并重新选择句子')
      return
    }
    const ids = kind === 'keep' || kind === 'defer'
      ? sortByDocumentOrder(proposal, sentenceOptions)
      : sortByDocumentOrder(proposal, selectedIds)
    if (!ids.length) {
      setError('请至少选择一个写回句子')
      return
    }
    if ((kind === 'replace' || kind === 'delete') && !isContiguousSelection(proposal, ids)) {
      setError('替换或删除必须选择正文中连续的句子')
      return
    }
    if (requiresText && !text.trim()) {
      setError(kind === 'replace' ? '请填写替换后的正文' : '请填写要追加的正文')
      return
    }
    if (requiresText && text.trim().length > 5000) {
      setError('拟写回正文最多 5000 字')
      return
    }
    if (!basis.trim()) {
      setError('请填写处理依据')
      return
    }
    if (basis.trim().length > 2500) {
      setError('处理依据最多 2500 字')
      return
    }
    setError('')
    const ok = await runAction('propose', {
      issue_id: issue.id,
      kind,
      basis: basis.trim(),
      sentence_ids: ids,
      ...(requiresText ? { text: text.trim() } : {}),
    }, kind === 'keep'
      ? '已提交拒绝质疑，该议题将升级为分歧'
      : issue.proposal ? '已提交新的处理方案版本，原表态已重置' : '处理方案已提交，自动流程将继续表态与投票')
    if (ok) setBasis('')
  }

  return (
    <div className="proposal-propose-form">
      <div className="proposal-form-grid">
        <label className="proposal-field">
          <span className="proposal-field-label"><span>处理方式</span></span>
          <select className="proposal-select" value={kind} onChange={(event) => { setKind(event.target.value as EditKind); setError('') }}>
            <option value="replace">替换原文</option>
            <option value="append">追加正文</option>
            <option value="delete">删除原文</option>
            <option value="keep">拒绝质疑（保留原文）</option>
            <option value="defer">暂不决策</option>
          </select>
        </label>
        <div className="proposal-propose-policy">
          <div className="proposal-field-hint">
            {kind === 'keep'
              ? '主写拒绝质疑后保留原句并升级为分歧，自动进入复核与固定选项投票。'
              : '自动流程会让全体成员依次表态；未表态和“暂无法判断”均不算同意。'}
          </div>
          {issue.attempts ? <div className="proposal-field-hint">已用修订次数 {issue.attempts}/3；再提交新版本会重置表态。</div> : null}
        </div>
      </div>

      {usesSentencePicker ? (
        <div className="proposal-anchor-picker">
          <div className="proposal-field-label"><span>写回位置</span><span className="proposal-field-count">{selectedIds.length} 句</span></div>
          {sentenceOptions.map((id) => {
            const sentence = findSentence(proposal, id)
            if (!sentence) return null
            return (
              <label key={id} className={`proposal-sentence-choice${selectedIds.includes(id) ? ' on' : ''}`}>
                <input type="checkbox" checked={selectedIds.includes(id)} onChange={() => toggleSentence(id)} />
                <span className="proposal-anchor-version">v{sentence.version}</span>
                <span>{truncateText(sentence.text, 110)}</span>
              </label>
            )
          })}
          {!contiguous ? <div className="proposal-field-error">替换或删除须选择连续句子</div> : null}
          {kind === 'append' ? <div className="proposal-field-hint">追加会接在所选最后一句之后。</div> : null}
        </div>
      ) : null}

      {requiresText ? (
        <label className="proposal-field">
          <span className="proposal-field-label">
            <span>{kind === 'replace' ? '替换后的正文' : '追加正文'} <span className="proposal-required">*</span></span>
            <span className="proposal-field-count">{text.length}/5000</span>
          </span>
          <textarea
            className="proposal-textarea"
            rows={3}
            maxLength={5000}
            value={text}
            placeholder={kind === 'replace' ? '填写写回后的完整正文，可包含多句' : '填写要追加到目标句之后的内容'}
            onChange={(event) => { setText(event.target.value); setError('') }}
          />
        </label>
      ) : null}

      <label className="proposal-field">
        <span className="proposal-field-label">
          <span>处理依据 <span className="proposal-required">*</span></span>
          <span className="proposal-field-count">{basis.length}/2500</span>
        </span>
        <textarea
          className="proposal-textarea"
          rows={2}
          maxLength={2500}
          value={basis}
          placeholder="说明为什么采用这种处理方式"
          onChange={(event) => { setBasis(event.target.value); setError('') }}
        />
      </label>
      {error ? <div className="proposal-field-error">{error}</div> : null}
      <div className="proposal-inline-actions">
        <span className="proposal-field-hint">当前议题已打开，拟稿后其他成员可表态。</span>
        <Button kind="primary" disabled={Boolean(busy) || !sentenceOptions.length || !contiguous} onClick={() => void submit()}>
          {busy === 'propose' ? '正在提交…' : issue.proposal ? '提交新版本' : '提交处理方案'}
        </Button>
      </div>
    </div>
  )
}

function StancePanel({ proposal, issue, members, busy, canStance, runAction }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  members: Bot[]
  busy: string | null
  canStance: boolean
  runAction: RunProposalAction
}) {
  const edit = issue.proposal
  if (!edit) return null
  const summary = stanceSummary(proposal, issue)
  const ownerStance = summary.voters.includes('owner') && issue.stances.owner?.version === edit.version ? issue.stances.owner.stance : null
  const ownerEligible = summary.voters.includes('owner') && canStance

  async function stance(next: Stance) {
    if (!edit || busy) return
    await runAction('stance', { issue_id: issue.id, version: edit.version, stance: next }, `已表态：${stanceLabel(next)}`)
  }

  return (
    <section className="proposal-subsection">
      <div className="proposal-section-head">
        <div className="proposal-subsection-title">正式表态 · v{edit.version}</div>
        <span className="proposal-count-pill">同意 {summary.counts.agree}/{summary.voters.length}</span>
      </div>
      <div className="proposal-voter-list">
        {summary.voters.map((actor) => {
          const row = issue.stances[actor]
          const current = row && row.version === edit.version ? row.stance : null
          return (
            <div key={actor} className="proposal-voter-row">
              <ActorTag actorId={actor} members={members} size={18} />
              <span className={`proposal-stance-chip ${current ?? 'none'}`}>{current ? stanceLabel(current) : '未表态'}</span>
            </div>
          )
        })}
      </div>
      <div className="proposal-field-hint">
        {edit.kind === 'defer'
          ? `全体 ${summary.voters.length} 人同意后会记为需要补充材料；未表态不计为同意。`
          : edit.kind === 'keep'
            ? '拒绝质疑的处理方案生效后会保留原句并升级为分歧；未表态不计为同意。'
            : `全体 ${summary.voters.length} 人明确同意后会自动写回正文；未表态与暂无法判断均不算同意。`}
      </div>
      {ownerEligible ? (
        <div className="proposal-stance-buttons" role="group" aria-label="你的表态">
          <Button kind={ownerStance === 'agree' ? 'primary' : 'secondary'} disabled={Boolean(busy) || ownerStance === 'agree'} onClick={() => void stance('agree')}>同意</Button>
          <Button kind={ownerStance === 'disagree' ? 'primary' : 'secondary'} disabled={Boolean(busy) || ownerStance === 'disagree'} onClick={() => void stance('disagree')}>不同意</Button>
          <Button kind={ownerStance === 'unsure' ? 'primary' : 'secondary'} disabled={Boolean(busy) || ownerStance === 'unsure'} onClick={() => void stance('unsure')}>暂无法判断</Button>
        </div>
      ) : canStance && !summary.voters.includes('owner') ? (
        <div className="proposal-info-note">你未参加本次表态（不在当前正式名单中），不计入同意门槛。</div>
      ) : null}
    </section>
  )
}

function VoteSection({ proposal, issue, members, now, busy, runAction, askBots, onSelectIssue }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  members: Bot[]
  now: number
  busy: string | null
  runAction: RunProposalAction
  askBots: (voteId?: string) => Promise<boolean>
  onSelectIssue: (id: string | null) => void
}) {
  const [openForm, setOpenForm] = useState(false)
  const votes = useMemo(() => [...proposal.votes].filter((vote) => vote.issue_id === issue.id).reverse(), [proposal.votes, issue.id])
  const canOpen = canOpenVote(proposal, issue)
  const openVote = votes.find((vote) => vote.status === 'open')

  if (!votes.length && !canOpen) return null

  return (
    <section className="proposal-subsection proposal-votes-section">
      <div className="proposal-section-head">
        <div className="proposal-subsection-title">固定选项投票</div>
        <span className="proposal-count-pill">{votes.length} 场</span>
      </div>
      {votes.map((vote) => (
        <VoteCard
          key={vote.id}
          proposal={proposal}
          vote={vote}
          members={members}
          now={now}
          busy={busy}
          runAction={runAction}
          askBots={askBots}
          onSelectIssue={onSelectIssue}
        />
      ))}
      {canOpen ? (
        proposal.auto_advance !== false ? (
          <div className="proposal-info-note attention">
            分歧已升级，系统会自动发起固定选项投票；选项生成后你再完成自己的表决。
          </div>
        ) : openForm ? (
          <OpenVoteForm proposal={proposal} issue={issue} busy={busy} runAction={runAction} onDone={() => setOpenForm(false)} />
        ) : (
          <div className="proposal-inline-actions">
            <span className="proposal-field-hint">该议题在阻断与复核后仍未解决，可发起固定选项投票。</span>
            <Button kind="secondary" disabled={Boolean(busy) || Boolean(openVote)} onClick={() => setOpenForm(true)}>发起固定选项投票</Button>
          </div>
        )
      ) : null}
    </section>
  )
}

function VoteCard({ proposal, vote, members, now, busy, runAction, askBots, onSelectIssue }: {
  proposal: ProposalSnapshot
  vote: ProposalVote
  members: Bot[]
  now: number
  busy: string | null
  runAction: RunProposalAction
  askBots: (voteId?: string) => Promise<boolean>
  onSelectIssue: (id: string | null) => void
}) {
  const open = vote.status === 'open'
  const threshold = vote.threshold || voteThreshold(vote.voters.length)
  const count = Object.keys(vote.ballots).length
  const ownerEligible = vote.voters.includes('owner')
  const ownerHasBallot = Object.prototype.hasOwnProperty.call(vote.ballots, 'owner')
  const ownerChoice = vote.ballots.owner ?? null
  const deadlineText = open ? formatCountdown(vote.deadline, now) : ''
  const activity = activityEntries(proposal).filter((job) => activityBelongsToVote(job.slot, vote.id))
  const running = activity.filter((job) => job.state === 'running').length
  const winner = vote.options.find((option) => option.id === vote.winner_id) ?? null
  const dependencies = vote.depends_on.flatMap((id) => {
    const row = findIssue(proposal, id)
    return row ? [row] : []
  })

  async function cast(optionId: string | null) {
    await runAction('vote', { vote_id: vote.id, option_id: optionId }, optionId === null ? '已提交弃权' : '已提交选票')
  }

  return (
    <div className={`proposal-vote-card status-${vote.status}`}>
      <div className="proposal-section-head">
        <div>
          <div className="proposal-vote-title">投票 {vote.id.slice(0, 8)}</div>
          <div className="proposal-field-hint">
            冻结名单 {vote.voters.length} 人 · 过半需 {threshold} 票 · 已投 {count}/{vote.voters.length}
            {open && deadlineText ? ` · 剩余 ${deadlineText}` : ''}
          </div>
        </div>
        <span className={`proposal-status-pill ${open ? 'accent' : winner ? 'success' : 'danger'}`}>
          {open ? '进行中' : winner ? '已通过' : '仍未决'}
        </span>
      </div>

      {dependencies.length ? (
        <div className="proposal-dependency-row">
          <span className="proposal-meta-label">依赖</span>
          {dependencies.map((dependency) => (
            <button key={dependency.id} type="button" className="proposal-link-button" onClick={() => onSelectIssue(dependency.id)}>
              {truncateText(dependency.title, 22)}
            </button>
          ))}
        </div>
      ) : null}

      <div className="proposal-vote-options">
        {vote.options.map((option) => {
          const chosen = ownerHasBallot && ownerChoice === option.id
          const isWinner = vote.winner_id === option.id
          const tally = !open ? vote.counts[option.id] ?? 0 : null
          return (
            <div key={option.id} className={`proposal-vote-option${chosen ? ' chosen' : ''}${isWinner ? ' winner' : ''}`}>
              <div className="proposal-vote-option-main">
                <div className="proposal-vote-option-head">
                  <span className="proposal-vote-label">{option.label}</span>
                  {option.kind ? <span className="proposal-tiny-badge">{editKindLabel(option.kind)}</span> : null}
                  {isWinner ? <span className="proposal-tiny-badge success">胜出</span> : null}
                  {chosen ? <span className="proposal-tiny-badge accent">你的选择</span> : null}
                </div>
                {option.text ? <div className="proposal-vote-option-text">{option.text}</div> : (
                  <div className="proposal-vote-option-text muted">
                    {option.kind === 'keep' ? '拒绝该质疑，保留原文并作为分歧表决。' : option.kind === 'delete' ? '删除所选原文。' : ''}
                  </div>
                )}
                {option.basis ? <div className="proposal-vote-option-basis">依据：{option.basis}</div> : null}
              </div>
              <div className="proposal-vote-option-side">
                {tally !== null ? <span className="proposal-vote-tally">{tally} 票</span> : null}
                {open && ownerEligible && !ownerHasBallot ? (
                  <Button kind="secondary" disabled={Boolean(busy)} onClick={() => void cast(option.id)}>投此选项</Button>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>

      {open ? (
        <>
          {!ownerEligible ? (
            <div className="proposal-info-note">你未参加本次投票（不在冻结表决名单中），不计入分母。</div>
          ) : ownerHasBallot ? (
            <div className="proposal-info-note">你已{ownerChoice === null ? '弃权' : `投给「${vote.options.find((option) => option.id === ownerChoice)?.label ?? '已选选项'}」`}，选票提交后不可更改。</div>
          ) : (
            <div className="proposal-inline-actions">
              <span className="proposal-field-hint">一人一票，可弃权；提交后不可改票。</span>
              <Button kind="secondary" disabled={Boolean(busy)} onClick={() => void cast(null)}>弃权</Button>
            </div>
          )}
          {proposal.auto_advance !== false ? (
            <div className="proposal-auto-panel compact">
              <span className={`proposal-auto-pill${running > 0 ? ' running' : activity.some((job) => job.state === 'failed' || job.state === 'interrupted') ? ' failed' : ''}`}>
                {running > 0 ? <Spinner size={11} /> : activity.some((job) => job.state === 'failed' || job.state === 'interrupted') ? <Icon name="exclamationmark.triangle" size={12} /> : <Icon name="sparkles" size={12} />}
                <span>
                  {running > 0
                    ? `Bot 自动投票中（${running}）…`
                    : activity.some((job) => job.state === 'failed' || job.state === 'interrupted')
                      ? '自动投票有中断'
                      : '自动投票排队中'}
                </span>
              </span>
              {activity.some((job) => job.state === 'failed' || job.state === 'interrupted') ? (
                <Button kind="secondary" disabled={Boolean(busy)} onClick={() => void askBots(vote.id)}>重试自动投票</Button>
              ) : null}
            </div>
          ) : (
            <div className="proposal-inline-actions">
              <Button kind="secondary" disabled={Boolean(busy) || running > 0} onClick={() => void askBots(vote.id)}>
                {running ? `Bot 投票中（${running}）…` : '请 Bot 投票'}
              </Button>
              {running ? <span className="proposal-field-hint">每次只让当前冻结名单中尚未投票的 Bot 投一次。</span> : null}
            </div>
          )}
        </>
      ) : (
        <div className={`proposal-info-note ${winner ? 'success' : 'attention'}`}>
          {winner
            ? `投票通过：「${winner.label}」达到 ${threshold} 票要求。`
            : `无人达到 ${threshold} 票要求，本议题仍未决；可在收口阶段重开后再协商。`}
        </div>
      )}

      {activity.length ? (
        <div className="proposal-vote-activity">
          {activity.map((job) => (
            <div key={job.slot} className={`proposal-activity-row ${job.state}`}>
              {job.state === 'running' ? <Spinner size={11} /> : <span className={`proposal-status-dot tone-${job.state === 'complete' ? 'success' : 'danger'}`} />}
              <span>{actorName(job.actor_id, members)} · {activityStateLabel(job.state)}{job.reason ? ` · ${job.reason}` : ''}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

type VoteKind = Exclude<EditKind, 'defer'>
interface VoteDraftOption {
  key: string
  label: string
  kind: VoteKind
  text: string
  basis: string
}

function OpenVoteForm({ proposal, issue, busy, runAction, onDone }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  busy: string | null
  runAction: RunProposalAction
  onDone: () => void
}) {
  const counter = useRef(0)
  const nextKey = () => `vote-option-${++counter.current}`
  const [options, setOptions] = useState<VoteDraftOption[]>(() => [
    { key: nextKey(), label: '', kind: 'replace', text: '', basis: '' },
    { key: nextKey(), label: '', kind: 'keep', text: '', basis: '' },
  ])
  const [dependsOn, setDependsOn] = useState<string[]>([])
  const [error, setError] = useState('')
  const activeSet = new Set(activeSentences(proposal).map((sentence) => sentence.id))
  const targetIds = sortByDocumentOrder(proposal, issue.sentence_ids.filter((id) => activeSet.has(id)))
  const missingAnchor = targetIds.length !== issue.sentence_ids.length || targetIds.length === 0
  const eligibleDependencies = proposal.issues.filter((item) => item.id !== issue.id && ['resolved', 'decided'].includes(item.status))
  const voters = issueVoters(proposal, issue)
  const threshold = voteThreshold(voters.length)

  function patch(key: string, next: Partial<VoteDraftOption>) {
    setOptions((previous) => previous.map((option) => (option.key === key ? { ...option, ...next } : option)))
    setError('')
  }

  function addOption() {
    if (options.length >= 8) return
    setOptions((previous) => [...previous, { key: nextKey(), label: '', kind: 'replace', text: '', basis: '' }])
  }

  function removeOption(key: string) {
    if (options.length <= 2) return
    setOptions((previous) => previous.filter((option) => option.key !== key))
  }

  function toggleDependency(id: string) {
    setDependsOn((previous) => (previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]))
  }

  async function submit() {
    if (options.length < 2 || options.length > 8) {
      setError('固定选项投票需要 2 至 8 个选项')
      return
    }
    if (missingAnchor) {
      setError('议题锚定的句子已删除或无法定位，请先重开并重新定位句子')
      return
    }
    const choices = []
    const signatures = new Set<string>()
    for (const [index, option] of options.entries()) {
      const label = option.label.trim()
      const basis = option.basis.trim()
      const text = option.text.trim()
      const requiresText = option.kind === 'replace' || option.kind === 'append'
      if (!label) {
        setError(`第 ${index + 1} 个选项缺少名称`)
        return
      }
      if (label.length > 100) {
        setError(`第 ${index + 1} 个选项名称最多 100 字`)
        return
      }
      if (!basis) {
        setError(`第 ${index + 1} 个选项缺少依据`)
        return
      }
      if (basis.length > 2500) {
        setError(`第 ${index + 1} 个选项依据最多 2500 字`)
        return
      }
      if (requiresText && !text) {
        setError(`第 ${index + 1} 个选项需要填写写回正文`)
        return
      }
      if (requiresText && text.length > 5000) {
        setError(`第 ${index + 1} 个选项正文最多 5000 字`)
        return
      }
      if ((option.kind === 'replace' || option.kind === 'delete') && !isContiguousSelection(proposal, targetIds)) {
        setError('该议题锚定的句子在正文中不连续，无法使用替换或删除选项')
        return
      }
      const signature = `${option.kind}\u0000${requiresText ? text : ''}`
      if (signatures.has(signature)) {
        setError('投票选项的写回内容不能重复')
        return
      }
      signatures.add(signature)
      choices.push({ label, kind: option.kind, basis, ...(requiresText ? { text } : {}) })
    }
    setError('')
    const ok = await runAction('open_vote', {
      issue_id: issue.id,
      options: choices,
      ...(dependsOn.length ? { depends_on: dependsOn } : {}),
    }, '已发起固定选项投票')
    if (ok) onDone()
  }

  return (
    <div className="proposal-vote-form">
      <div className="proposal-section-head">
        <div>
          <div className="proposal-subsection-title small">新建投票</div>
          <div className="proposal-field-hint">
            {voters.length} 人冻结投票（含你与否按当前名单），过半需 {threshold} 票；一人一票，可弃权。
          </div>
        </div>
        <Button kind="secondary" disabled={Boolean(busy)} onClick={onDone}>取消</Button>
      </div>

      {missingAnchor ? <div className="proposal-field-error">该议题引用的句子已删除或无法定位，请先重开并重新选择句子。</div> : null}
      {options.map((option, index) => (
        <div key={option.key} className="proposal-vote-draft-option">
          <div className="proposal-vote-draft-head">
            <span className="proposal-vote-draft-index">选项 {index + 1}</span>
            {options.length > 2 ? (
              <button type="button" className="proposal-link-button" onClick={() => removeOption(option.key)} disabled={Boolean(busy)}>移除</button>
            ) : null}
          </div>
          <div className="proposal-form-grid">
            <label className="proposal-field">
              <span className="proposal-field-label"><span>选项名称 <span className="proposal-required">*</span></span></span>
              <input
                className="proposal-input"
                maxLength={100}
                value={option.label}
                placeholder="例如：采纳七天方案"
                onChange={(event) => patch(option.key, { label: event.target.value })}
              />
            </label>
            <label className="proposal-field">
              <span className="proposal-field-label"><span>投票后写回方式</span></span>
              <select className="proposal-select" value={option.kind} onChange={(event) => patch(option.key, { kind: event.target.value as VoteKind })}>
                <option value="replace">替换原文</option>
                <option value="append">追加正文</option>
                <option value="delete">删除原文</option>
                <option value="keep">拒绝质疑（保留原文）</option>
              </select>
            </label>
          </div>
          {option.kind === 'replace' || option.kind === 'append' ? (
            <label className="proposal-field">
              <span className="proposal-field-label"><span>写回正文 <span className="proposal-required">*</span></span></span>
              <textarea
                className="proposal-textarea"
                rows={2}
                maxLength={5000}
                value={option.text}
                placeholder="该选项通过后写回正文的完整文字"
                onChange={(event) => patch(option.key, { text: event.target.value })}
              />
            </label>
          ) : null}
          <label className="proposal-field">
            <span className="proposal-field-label"><span>选项依据 <span className="proposal-required">*</span></span></span>
            <input
              className="proposal-input"
              maxLength={2500}
              value={option.basis}
              placeholder="为什么支持这一选项"
              onChange={(event) => patch(option.key, { basis: event.target.value })}
            />
          </label>
        </div>
      ))}
      <div className="proposal-inline-actions">
        <Button kind="secondary" disabled={options.length >= 8 || Boolean(busy)} onClick={addOption}>添加选项（{options.length}/8）</Button>
      </div>

      {eligibleDependencies.length ? (
        <div className="proposal-dependency-picker">
          <div className="proposal-field-label"><span>依赖已解决议题（可选）</span></div>
          {eligibleDependencies.map((dependency) => (
            <label key={dependency.id} className={`proposal-check-row${dependsOn.includes(dependency.id) ? ' on' : ''}`}>
              <input type="checkbox" checked={dependsOn.includes(dependency.id)} onChange={() => toggleDependency(dependency.id)} />
              <span className="proposal-check-name">{dependency.title}</span>
              <span className="proposal-field-hint">{issueStatusLabel(dependency.status, dependency.close_reason)}</span>
            </label>
          ))}
        </div>
      ) : null}

      {error ? <div className="proposal-field-error">{error}</div> : null}
      <div className="proposal-inline-actions">
        <span className="proposal-field-hint">选项一经开票不可修改；无人过半时议题保持未决。</span>
        <Button kind="primary" disabled={Boolean(busy) || missingAnchor || options.length < 2} onClick={() => void submit()}>
          {busy === 'open_vote' ? '正在发起…' : '发起固定选项投票'}
        </Button>
      </div>
    </div>
  )
}

function ReopenForm({ proposal, issue, busy, runAction }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  busy: string | null
  runAction: RunProposalAction
}) {
  const [expanded, setExpanded] = useState(false)
  const active = activeSentences(proposal)
  const activeSet = new Set(active.map((sentence) => sentence.id))
  const [reason, setReason] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>(() => sortByDocumentOrder(proposal, issue.sentence_ids.filter((id) => activeSet.has(id))))
  const [error, setError] = useState('')

  function toggle(id: string) {
    if (selectedIds.includes(id)) {
      setSelectedIds(selectedIds.filter((item) => item !== id))
    } else if (selectedIds.length >= 20) {
      setError('重开议题最多选择 20 个句子')
      return
    } else {
      setSelectedIds([...selectedIds, id])
    }
    setError('')
  }

  async function submit() {
    if (!reason.trim()) {
      setError('请填写重开理由')
      return
    }
    if (reason.trim().length > 2000) {
      setError('重开理由最多 2000 字')
      return
    }
    if (!selectedIds.length) {
      setError('请至少选择一个重新定位的句子')
      return
    }
    setError('')
    const ok = await runAction('reopen', {
      issue_id: issue.id,
      reason: reason.trim(),
      sentence_ids: sortByDocumentOrder(proposal, selectedIds),
    }, '已重开为新的复核议题，原议题与全部记录仍保留')
    if (ok) {
      setExpanded(false)
      setReason('')
    }
  }

  if (!expanded) {
    return (
      <div className="proposal-inline-actions proposal-reopen-trigger">
        <span className="proposal-field-hint">需要基于新情况继续协商？重开后会新建复核议题，不会覆盖原记录。</span>
        <Button kind="secondary" disabled={Boolean(busy)} onClick={() => setExpanded(true)}>因新情况重开议题</Button>
      </div>
    )
  }

  return (
    <div className="proposal-reopen-form">
      <div className="proposal-section-head">
        <div>
          <div className="proposal-subsection-title small">因新情况重开议题</div>
          <div className="proposal-field-hint">重开会新建复核窗口，原议题保持原状态，所有历史表态、投票和注释仍可回看。</div>
        </div>
        <Button kind="secondary" disabled={Boolean(busy)} onClick={() => setExpanded(false)}>取消</Button>
      </div>
      <label className="proposal-field">
        <span className="proposal-field-label">
          <span>重开理由 <span className="proposal-required">*</span></span>
          <span className="proposal-field-count">{reason.length}/2000</span>
        </span>
        <textarea
          className="proposal-textarea"
          rows={2}
          maxLength={2000}
          value={reason}
          placeholder="说明出现了什么新事实、风险或执行约束"
          onChange={(event) => { setReason(event.target.value); setError('') }}
        />
      </label>
      <div className="proposal-anchor-picker">
        <div className="proposal-field-label"><span>重新定位的句子</span><span className="proposal-field-count">{selectedIds.length} 句</span></div>
        {active.map((sentence) => (
          <label key={sentence.id} className={`proposal-sentence-choice${selectedIds.includes(sentence.id) ? ' on' : ''}`}>
            <input type="checkbox" checked={selectedIds.includes(sentence.id)} onChange={() => toggle(sentence.id)} />
            <span className="proposal-anchor-version">v{sentence.version}</span>
            <span>{truncateText(sentence.text, 100)}</span>
          </label>
        ))}
        {!active.length ? <div className="proposal-empty-inline">正文中没有有效句子，无法重开。</div> : null}
      </div>
      {error ? <div className="proposal-field-error">{error}</div> : null}
      <div className="proposal-inline-actions">
        <span className="proposal-field-hint">重开后阶段会回到「集中复核」，并自动打开新议题。</span>
        <Button kind="primary" disabled={Boolean(busy) || !active.length} onClick={() => void submit()}>
          {busy === 'reopen' ? '正在重开…' : '确认重开'}
        </Button>
      </div>
    </div>
  )
}

function IssueHistory({ proposal, issue, members }: { proposal: ProposalSnapshot; issue: ProposalIssue; members: Bot[] }) {
  const events = proposal.history.filter((event) => {
    const row = asRecord(event)
    return row.issue_id === issue.id
      || row.original_issue_id === issue.id
      || row.source_issue_id === issue.id
      || (event.action === 'reopen' && row.issue_id === issue.id)
  }).reverse()
  if (!events.length) return null
  return (
    <details className="proposal-disclosure proposal-issue-history">
      <summary>
        <span className="proposal-disclosure-title">本议题处理记录</span>
        <span className="proposal-disclosure-meta">{events.length} 条</span>
      </summary>
      <div className="proposal-history-list compact">
        {events.map((event, index) => (
          <div key={`${String(event.at)}-${event.action}-${index}`} className="proposal-history-row">
            <div className="proposal-history-meta">
              <ActorTag actorId={event.actor_id} members={members} size={16} />
              <span>{formatDateTime(event.at)}</span>
            </div>
            <div className="proposal-history-summary">{historySummary(event, proposal)}</div>
          </div>
        ))}
      </div>
    </details>
  )
}
