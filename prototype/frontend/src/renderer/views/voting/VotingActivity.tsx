import { useEffect, useState } from 'react'
import { actorProgress, ballotFor, proposalLabel, stageTitle, votingIssue } from '@shared/vote-activity'
import { asRecord, fieldNumber, fieldText, isPrivateVotingPhase, VOTING_PHASE_LABELS, type VotingPhase, type VotingSession } from '@shared/voting'
import { BotAvatar } from '../../components/Avatar'
import { Icon } from '../../components/Icon'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'

export function StageTime({ deadline }: { deadline: string | null }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!deadline) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [deadline])
  if (!deadline) return null
  const left = Math.ceil((Date.parse(deadline) - now) / 1000)
  if (!Number.isFinite(left)) return null
  return <Text size="footnote" tone="secondary" tabular>
    {left <= 0 ? '收票结束' : '剩余 ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0')}
  </Text>
}

export function LiveCounts({ session }: { session: VotingSession }) {
  const counts = asRecord(session.rounds[session.phase.slice(-1)]?.provisional_counts)
  const rows = session.items.flatMap((item, index) => {
    const id = fieldText(item, 'id')
    const total = fieldNumber(asRecord(counts[id]), 'total')
    return total ? [{ id, total, index }] : []
  })
  if (!rows.length) return null
  return <div className="vote-totals">
    <Text size="footnote" tone="secondary">暂计</Text>
    {rows.map(({ id, total, index }) =>
      <span key={id} title={proposalLabel(session, id)}><span>#{index + 1}</span> <b>{total} 票</b></span>)}
  </div>
}

/** The three private preparation phases have no participant-level progress to expose. */
export function PrivateVotingNotice({ phase, compact = false }: { phase: VotingPhase; compact?: boolean }) {
  const title = phase === 'draft' ? '草稿私密进行' : phase === 'quality_review' ? '质量审查私密进行' : '作者正在修正草稿'
  const detail = phase === 'draft'
    ? '各模型独立起草，草稿只有作者与系统可见；确认提交时同步校验格式。'
    : phase === 'quality_review'
      ? '系统只复核实质重复或明显跑题，格式已在提交确认时校验；越界举报在内容公示后进入独立合并窗口。'
      : '被标记的作者统一修正草稿；首轮投票前一次性公示有效条目。'
  return <section className={`vote-private-phase${compact ? ' compact' : ''}`} aria-label={title}>
    <span className="vote-private-icon"><Icon name="lock.shield" size={15} /></span>
    <div>
      <Text size="caption" weight="semibold">{title}</Text>
      <Text size="footnote" tone="secondary">{detail}</Text>
      {!compact ? <Text size="footnote" tone="tertiary">全部完成后统一公示，不显示参与者姓名或逐人提交进度。</Text> : null}
    </div>
  </section>
}

/** The details sheet shows the full ballot and each participant’s activity. */
export function VotingActivity({ session, disconnected = false }: { session: VotingSession; disconnected?: boolean }) {
  const store = useStore()
  const { expected, submitted } = session.progress
  const report = session.reports.find((row) => row.id === session.stage.report_id)
  const waiting = session.status === 'awaiting_human'
  const phaseKey = session.phase + ':' + (session.stage.report_id ?? session.mode)
  if (isPrivateVotingPhase(session.phase)) return <PrivateVotingNotice phase={session.phase} />
  const progress = session.stage.actors.map((id) => actorProgress(session, id))
  const failed = progress.filter((item) => item.state === 'failed').length
  const caption = submitted + '/' + expected + (session.phase.startsWith('ballot') ? ' 已投票' : ' 已提交')
  return <section className="vote-activity" aria-label="模型动态" data-paused={disconnected || waiting}>
    <div className="vote-activity-top">
      <div className="vote-activity-title" role="status" aria-atomic="true">
        <Text size="caption" weight="semibold">{stageTitle(session)}</Text>
        {expected > 0 && <Text size="footnote" tone="secondary" tabular>{waiting ? submitted + ' 票同意' : caption}</Text>}
        {failed > 0 && <Text size="footnote" tone="danger">{failed} 失败</Text>}
      </div>
      {disconnected ? <Text size="footnote" tone="attention">上次进度</Text> : <StageTime deadline={session.deadline} />}
    </div>
    {expected > 0 && <div className="vote-meter" aria-hidden="true" key={phaseKey}>
      {progress.map((p, i) => <i key={session.stage.actors[i]} data-state={p.state} />)}
    </div>}
    {report && <Text size="caption" tone="secondary" className="vote-current-report">
      {session.participants.find((p) => p.id === report.reporter_id)?.name} 举报 {session.participants.find((p) => p.id === report.accused_id)?.name}
      {' · '}{fieldText(report, 'clause_text', 'clause')}
    </Text>}
    <div className="vote-actors" key={'actors:' + phaseKey}>
      {session.participants.map((p) => {
        const actor = actorProgress(session, p.id)
        const member = store.bots.get(p.id) ?? store.bots.get('direct:' + p.id)
        const lines = actor.lines ?? []
        const preview = actor.summary || lines[0]
        const activity = session.activity[p.id]
        const info = <>
          <span className="vote-person" title={p.name + ' · ' + p.model_id}>
            {member ? <BotAvatar bot={member} size={20} animated={false} /> : <span className="voting-participant-placeholder" />}
            <Text size="caption" weight="medium" truncate>{p.name}</Text>
          </span>
          <span className="vote-action" data-state={actor.state} title={activity?.reason}>
            <span className="vote-action-icon" data-motion={actor.motion} aria-hidden="true"><Icon name={disconnected && actor.motion ? 'clock' : actor.icon} size={13} /></span>
            {disconnected && actor.motion ? '等待同步' : actor.label}
          </span>
          {preview && <Text size="footnote" tone="secondary" truncate className="vote-preview" title={preview}>{preview}</Text>}
          {lines.length > 0 && <Icon className="vote-chevron" name="chevron.down" size={10} color="var(--tertiary)" />}
        </>
        return lines.length ? (
          <details key={p.id} className="vote-actor">
            <summary className="vote-line">{info}</summary>
            <div className="vote-lines">{lines.map((text, index) => <Text key={index} size="caption" className="selectable">{text}</Text>)}</div>
          </details>
        ) : <div key={p.id} className="vote-actor"><div className="vote-line">{info}</div></div>
      })}
    </div>
    {session.phase.startsWith('ballot') && <LiveCounts session={session} />}
  </section>
}

const issueTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function VotingIssues({ session }: { session: VotingSession }) {
  if (!session.rejections.length) return null
  return (
    <details className="voting-audit-details vote-issues">
      <summary>异常记录 · {session.rejections.length}</summary>
      {session.rejections.map((record, index) => {
        const model = session.participants.find((p) => p.id === record.actor_id)
        const phase = fieldText(record, 'phase') as VotingPhase
        const stage = record.mode === 'report_votes' ? '举报表决' : VOTING_PHASE_LABELS[phase]
        const at = fieldText(record, 'at')
        const reason = fieldText(record, 'reason')
        return (
          <div key={index}>
            <Text size="caption" weight="medium">{model?.name} · {stage}</Text>
            {Number.isFinite(Date.parse(at)) && <time dateTime={at}>{issueTime.format(Date.parse(at))}</time>}
            <Text size="caption" tone="secondary" title={reason}>{votingIssue(reason)}</Text>
          </div>
        )
      })}
    </details>
  )
}

/** A settled ballot stays inspectable even after the next phase has already started. */
export function BallotLedger({ session, round }: { session: VotingSession; round: string }) {
  const data = session.rounds[round] ?? {}
  const cast = session.participants.flatMap((p) => {
    const ballot = ballotFor(session, round, p.id)
    return ballot ? [{ p, ballot }] : []
  })
  if (!cast.length) return null
  return <div className="vote-ledger">
    {cast.map(({ p, ballot }) => (
      <details key={p.id}>
        <summary>
          <Text weight="medium" size="caption" truncate title={p.name}>{p.name}</Text>
          <Text size="caption" tone="secondary">{ballot.summary}</Text>
          <Icon name="chevron.down" size={10} color="var(--tertiary)" className="vote-chevron" />
        </summary>
        <div className="vote-lines">{ballot.lines.map((text, i) => <Text size="caption" key={i}>{text}</Text>)}</div>
      </details>
    ))}
    {cast.some(({ ballot }) => ballot.dropped.length > 0) && (
      <Text size="footnote" tone="attention">实际投票 {fieldNumber(data, 'actual_voter_count')} 人，外部票按提交顺序计入前 {Math.max(0, fieldNumber(data, 'actual_voter_count') - 1)} 票。</Text>
    )}
  </div>
}
