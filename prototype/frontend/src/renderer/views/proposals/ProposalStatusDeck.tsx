import { useState } from 'react'
import {
  PROPOSAL_PHASES,
  activeIssue,
  activeSentences,
  blockedIssues,
  canPublishProposal,
  formatCountdown,
  formatStageLimit,
  openVotes,
  pendingIssues,
  phaseIndex,
  phaseLabel,
  proposalVoters,
  stanceSummary,
  voteThreshold,
  type ProposalSnapshot,
} from '@shared/proposal'
import { Button, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { Dialog } from '../../components/Overlay'
import type { RunProposalAction } from './proposal-api'

type PrimaryAction = {
  action: 'finish_draft' | 'advance' | 'publish'
  label: string
  notice: string
  disabled: boolean
  reason: string
  confirm?: 'finish-while-running' | 'publish'
}

function primaryFor(proposal: ProposalSnapshot, busy: boolean): PrimaryAction | null {
  const hasBody = activeSentences(proposal).length > 0
  const draftRunning = proposal.activity.draft?.state === 'running'
  const active = activeIssue(proposal)
  const open = openVotes(proposal)
  const blocked = blockedIssues(proposal)
  if (proposal.phase === 'draft') {
    return {
      action: 'finish_draft',
      label: draftRunning ? '结束起草并进入阅读' : '完成草稿，进入阅读',
      notice: '已进入全文阅读阶段',
      disabled: !hasBody || busy,
      reason: !hasBody ? '至少完成一段正文后才能结束起草' : draftRunning ? '自动起草仍在进行；继续会中止本轮自动起草，已生成段落会保留' : '',
      ...(draftRunning ? { confirm: 'finish-while-running' as const } : {}),
    }
  }
  if (proposal.phase === 'reading') {
    return { action: 'advance', label: '结束阅读，进入讨论', notice: '已进入讨论阶段', disabled: busy, reason: '' }
  }
  if (proposal.phase === 'discussion') {
    return {
      action: 'advance',
      label: '进入复核收集',
      notice: '已进入复核收集阶段',
      disabled: Boolean(active) || busy,
      reason: active ? '先完成当前讨论窗口中的议题' : '',
    }
  }
  if (proposal.phase === 'review_collect') {
    return { action: 'advance', label: '冻结复核清单', notice: '已冻结复核清单，进入集中复核', disabled: busy, reason: '' }
  }
  if (proposal.phase === 'review') {
    return {
      action: 'advance',
      label: '冻结正文与清单',
      notice: '正文与复核清单已冻结，可处理投票并发布',
      disabled: Boolean(active) || busy,
      reason: active ? '先完成当前复核窗口中的议题' : '',
    }
  }
  if (proposal.phase === 'frozen') {
    const reason = open.length
      ? `还有 ${open.length} 场投票进行中`
      : blocked.length
        ? `还有 ${blocked.length} 项阻断发布的议题`
        : ''
    return {
      action: 'publish',
      label: '发布方案',
      notice: '方案已发布',
      disabled: !canPublishProposal(proposal) || busy,
      reason,
      confirm: 'publish',
    }
  }
  return null
}

export function ProposalStatusDeck({ proposal, now, busy, runAction, onOpenIssues, overviewOpen, onToggleOverview }: {
  proposal: ProposalSnapshot
  now: number
  busy: string | null
  runAction: RunProposalAction
  onOpenIssues: (issueId?: string) => void
  overviewOpen: boolean
  onToggleOverview: () => void
}) {
  const [publishDialog, setPublishDialog] = useState(false)
  const [finishDialog, setFinishDialog] = useState(false)
  const active = activeIssue(proposal)
  const summary = active?.proposal ? stanceSummary(proposal, active) : null
  const pending = pendingIssues(proposal)
  const blocked = blockedIssues(proposal)
  const open = openVotes(proposal)
  const voters = proposalVoters(proposal)
  const threshold = voteThreshold(voters.length)
  const effectiveThreshold = summary ? voteThreshold(summary.voters.length) : threshold
  const deadlineText = proposal.paused ? '' : formatCountdown(proposal.deadline, now)
  const currentIndex = phaseIndex(proposal.phase)
  const primary = primaryFor(proposal, Boolean(busy))
  const pendingCount = pending.length
  const stageDetail = proposal.paused
    ? '已暂停 · 倒计时冻结'
    : proposal.phase === 'published'
    ? '流程已完成'
    : proposal.phase === 'frozen'
      ? blocked.length || open.length ? '待处理阻断与投票' : '可以发布'
      : proposal.phase === 'reading'
        ? deadlineText ? `阅读中 · 剩余 ${deadlineText}` : '阅读已到期'
        : deadlineText
          ? `当前窗口 ${deadlineText}`
          : `时限 ${formatStageLimit(proposal.phase_seconds)}`
  const draftRunning = proposal.activity.draft?.state === 'running'
  const automaticPrimary = Boolean(
    !proposal.paused
    && proposal.auto_advance
    && primary
    && (primary.action === 'advance' || (primary.action === 'finish_draft' && draftRunning)),
  )
  const automaticLabel = !automaticPrimary || !primary
    ? ''
    : proposal.phase === 'draft'
      ? '自动起草完成后进入阅读'
      : proposal.phase === 'reading'
        ? '阅读完成后自动进入讨论'
        : proposal.phase === 'discussion'
          ? active ? '当前议题结束后自动进入复核收集' : '正在自动进入复核收集'
          : proposal.phase === 'review_collect'
            ? '正在自动冻结复核清单'
            : proposal.phase === 'review'
              ? active ? '当前复核结束后自动冻结正文' : '正在自动冻结正文与清单'
              : primary.label

  function executePrimary(action: PrimaryAction) {
    if (action.disabled) return
    if (action.confirm === 'publish') {
      setPublishDialog(true)
      return
    }
    if (action.confirm === 'finish-while-running') {
      setFinishDialog(true)
      return
    }
    void runAction(action.action, {}, action.notice)
  }

  return (
    <div className="proposal-status-deck">
      <div className="proposal-deck-strip">
        <div className="proposal-deck-stage">
          <span className="proposal-deck-step">{currentIndex + 1}/{PROPOSAL_PHASES.length}</span>
          <strong>{phaseLabel(proposal.phase)}</strong>
          <span className="proposal-deck-time">{stageDetail}</span>
        </div>
        <div className="proposal-deck-facts">
          <span>过半 {effectiveThreshold} 票</span>
          <span className={blocked.length ? 'danger' : pendingCount ? 'attention' : ''}>待决 {pendingCount}</span>
          {blocked.length ? <span className="danger">{blocked.length} 阻断</span> : null}
          {open.length ? <span>{open.length} 投票中</span> : null}
        </div>
      </div>

      <div className="proposal-deck-actions">
        <div className="proposal-deck-main-actions">
          {proposal.paused ? (
            <span className="proposal-paused-label">
              <Icon name="pause.circle" size={12} />
              <span>已暂停</span>
            </span>
          ) : automaticPrimary ? (
            <span className="proposal-auto-primary">
              <Spinner size={11} />
              <span>{automaticLabel}</span>
            </span>
          ) : primary ? (
            <Button kind="primary" disabled={primary.disabled} onClick={() => executePrimary(primary)}>{primary.label}</Button>
          ) : proposal.phase === 'published' && proposal.issues.length ? (
            <Button kind="secondary" onClick={() => onOpenIssues()}>查看可重开议题</Button>
          ) : <span className="proposal-headline-note">方案已发布</span>}
          {proposal.phase !== 'published' ? (
            <Button
              kind="secondary"
              className="proposal-pause-button"
              disabled={Boolean(busy)}
              onClick={() => void runAction(proposal.paused ? 'resume' : 'pause', {}, proposal.paused ? '方案已继续' : '方案已暂停')}
            >
              <Icon name={proposal.paused ? 'play.circle' : 'pause.circle'} size={12} />
              <span>
                {proposal.paused
                  ? (['discussion', 'review'].includes(proposal.phase) ? '继续讨论' : '继续方案')
                  : (['discussion', 'review'].includes(proposal.phase) ? '暂停讨论' : '暂停方案')}
              </span>
            </Button>
          ) : null}
        </div>
        <button
          type="button"
          className={`proposal-overview-toggle${overviewOpen ? ' on' : ''}`}
          aria-expanded={overviewOpen}
          onClick={onToggleOverview}
        >
          {overviewOpen ? '收起流程详情' : '展开流程详情'}
          <Icon name={overviewOpen ? 'chevron.up' : 'chevron.down'} size={10} weight="semibold" />
        </button>
      </div>
      {!proposal.paused && primary?.reason ? <div className="proposal-action-hint">{primary.reason}</div> : null}

      <Dialog
        open={publishDialog}
        title="发布这份方案？"
        message={`发布《${proposal.title}》后，当前正文会作为发布版本保存。${pending.length ? '以下非阻断待决事项会保留，可在发布后重开处理。' : '当前没有保留的待决事项。'}`}
        cancel="取消"
        onClose={() => setPublishDialog(false)}
        actions={[{ title: busy ? '正在发布…' : '确认发布', disabled: Boolean(busy), action: () => void runAction('publish', {}, '方案已发布') }]}
      >
        {pending.length ? (
          <div className="proposal-dialog-list">
            {pending.map((issue) => (
              <div key={issue.id} className="proposal-dialog-item">
                <span className={`proposal-status-dot tone-${issue.blocking ? 'danger' : 'neutral'}`} />
                <span>{issue.title}</span>
                {issue.blocking ? <span className="proposal-tiny-badge danger">阻断</span> : null}
              </div>
            ))}
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={finishDialog}
        title="结束自动起草并进入阅读？"
        message="主写 Bot 仍在起草，进入阅读会中止本轮自动起草。已经生成的段落都会保留。"
        cancel="继续起草"
        onClose={() => setFinishDialog(false)}
        actions={[{ title: '结束并进入阅读', action: () => void runAction('finish_draft', {}, '已进入全文阅读阶段') }]}
      />
    </div>
  )
}
