import { useEffect, useState } from 'react'
import type { Bot } from '@shared/models'
import {
  PROPOSAL_PHASES,
  PHASE_META,
  activeIssue,
  activityEntries,
  activityLabelForSlot,
  activityStateLabel,
  activityWaitingRetry,
  blockedIssues,
  canChangeWriter,
  canEditMembers,
  formatCountdown,
  formatStageLimit,
  issueStatusLabel,
  issueTurnDeadline,
  issueTurnStageLabel,
  openVotes,
  pendingIssues,
  phaseDescription,
  phaseIndex,
  phaseLabel,
  proposalVoters,
  stanceSummary,
  truncateText,
  voteThreshold,
  type ProposalSnapshot,
} from '@shared/proposal'
import { Button, Spinner, Switch } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import type { RunProposalAction } from './proposal-api'
import { ActorTag, actorName, rawBotId } from './ProposalActor'

interface OverviewProps {
  proposal: ProposalSnapshot
  members: Bot[]
  now: number
  busy: string | null
  runAction: RunProposalAction
  askBots: () => Promise<boolean>
  onOpenIssues: (issueId?: string) => void
}

export function ProposalOverview({ proposal, members, now, busy, runAction, askBots, onOpenIssues }: OverviewProps) {
  const active = activeIssue(proposal)
  const summary = active?.proposal ? stanceSummary(proposal, active) : null
  const pending = pendingIssues(proposal)
  const blocked = blockedIssues(proposal)
  const open = openVotes(proposal)
  const voters = proposalVoters(proposal)
  const threshold = voteThreshold(voters.length)
  const currentIndex = phaseIndex(proposal.phase)
  const deadlineText = proposal.paused ? '' : formatCountdown(proposal.deadline, now)
  const activeTurnDeadline = active && !proposal.paused ? formatCountdown(issueTurnDeadline(active), now) : ''
  const notableActivity = activityEntries(proposal).filter((job) => job.state !== 'complete')
  const constraintsLines = proposal.constraints.split('\n').map((line) => line.trim()).filter(Boolean)
  const readingState = proposal.paused
    ? '已暂停，倒计时冻结'
    : proposal.phase === 'reading'
    ? `阅读窗口中${deadlineText ? `，剩余 ${deadlineText}` : '，已到期'}`
    : proposal.phase === 'draft'
      ? '起草完成后进入统一全文阅读'
      : '统一全文阅读阶段已完成'
  const openVoteDeadlines = proposal.paused ? [] : open.flatMap((vote) => {
    const text = formatCountdown(vote.deadline, now)
    return text ? [`${vote.id.slice(0, 6)}：${text}`] : []
  })
  const gateAttention = pending.length > 0 || open.length > 0
  const gateTone = blocked.length ? 'blocked' : gateAttention ? 'attention' : 'clear'
  const activityRunning = !proposal.paused && notableActivity.some((job) => job.state === 'running')
  const activityFailed = notableActivity.some((job) => job.state === 'failed' || job.state === 'interrupted')

  return (
    <div className="proposal-overview-details">
      <details className="proposal-card proposal-section-disclosure proposal-goal-disclosure" open={proposal.goal.length <= 100}>
        <summary>
          <span className="proposal-overview-heading">
            <Icon name="doc.text" size={12} weight="medium" />
            <span className="proposal-brief-label">方案目标</span>
          </span>
          <span className="proposal-goal-preview">{truncateText(proposal.goal || '未填写目标', 52)}</span>
        </summary>
        <div className="proposal-section-disclosure-body">
          <p className="proposal-copy proposal-pre">{proposal.goal || '未填写目标'}</p>
          {proposal.constraints ? (
            <details className="proposal-inline-disclosure">
              <summary>必要约束{constraintsLines.length ? `（${constraintsLines.length} 项）` : ''}</summary>
              <div className="proposal-constraints-list">
                {constraintsLines.length
                  ? constraintsLines.map((line, index) => <div key={`${index}-${line}`} className="proposal-constraint-row">{line}</div>)
                  : <div className="proposal-constraint-row">{proposal.constraints}</div>}
              </div>
            </details>
          ) : null}
        </div>
      </details>

      <details className="proposal-card proposal-section-disclosure proposal-flow-explainer">
        <summary>
          <span className="proposal-overview-heading">
            <Icon name="flowchart" size={12} weight="medium" />
            <span className="proposal-card-title">阶段与规则</span>
          </span>
          <span className="proposal-flow-summary">
            <span className="proposal-stage-meter" aria-hidden="true">
              {PROPOSAL_PHASES.map((phase, index) => (
                <span
                  key={phase}
                  className={`proposal-stage-tick${index < currentIndex ? ' done' : index === currentIndex ? ' current' : ''}`}
                />
              ))}
            </span>
            <span className="proposal-disclosure-meta">{phaseLabel(proposal.phase)} · 过半 {threshold} 票</span>
          </span>
        </summary>
        <div className="proposal-section-disclosure-body">
          <p className="proposal-copy">{phaseDescription(proposal.phase)}</p>
          <div className="proposal-phase-rail compact" aria-label="方案流程阶段">
            {PROPOSAL_PHASES.map((phase, index) => {
              const state = index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'upcoming'
              return (
                <div key={phase} className={`proposal-phase-step ${state}`} aria-current={state === 'current' ? 'step' : undefined} title={PHASE_META[phase].label}>
                  <span className="proposal-phase-dot">
                    {state === 'done' ? <Icon name="checkmark" size={9} weight="semibold" /> : index + 1}
                  </span>
                  <span className="proposal-phase-label">{PHASE_META[phase].short}</span>
                </div>
              )
            })}
          </div>
          <div className="proposal-fact-list">
            <div className="proposal-fact-row"><span>当前阶段</span><strong>{currentIndex + 1}/{PROPOSAL_PHASES.length} · {phaseLabel(proposal.phase)}</strong></div>
            {proposal.paused ? <div className="proposal-fact-row"><span>方案状态</span><strong>已暂停 · 倒计时冻结</strong></div> : null}
            <div className="proposal-fact-row"><span>版本</span><strong>修订 r{proposal.revision} · 正文 b{proposal.body_revision}{proposal.frozen_body_revision !== null ? `（冻结 b${proposal.frozen_body_revision}）` : ''}</strong></div>
            <div className="proposal-fact-row"><span>完整阅读</span><strong>{readingState}</strong></div>
            <div className="proposal-fact-row"><span>阶段时限</span><strong>{formatStageLimit(proposal.phase_seconds)}</strong></div>
            <div className="proposal-fact-row"><span>写回门槛</span><strong>全体 {summary?.voters.length ?? voters.length} 人明确同意{summary ? `（已同意 ${summary.counts.agree}）` : ''}</strong></div>
            <div className="proposal-fact-row"><span>投票门槛</span><strong>过半 {threshold} 票（⌊{voters.length}/2⌋ + 1）</strong></div>
            {active && deadlineText ? <div className="proposal-fact-row"><span>当前议题窗口</span><strong>剩余 {deadlineText}</strong></div> : null}
            {active?.turn && !active.turn.expired ? (
              <div className="proposal-fact-row">
                <span>当前 Bot 倒计时</span>
                <strong>{actorName(active.turn.actor_id, members)} · {issueTurnStageLabel(active.turn.stage)} · {activeTurnDeadline ? `剩余 ${activeTurnDeadline}` : '正在处理'}</strong>
              </div>
            ) : null}
            {openVoteDeadlines.length ? <div className="proposal-fact-row"><span>投票倒计时</span><strong>{openVoteDeadlines.join(' · ')}</strong></div> : null}
          </div>
          <div className="proposal-field-hint">阅读阶段统一展示全文，不记录逐人打卡；倒计时结束或由用户推进后进入讨论。</div>
        </div>
      </details>

      <details className={`proposal-card proposal-section-disclosure proposal-pending-disclosure ${gateTone}`} open={blocked.length > 0}>
        <summary>
          <span className="proposal-overview-heading">
            <Icon name={blocked.length || gateAttention ? 'exclamationmark.shield' : 'checkmark.shield'} size={12} weight="medium" />
            <span className="proposal-card-title">发布待决</span>
          </span>
          <span className="proposal-gate-stats">
            <span className={`proposal-gate-stat${pending.length ? ' attention' : ''}`}><strong>{pending.length}</strong><span>待决</span></span>
            <span className={`proposal-gate-stat${blocked.length ? ' danger' : ''}`}><strong>{blocked.length}</strong><span>阻断</span></span>
            <span className={`proposal-gate-stat${open.length ? ' attention' : ''}`}><strong>{open.length}</strong><span>投票</span></span>
          </span>
        </summary>
        <div className="proposal-section-disclosure-body">
          <div className="proposal-field-hint">发布时仅允许保留非阻断待决事项；阻断议题和进行中投票必须先处理。</div>
          {pending.length ? (
            <div className="proposal-pending-list">
              {pending.map((issue) => (
                <button
                  key={issue.id}
                  type="button"
                  className={`proposal-pending-item${issue.blocking ? ' blocking' : ''}`}
                  onClick={() => onOpenIssues(issue.id)}
                  title="查看该议题"
                >
                  {issue.blocking ? <span className="proposal-blocking-dot" aria-label="阻断发布" /> : <span className="proposal-pending-dot" />}
                  <span className="proposal-pending-title">{issue.title}</span>
                  {issue.close_reason ? <span className="proposal-pending-reason">{issueStatusLabel(issue.status, issue.close_reason)}</span> : null}
                </button>
              ))}
            </div>
          ) : (
            <div className="proposal-empty-inline">当前没有待决事项。</div>
          )}
        </div>
      </details>

      {notableActivity.length ? (
        <div className={`proposal-card proposal-activity-card${activityFailed ? ' has-failure' : activityRunning ? ' is-running' : ''}`}>
          <div className="proposal-section-head">
            <span className="proposal-overview-heading">
              <Icon name="waveform" size={13} weight="medium" />
              <span className="proposal-card-title">模型协作进度</span>
            </span>
            <span className="proposal-count-pill">{notableActivity.length} 项</span>
          </div>
          <div className="proposal-activity-list">
            {notableActivity.map((job) => {
              const running = job.state === 'running'
              const retryable = activityWaitingRetry(job)
              return (
                <div key={job.slot} className={`proposal-activity-row ${running ? 'running' : job.state}`}>
                  {running ? <Spinner size={12} /> : <Icon name="exclamationmark.triangle" size={13} />}
                  <div className="proposal-activity-copy">
                    <div className="proposal-activity-title">
                      {activityLabelForSlot(job.slot)} · {actorName(job.actor_id, members)} · {activityStateLabel(job.state)}
                    </div>
                    {job.reason ? (
                      <div className="proposal-activity-reason">
                        <span>{job.reason}</span>
                        {retryable ? (
                          <button
                            type="button"
                            className="proposal-activity-retry"
                            disabled={Boolean(busy)}
                            onClick={() => void askBots()}
                          >
                            立即重试
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      <ProposalRoster proposal={proposal} members={members} busy={busy} runAction={runAction} />
    </div>
  )
}

function ProposalRoster({ proposal, members, busy, runAction }: {
  proposal: ProposalSnapshot
  members: Bot[]
  busy: string | null
  runAction: RunProposalAction
}) {
  const memberKeys = members.map((member) => rawBotId(member))
  const [selected, setSelected] = useState<string[]>(proposal.member_ids)
  const [includeOwner, setIncludeOwner] = useState(proposal.include_owner)
  const [dirty, setDirty] = useState(false)
  const editable = canEditMembers(proposal)
  const writerEditable = canChangeWriter(proposal)
  const currentMemberKeys = proposal.member_ids
  const writerOptionMembers = members.filter((member) => currentMemberKeys.includes(rawBotId(member)))
  const writerInGroup = writerOptionMembers.some((member) => rawBotId(member) === proposal.writer_id)
  const missingMembers = selected.filter((id) => !memberKeys.includes(id))
  const validRoster = selected.length > 0 && selected.includes(proposal.writer_id) && missingMembers.length === 0
  const voters = proposalVoters(proposal)

  useEffect(() => {
    if (!dirty) {
      setSelected(proposal.member_ids)
      setIncludeOwner(proposal.include_owner)
    }
  }, [proposal.id, proposal.member_ids, proposal.include_owner, dirty])

  function toggle(id: string) {
    setDirty(true)
    setSelected((previous) => (previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]))
  }

  async function saveRoster() {
    if (!validRoster || busy) return
    const ok = await runAction('set_members', { member_ids: selected, include_owner: includeOwner }, '已更新下一窗口正式成员与表态资格')
    if (ok) setDirty(false)
  }

  async function changeWriter(id: string) {
    if (!id || id === proposal.writer_id || busy) return
    await runAction('change_writer', { writer_id: id }, '已更换主写 Bot')
  }

  return (
    <details className="proposal-card proposal-section-disclosure proposal-roster">
      <summary>
        <span className="proposal-overview-heading">
          <Icon name="person.2" size={12} weight="medium" />
          <span className="proposal-card-title">成员与主写</span>
        </span>
        <span className="proposal-roster-summary-tail">
          <span className="proposal-roster-preview" aria-hidden="true">
            {voters.slice(0, 3).map((id) => (
              <ActorTag key={id} actorId={id} members={members} size={18} showName={false} />
            ))}
            {voters.length > 3 ? <span className="proposal-roster-more">+{voters.length - 3}</span> : null}
          </span>
          <span className="proposal-disclosure-meta">{proposal.member_ids.length} 个 Bot{proposal.include_owner ? ' + 我' : ''} · 过半 {voteThreshold(voters.length)} 票</span>
        </span>
      </summary>
      <div className="proposal-section-disclosure-body">
        <div className="proposal-field-hint">当前表态名单 {voters.length} 人：{proposal.include_owner ? '正式成员与我' : '仅正式成员'}。{!editable ? ' 复核名单已冻结，历史表态与投票保留当时名单。' : ''}</div>
        <div className="proposal-roster-chips">
          {proposal.member_ids.map((id) => (
            <span key={id} className={`proposal-roster-chip${id === proposal.writer_id ? ' writer' : ''}`}>
              <ActorTag actorId={id} members={members} size={18} />
              {id === proposal.writer_id ? <span className="proposal-tiny-badge accent">主写</span> : null}
            </span>
          ))}
          {proposal.include_owner ? (
            <span className="proposal-roster-chip">
              <ActorTag actorId="owner" members={members} size={18} />
              <span className="proposal-tiny-badge">参与表决</span>
            </span>
          ) : null}
        </div>
        {editable ? <div className="proposal-field-hint">当前阶段可调整下一窗口名单；历史表态与投票保留各自冻结名单。</div> : null}

        {writerEditable ? (
          <label className="proposal-field">
            <span className="proposal-field-label"><span>主写 Bot</span></span>
            <select
              className="proposal-select"
              value={writerInGroup ? proposal.writer_id : ''}
              disabled={Boolean(busy) || !writerOptionMembers.length}
              onChange={(event) => void changeWriter(event.target.value)}
            >
              {!writerInGroup ? <option value="" disabled>当前主写已不在群内，请先更换</option> : null}
              {writerOptionMembers.map((member) => (
                <option key={member.id} value={rawBotId(member)}>{member.name}</option>
              ))}
            </select>
            <span className="proposal-field-hint">更换主写立即生效，仅影响之后的协作与起草。</span>
          </label>
        ) : null}

        {editable ? (
          <>
            <div className="proposal-member-picker" role="group" aria-label="调整下一窗口正式成员">
              {members.map((member) => {
                const id = rawBotId(member)
                const checked = selected.includes(id)
                const writer = id === proposal.writer_id
                return (
                  <label key={member.id} className={`proposal-check-row${checked ? ' on' : ''}`}>
                    <input type="checkbox" checked={checked} disabled={writer || Boolean(busy)} onChange={() => toggle(id)} />
                    <ActorTag actorId={id} members={members} size={20} />
                    {writer ? <span className="proposal-tiny-badge accent">主写</span> : null}
                  </label>
                )
              })}
              {missingMembers.map((id) => (
                <div key={id} className="proposal-check-row missing">
                  <span className="proposal-missing-name">{id.slice(0, 8)}（已不在群内）</span>
                  {id === proposal.writer_id
                    ? <span className="proposal-tiny-badge attention">需先更换主写</span>
                    : <button type="button" className="proposal-link-button" onClick={() => toggle(id)}>移除</button>}
                </div>
              ))}
            </div>
            <div className="proposal-setting-row">
              <div>
                <div className="proposal-setting-title">我也参加下一窗口表态与投票</div>
                <div className="proposal-field-hint">只影响之后开启的表态和投票；已开启的窗口不改变分母。</div>
              </div>
              <Switch
                on={includeOwner}
                disabled={Boolean(busy)}
                onChange={(next) => { setDirty(true); setIncludeOwner(next) }}
                label="我也参加下一窗口表态与投票"
              />
            </div>
            {missingMembers.length ? <div className="proposal-field-error">名单中有已离开群聊的 Bot，请移除后再保存。</div> : null}
            {!selected.includes(proposal.writer_id) ? <div className="proposal-field-error">正式成员必须保留当前主写 Bot。</div> : null}
            <div className="proposal-inline-actions">
              <span className="proposal-field-hint">{dirty ? '名单已修改，尚未保存。' : '名单与当前快照一致。'}</span>
              <Button kind="secondary" disabled={!dirty || !validRoster || Boolean(busy)} onClick={() => void saveRoster()}>
                {busy === 'set_members' ? '正在保存…' : '保存下一窗口名单'}
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </details>
  )
}
