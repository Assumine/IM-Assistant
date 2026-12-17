import { useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { actorProgress, stageSummary, stageTitle, voteStage, voteStages } from '@shared/vote-activity'
import { BotAvatar } from '../../components/Avatar'
import { Button, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Overlay'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import { isGroup, type Bot } from '@shared/models'
import {
  asRecord,
  fieldNumber,
  fieldText,
  isPrivateVotingPhase,
  itemTextAtVersion,
  phaseIndex,
  roundItemText,
  roundItemVersion,
  unclarifiedItemLabel,
  voteEnded,
  type VotingParticipant,
  type VotingRecord,
  type VotingSession,
} from '@shared/voting'
import { AuthorLabel } from '../chat/ChatRows'
import { STATUS_LABELS, StopVoteButton, VotingView } from './VotingView'
import { BallotLedger, LiveCounts, PrivateVotingNotice, StageTime, VotingIssues } from './VotingActivity'
import { VotingRevisions, replyDisposition } from './VotingRevisions'
import { useVotingSession } from './useVoting'
import './voting.css'

const RESULT_GROUPS = [
  { key: 'consensus', label: '共识', shortLabel: '共识', tone: 'consensus' },
  { key: 'common_priority', label: '共同优先项', shortLabel: '优先', tone: 'common' },
  { key: 'fallback', label: '兜底方案', shortLabel: '兜底', tone: 'fallback' },
] as const
const COLLAPSED_TOPIC_LIMIT = 50

type ResultOutcome = typeof RESULT_GROUPS[number]

const participantOf = (session: VotingSession, id: string) =>
  session.participants.find((participant) => participant.id === id)

const resultIds = (result: VotingRecord, key: string) => {
  const value = result[key]
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

const itemOf = (session: VotingSession, itemId: string) =>
  session.items.find((item) => fieldText(item, 'id') === itemId)

const itemText = (session: VotingSession, itemId: string) =>
  fieldText(itemOf(session, itemId) ?? {}, 'text', 'content', 'summary', 'proposal') || itemId

const itemOrdinal = (session: VotingSession, itemId: string) => {
  const index = session.items.findIndex((item) => fieldText(item, 'id') === itemId)
  return index >= 0 ? String(index + 1) : '?'
}

const startedAt = (value?: string) => {
  if (!value) return ''
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(at)
}

function memberFor(participants: Map<string, Bot>, participant: VotingParticipant) {
  return participants.get(participant.id) ?? participants.get(`direct:${participant.id}`)
}

function ModelMark({ participant, participants, size = 20 }: { participant?: VotingParticipant; participants: Map<string, Bot>; size?: number }) {
  if (!participant) return <span className="inline-vote-model-placeholder" aria-hidden />
  const member = memberFor(participants, participant)
  return member
    ? <BotAvatar bot={member} size={size} animated={false} />
    : <span className="inline-vote-model-placeholder" aria-hidden>{participant.name.slice(0, 1)}</span>
}

function itemReply(session: VotingSession, itemId: string, respondent?: VotingParticipant) {
  const replies = session.replies.filter((row) => fieldText(row, 'item_id') === itemId && fieldText(row, 'author_id') === respondent?.id)
  return replies.find((row) => row.unanswered !== true) ?? replies[0]
}

function ThreadMessage({ participant, participants, side, label, children }: { participant?: VotingParticipant; participants: Map<string, Bot>; side: 'left' | 'right'; label: string; children: ReactNode }) {
  return (
    <div className={`inline-vote-thread-message ${side}`}>
      {side === 'left' ? <ModelMark participant={participant} participants={participants} size={20} /> : null}
      <div className="inline-vote-thread-copy">
        <Text size="footnote" weight="medium" tone="tertiary" className="inline-vote-thread-author">{participant?.name || '模型'} · {label}</Text>
        <div className={`bubble agent inline-vote-thread-bubble`}>{children}</div>
      </div>
      {side === 'right' ? <ModelMark participant={participant} participants={participants} size={20} /> : null}
    </div>
  )
}

function ChallengeDiscussion({ session, itemId, participants, count }: { session: VotingSession; itemId: string; participants: Map<string, Bot>; count: number }) {
  const [open, setOpen] = useState(false)
  const item = itemOf(session, itemId)
  const respondent = participantOf(session, fieldText(item ?? {}, 'author_id'))
  const challenges = session.challenges.filter((row) => fieldText(row, 'item_id') === itemId)
  const challengers = session.participants.filter((participant) => challenges.some((row) => fieldText(row, 'author_id') === participant.id))
  const reply = itemReply(session, itemId, respondent)
  return (
    <span
      className="inline-vote-challenge-trigger"
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') setOpen(true) }}
      onPointerLeave={(event) => { if (event.pointerType === 'mouse') setOpen(false) }}
    >
      <button
        type="button"
        className="inline-vote-signal inline-vote-signal-button"
        aria-expanded={open}
        aria-label={`查看 ${count} 条质疑和回复`}
        onClick={(event) => { if (event.detail === 0 || window.matchMedia('(hover: none)').matches) setOpen((value) => !value) }}
        onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false) }}
      >
        <span className="inline-vote-challenger-avatars" aria-hidden>
          {challengers.slice(0, 3).map((participant) => <ModelMark key={participant.id} participant={participant} participants={participants} size={18} />)}
        </span>
        <Icon name="bubble.left.fill" size={14} color="var(--attention)" className="inline-vote-signal-compact-icon" />
        <span className="inline-vote-challenge-count inline-vote-signal-count">{count}</span>
        <span className="inline-vote-signal-label">质疑</span>
      </button>
      {open ? (
        <div className="inline-vote-challenge-popover" role="dialog" aria-label="质疑与回复">
          <Text size="footnote" tone="secondary">质疑独立记录，不扣票，也不改变已达成的共识。</Text>
          {challenges.map((challenge, index) => {
            const challenger = participantOf(session, fieldText(challenge, 'author_id'))
            return (
              <div key={fieldText(challenge, 'id') || String(index)} className="inline-vote-thread">
                <ThreadMessage participant={challenger} participants={participants} side="left" label="质疑">
                  <Text size="callout" tone="text">{fieldText(challenge, 'point')}</Text>
                  {fieldText(challenge, 'basis') ? <Text size="footnote" tone="secondary">依据：{fieldText(challenge, 'basis')}</Text> : null}
                  <Text size="footnote" tone="tertiary" lines={2}>针对 v{fieldNumber(challenge, 'item_version', 1)}：{itemTextAtVersion(session, itemId, fieldNumber(challenge, 'item_version', 1))}</Text>
                </ThreadMessage>
              </div>
            )
          })}
          {reply ? <ThreadMessage participant={respondent} participants={participants} side="right" label={'回复' + (replyDisposition(reply) ? ' · ' + replyDisposition(reply) : '')}>
            {reply.unanswered === true ? <Text size="callout" tone={replyDisposition(reply) === '未澄清' ? 'attention' : 'secondary'}>{replyDisposition(reply) || '未回复'}</Text> : null}
            {fieldText(reply, 'first') ? <Text size="callout" tone="text">{fieldText(reply, 'first')}</Text> : null}
            {fieldText(reply, 'second') ? <Text size="callout" tone="text">{fieldText(reply, 'second')}</Text> : null}
            {replyDisposition(reply) ? <Text size="footnote" tone={replyDisposition(reply) === '未澄清' ? 'attention' : 'tertiary'}>处置：{replyDisposition(reply)}{replyDisposition(reply) === '未澄清' && unclarifiedItemLabel(session, itemId) === '未澄清 · 次轮仍为有效候选' ? ' · 次轮仍为有效候选' : ''}</Text> : null}
          </ThreadMessage> : null}
        </div>
      ) : null}
    </span>
  )
}



function reportItemId(session: VotingSession, report: VotingRecord) {
  const original = asRecord(report.original)
  const itemId = fieldText(original, 'item_id')
  if (itemId) return itemId
  const sourceId = fieldText(original, 'id') || fieldText(report, 'source_id')
  if (!sourceId) return ''
  return [...session.challenges, ...session.replies, ...session.campaigns]
    .find((row) => fieldText(row, 'id') === sourceId)?.item_id as string | undefined ?? ''
}

function reportsForItem(session: VotingSession, itemId: string) {
  return session.reports.filter((report) => reportItemId(session, report) === itemId)
}

function reportSourceLabel(report: VotingRecord) {
  const original = asRecord(report.original)
  const phase = fieldText(original, 'phase') || fieldText(report, 'phase')
  if (phase === 'challenge') return '质疑来源'
  if (phase === 'reply') return '回复来源'
  if (phase === 'campaign') return '拉票来源'
  return '原始记录'
}

function reportSourceText(report: VotingRecord) {
  const original = asRecord(report.original)
  return [fieldText(original, 'point', 'first', 'text'), fieldText(original, 'basis', 'second')].filter(Boolean).join(' ')
}

function reportDecisionLabel(report: VotingRecord) {
  const status = fieldText(report, 'status')
  if (status === 'awaiting_human') return '等待人工裁定'
  if (status === 'cleared') return '已裁定无违规'
  if (status === 'violation') return '已裁定违规'
  if (status === 'stopped') return '投票已停止，未裁定'
  if (status === 'dismissed') return '举报已驳回'
  return '等待模型表决'
}

function ReportDiscussion({ session, itemId, participants }: { session: VotingSession; itemId: string; participants: Map<string, Bot> }) {
  const [open, setOpen] = useState(false)
  const reports = reportsForItem(session, itemId)
  if (!reports.length) return null
  const reporters = session.participants.filter((participant) => reports.some((report) => fieldText(report, 'reporter_id') === participant.id))
  return (
    <span
      className="inline-vote-report-trigger"
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') setOpen(true) }}
      onPointerLeave={(event) => { if (event.pointerType === 'mouse') setOpen(false) }}
    >
      <button
        type="button"
        className="inline-vote-signal inline-vote-signal-button inline-vote-report-button"
        aria-expanded={open}
        aria-label={`查看 ${reports.length} 条举报`}
        onClick={(event) => { if (event.detail === 0 || window.matchMedia('(hover: none)').matches) setOpen((value) => !value) }}
        onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false) }}
      >
        <span className="inline-vote-report-avatars" aria-hidden>
          {reporters.slice(0, 3).map((participant) => <ModelMark key={participant.id} participant={participant} participants={participants} size={18} />)}
        </span>
        <Icon name="exclamationmark.shield" size={14} color="var(--attention)" className="inline-vote-signal-compact-icon" />
        <span className="inline-vote-report-count inline-vote-signal-count">{reports.length}</span>
        <span className="inline-vote-signal-label">举报</span>
      </button>
      {open ? (
        <div className="inline-vote-challenge-popover inline-vote-report-popover" role="dialog" aria-label="举报与表决">
          {reports.map((report, index) => {
            const reporter = participantOf(session, fieldText(report, 'reporter_id'))
            const accused = participantOf(session, fieldText(report, 'accused_id'))
            const voters = session.participants.filter((participant) => participant.id !== accused?.id)
            const votes = asRecord(report.votes)
            return (
              <div key={fieldText(report, 'id') || String(index)} className="inline-vote-report-entry">
                <ThreadMessage participant={reporter} participants={participants} side="left" label="举报">
                  <Text size="callout" tone="text">{fieldText(report, 'clause_text', 'clause')}</Text>
                  <Text size="footnote" tone="secondary">被举报：{accused?.name || '未知模型'}</Text>
                </ThreadMessage>
                {reportSourceText(report) ? (
                  <div className="inline-vote-report-source">
                    <Text size="footnote" weight="medium" tone="tertiary">{reportSourceLabel(report)}</Text>
                    <Text size="footnote" tone="secondary" lines={2}>{reportSourceText(report)}</Text>
                  </div>
                ) : null}
                <div className="inline-vote-report-votes">
                  <Text size="footnote" weight="semibold" tone="secondary">其余模型表决</Text>
                  {voters.map((participant) => {
                    const vote = votes[participant.id]
                    const agree = vote === true
                    const opposed = vote === false
                    return (
                      <div key={participant.id} className={`inline-vote-report-vote ${agree ? 'agree' : opposed ? 'opposed' : 'pending'}`}>
                        <ModelMark participant={participant} participants={participants} size={16} />
                        <Text size="footnote" tone="secondary" grow>{participant.name}</Text>
                        <Icon name={agree ? 'checkmark.circle.fill' : opposed ? 'xmark.circle.fill' : 'questionmark.circle'} size={11} color={agree ? 'var(--added)' : opposed ? 'var(--danger)' : 'var(--tertiary)'} />
                        <Text size="footnote" tone="tertiary">{agree ? '同意' : opposed ? '反对' : '未表决'}</Text>
                      </div>
                    )
                  })}
                </div>
                <Text size="footnote" tone="tertiary" className="inline-vote-report-status">{reportDecisionLabel(report)}</Text>
              </div>
            )
          })}
        </div>
      ) : null}
    </span>
  )
}


function itemStateLabel(session: VotingSession, itemId: string) {
  const state = fieldText(itemOf(session, itemId) ?? {}, 'state', 'status') || 'active'
  if (state === 'removed') {
    const exit = session.exits.find((row) => fieldText(row, 'item_id') === itemId)
    return exit ? `人工清退 · 举报 ${fieldText(exit, 'report_id').slice(0, 8)}` : '人工清退'
  }
  if (state === 'withdrawn') return '已撤回'
  return ''
}

function ItemActivity({ session, itemId, participants, stats, ballots, showDiscussion }: {
  session: VotingSession; itemId: string; participants: Map<string, Bot>; stats: VotingRecord; ballots?: VotingRecord; showDiscussion: boolean
}) {
  const challengeCount = showDiscussion ? session.challenges.filter((row) => fieldText(row, 'item_id') === itemId).length : 0
  const hasReports = showDiscussion && reportsForItem(session, itemId).length > 0
  const total = fieldNumber(stats, 'total')
  if (total <= 0 && !challengeCount && !hasReports) return null
  const supporters = total > 0 && ballots ? session.participants.filter(({ id }) => {
    const ballot = asRecord(ballots[id])
    return ballot.self_vote === itemId || (Array.isArray(ballot.external_votes) && ballot.external_votes.includes(itemId))
  }) : []
  const supportTitle = supporters.length ? supporters.map(({ name }) => name).join('、') : ballots ? '支持票总数' : '暂计支持票'
  return (
    <div className="inline-vote-item-activity">
      <div className="inline-vote-item-actions">
        {total > 0 ? (
          <span className="inline-vote-support" title={supportTitle}>
            {supporters.length > 0 && (
              <span className="inline-vote-support-avatars" aria-hidden="true">
                {supporters.map((participant) => <ModelMark key={participant.id} participant={participant} participants={participants} size={18} />)}
              </span>
            )}
            <span>{total} 支持</span>
          </span>
        ) : null}
        {challengeCount ? <ChallengeDiscussion session={session} itemId={itemId} participants={participants} count={challengeCount} /> : null}
        {hasReports ? <ReportDiscussion session={session} itemId={itemId} participants={participants} /> : null}
      </div>
    </div>
  )
}
function AuthorHeader({ participant, participants }: { participant?: VotingParticipant; participants: Map<string, Bot> }) {
  const member = participant ? memberFor(participants, participant) : null
  return (
    <div className="inline-vote-stream-author">
      <AuthorLabel botId={member?.id ?? participant?.id} name={participant?.name} />
    </div>
  )
}

function TimelineSpeaker({ participant, participants, side = 'left', label, className = '', showAuthor = true, children }: { participant?: VotingParticipant; participants: Map<string, Bot>; side?: 'left' | 'right'; label?: string; className?: string; showAuthor?: boolean; children: ReactNode }) {
  return (
    <div className={`inline-vote-timeline-message ${side} ${className}${showAuthor ? '' : ' continuation'}`}>
      {side === 'left' && showAuthor ? <ModelMark participant={participant} participants={participants} size={24} /> : null}
      <div className="inline-vote-timeline-copy">
        {showAuthor ? <Text size="footnote" weight="medium" tone="tertiary" className="inline-vote-timeline-author">{participant?.name || '模型'}{label ? ` · ${label}` : ''}</Text> : null}
        <div className={`bubble agent inline-vote-timeline-bubble`}>{children}</div>
      </div>
      {side === 'right' ? <ModelMark participant={participant} participants={participants} size={24} /> : null}
    </div>
  )
}

type HistoryDisclosure = { id: string; expanded: boolean; preview: () => void; toggle: () => void }

function HistoryHeading({ title, detail, icon = 'ellipsis.circle', disclosure }: {
  title: string; detail?: string; icon?: string; disclosure?: HistoryDisclosure
}) {
  const content = (
    <>
      <span />
      <span className="inline-vote-stage-title">
        <Icon name={icon} size={11} color="var(--tertiary)" />
        <Text size="footnote" weight="semibold" tone="secondary">{title}</Text>
      </span>
      {detail ? <Text size="footnote" tone="tertiary">{detail}</Text> : null}
      {disclosure && <Icon name={disclosure.expanded ? 'chevron.up' : 'chevron.down'} size={10} color="var(--tertiary)" />}
      <span />
    </>
  )
  return disclosure ? (
    <button
      type="button"
      className="inline-vote-history-heading inline-vote-ledger-toggle"
      aria-controls={disclosure.id}
      aria-expanded={disclosure.expanded}
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') disclosure.preview() }}
      onClick={disclosure.toggle}
    >{content}</button>
  ) : <div className="inline-vote-history-heading">{content}</div>
}

function RoundBallotDetails({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed')
  const closePreview = () => setMode((current) => current === 'preview' ? 'closed' : current)

  return (
    <div
      className="inline-vote-round-disclosure"
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse' && !panel.current?.contains(document.activeElement)) closePreview()
      }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) closePreview() }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || mode === 'closed') return
        event.stopPropagation()
        event.currentTarget.querySelector('button')?.focus()
        setMode('closed')
      }}
    >
      <HistoryHeading title={title} detail={detail} icon="checkmark.circle" disclosure={{
        id, expanded: mode !== 'closed',
        preview: () => setMode((current) => current === 'closed' ? 'preview' : current),
        toggle: () => setMode((current) => current === 'pinned' ? 'closed' : 'pinned'),
      }} />
      <div ref={panel} id={id} className="inline-vote-ledger-panel" hidden={mode === 'closed'}>{children}</div>
    </div>
  )
}

function VoteRound({ session, round, participants }: { session: VotingSession; round: '1' | '2'; participants: Map<string, Bot> }) {
  const first = round === '1'
  const data = asRecord(session.rounds[round])
  const opened = Object.prototype.hasOwnProperty.call(data, 'actual_voter_count')
  const counts = asRecord(data.counts ?? data.provisional_counts)
  const ballots = opened ? asRecord(data.ballots) : undefined
  const items = first ? session.items : session.items.filter((item) => Object.prototype.hasOwnProperty.call(counts, fieldText(item, 'id')))
  const submitting = first && session.phase === 'submission' && session.status === 'running'
  const consensus = Object.values(counts).filter((entry) => asRecord(entry).consensus === true).length
  const abstentionLabels: Record<string, string> = { declared: '声明弃权', no_ballot: '漏交选票', no_declaration: '未声明' }
  const abstentions = Object.entries(asRecord(data.abstentions)).flatMap(([id, reason]) =>
    typeof reason === 'string' && Object.hasOwn(abstentionLabels, reason)
      ? [{ id, name: participantOf(session, id)?.name ?? id.slice(-6), label: abstentionLabels[reason] }]
      : [],
  )
  const detail = opened
    ? [
        `${items.length} 项结论`,
        `${fieldNumber(data, 'actual_voter_count')} 人参与`,
        `${consensus} 项共识`,
        first ? `${session.challenges.length} 项质疑` : '',
      ].filter(Boolean).join(' · ')
    : submitting
      ? `${session.progress.submitted}/${session.progress.expected} 位模型已提交`
      : session.phase === 'ballot_' + round ? `暂计 · ${session.progress.submitted}/${session.progress.expected} 已投票` : `${items.length} 项结论`
  const title = first
    ? opened ? '首轮投票结果' : '首轮投票'
    : opened ? '次轮投票结果' : '次轮投票'

  return (
    <section className={`inline-vote-vote-round round-${round}${opened ? ' is-opened' : ''}`} aria-label={title}>
      {ballots && (Object.keys(ballots).length || abstentions.length) ? (
        <RoundBallotDetails title={title} detail={detail}>
          <BallotLedger session={session} round={round} />
          {abstentions.length > 0 && (
            <div className="inline-vote-abstentions">
              <Text size="footnote" tone="tertiary">弃权</Text>
              {abstentions.map(({ id, name, label }) => (
                <span key={id} className="inline-vote-abstention">{name} · {label}</span>
              ))}
            </div>
          )}
        </RoundBallotDetails>
      ) : <HistoryHeading title={title} detail={detail} icon={opened ? 'checkmark.circle' : 'chart.bar'} />}
      {session.participants.map((participant) => {
        const proposals = items.filter((item) => fieldText(item, 'author_id') === participant.id)
        if (!proposals.length) return null
        return (
          <div key={participant.id} className="inline-vote-model-stream">
            <AuthorHeader participant={participant} participants={participants} />
            {proposals.map((item) => {
              const itemId = fieldText(item, 'id')
              const stats = asRecord(counts[itemId])
              const stateNote = [itemStateLabel(session, itemId), unclarifiedItemLabel(session, itemId)].filter(Boolean).join(' · ')
              const unclarified = stateNote.includes('未澄清')
              const version = roundItemVersion(session, round, itemId)
              const text = roundItemText(session, round, itemId)
              return (
                <div key={itemId} className={`inline-vote-history-item${stats.consensus === true ? ' consensus' : ''}`}>
                  <TimelineSpeaker participant={participant} participants={participants} showAuthor={false}>
                    <Text size="callout" tone="text">{!submitting && <span className="inline-vote-item-number">#{itemOrdinal(session, itemId)}</span>}{text}{session.protocol === 2 ? <span className="inline-vote-version">v{version}</span> : null}</Text>
                    {stateNote ? <Text size="footnote" tone={unclarified ? 'attention' : 'tertiary'}>{stateNote}</Text> : null}
                  </TimelineSpeaker>
                  <ItemActivity session={session} itemId={itemId} participants={participants} stats={stats} ballots={ballots} showDiscussion={first} />
                </div>
              )
            })}
          </div>
        )
      })}
      {opened && !items.length ? <Text size="footnote" tone="tertiary" className="inline-vote-history-empty">本轮没有参与投票的结论。</Text> : null}
    </section>
  )
}

/** A reply answers an item's challenges together, so one item forms one exchange even with several challenges. */
interface ChallengeGroup {
  itemId: string
  challenges: Array<{ row: VotingRecord; index: number; at: number }>
}

function ChallengeThreads({ session, participants }: { session: VotingSession; participants: Map<string, Bot> }) {
  const ordered = session.challenges.map((row, index) => {
    const at = Date.parse(fieldText(row, 'submitted_at', 'created_at', 'at'))
    return { row, index, at: Number.isFinite(at) ? at : index }
  }).sort((a, b) => a.at - b.at || a.index - b.index)
  const groups = ordered.reduce<ChallengeGroup[]>((list, challenge) => {
    const itemId = fieldText(challenge.row, 'item_id')
    const found = list.find((group) => group.itemId === itemId)
    if (found) found.challenges.push(challenge)
    else list.push({ itemId, challenges: [challenge] })
    return list
  }, [])
  return groups.length ? groups.map((group) => {
    const item = itemOf(session, group.itemId)
    const respondent = participantOf(session, fieldText(item ?? {}, 'author_id'))
    const reply = itemReply(session, group.itemId, respondent)
    return (
      <div key={group.itemId} className="inline-vote-exchange">
        {group.challenges.map(({ row: challenge, index }) => {
          const version = fieldNumber(challenge, 'item_version', 1)
          return <TimelineSpeaker key={fieldText(challenge, 'id') || String(index)} participant={participantOf(session, fieldText(challenge, 'author_id'))} participants={participants} label="质疑">
            <Text size="callout" tone="text">{fieldText(challenge, 'point')}</Text>
            {fieldText(challenge, 'basis') ? <Text size="footnote" tone="secondary">依据：{fieldText(challenge, 'basis')}</Text> : null}
            <Text size="footnote" tone="tertiary" lines={2}>针对 {session.protocol === 2 ? `v${version}` : ''}：{itemTextAtVersion(session, group.itemId, session.protocol === 2 ? version : undefined)}</Text>
          </TimelineSpeaker>
        })}
        {reply ? <TimelineSpeaker participant={respondent} participants={participants} side="right" label={'回复' + (replyDisposition(reply) ? ' · ' + replyDisposition(reply) : '')}>
          {reply.unanswered === true ? <Text size="callout" tone={replyDisposition(reply) === '未澄清' ? 'attention' : 'secondary'}>{replyDisposition(reply) || '未回复'}</Text> : null}
          {fieldText(reply, 'first') ? <Text size="callout" tone="text">{fieldText(reply, 'first')}</Text> : null}
          {fieldText(reply, 'second') ? <Text size="callout" tone="text">{fieldText(reply, 'second')}</Text> : null}
          {replyDisposition(reply) ? <Text size="footnote" tone={replyDisposition(reply) === '未澄清' ? 'attention' : 'tertiary'}>处置：{replyDisposition(reply)}{replyDisposition(reply) === '未澄清' && unclarifiedItemLabel(session, group.itemId) === '未澄清 · 次轮仍为有效候选' ? ' · 次轮仍为有效候选' : ''}</Text> : null}
        </TimelineSpeaker> : null}
      </div>
    )
  }) : <Text size="footnote" tone="tertiary" className="inline-vote-history-empty">{session.phase === 'challenge' ? '暂未收到质疑。' : '本轮没有质疑。'}</Text>
}

function VotingHistory({ session, participants }: { session: VotingSession; participants: Map<string, Bot> }) {
  const reached = (phase: VotingSession['phase']) => phaseIndex(session.phase) >= phaseIndex(phase)
  const live = !voteEnded(session.status)
  if (isPrivateVotingPhase(session.phase)) return <div className="inline-vote-history"><PrivateVotingNotice phase={session.phase} compact /></div>
  const challengeCount = session.challenges.length
  const replyCount = session.replies.filter((row) => fieldText(row, 'item_id') && row.unanswered !== true).length
  const campaignCount = session.campaigns.length
  return (
    <div className="inline-vote-history">
      <VoteRound session={session} round="1" participants={participants} />

      {reached('challenge') ? (
        <HistoryHeading
          title="质疑与回复"
          detail={`${challengeCount} 项质疑 · ${replyCount} 条回复`}
          icon="bubble.left.and.bubble.right"
        />
      ) : null}
      {reached('challenge') ? <ChallengeThreads session={session} participants={participants} /> : null}
      {reached('revision') ? <VotingRevisions session={session} compact /> : null}

      {reached('campaign') ? (
        <HistoryHeading
          title="拉票"
          detail={`${campaignCount} 条补充陈述`}
          icon="speaker.wave.2"
        />
      ) : null}
      {reached('campaign') && session.campaigns.length ? session.campaigns.map((row, index) => (
        <TimelineSpeaker key={fieldText(row, 'id') || String(index)} participant={participantOf(session, fieldText(row, 'author_id'))} participants={participants} label="拉票">
          <Text size="callout" tone="text" lines={3}>{fieldText(row, 'first', 'point', 'text', 'second')}</Text>
          {fieldText(row, 'second') ? <Text size="footnote" tone="secondary">{fieldText(row, 'second')}</Text> : null}
        </TimelineSpeaker>
      )) : null}
      {reached('campaign') && !session.campaigns.length && !live ? <Text size="footnote" tone="tertiary" className="inline-vote-history-empty">本轮没有形成补充陈述。</Text> : null}

      {reached('ballot_2') ? <VoteRound session={session} round="2" participants={participants} /> : null}
      <VotingIssues session={session} />
    </div>
  )
}

function ResultItem({ session, itemId, outcome }: { session: VotingSession; itemId: string; outcome: ResultOutcome }) {
  return (
    <article className={`inline-vote-result-item${outcome?.tone === 'consensus' ? ' consensus' : ''}`}>
      <div className="inline-vote-result-message">
        <Text size="callout" tone="text" lines={2} className="inline-vote-result-copy"><span className="inline-vote-item-number inline-vote-result-item-number">#{itemOrdinal(session, itemId)}</span>{itemText(session, itemId)}</Text>
      </div>
      <span className={`inline-vote-outcome ${outcome.tone}`} title={outcome.label}>{outcome.shortLabel}</span>
    </article>
  )
}

function ResultOverview({ session, result, participants, compact = false }: { session: VotingSession; result: VotingRecord; participants: Map<string, Bot>; compact?: boolean }) {
  const entries = RESULT_GROUPS.flatMap((group) => resultIds(result, group.key).map((id) => ({ id, outcome: group })))
  const unique = entries.filter((entry, index) => entries.findIndex((candidate) => candidate.id === entry.id) === index)
  if (compact) {
    return unique.length ? (
      <div className="inline-vote-compact-results">
        {unique.map((entry, index) => {
          const participant = participantOf(session, fieldText(itemOf(session, entry.id) ?? {}, 'author_id'))
          const member = participant ? memberFor(participants, participant) : null
          return (
            <div key={entry.id} className={`inline-vote-compact-result ${entry.outcome.tone}`} title={itemText(session, entry.id)}>
              <span className="inline-vote-compact-index">{index + 1}.</span>
              <Text size="footnote" tone="text" truncate className="inline-vote-compact-copy">{itemText(session, entry.id)}</Text>
              <span className="inline-vote-compact-author">
                {member ? <BotAvatar bot={member} size={14} animated={false} /> : null}
                <span>{participant?.name || '模型'}</span>
              </span>
              <span className={`inline-vote-outcome ${entry.outcome.tone}`} aria-label={entry.outcome.label}>{entry.outcome.shortLabel}</span>
            </div>
          )
        })}
      </div>
    ) : <Text size="footnote" tone="tertiary" className="inline-vote-result-none">投票没有形成可用结论。</Text>
  }
  const groups = unique.reduce<Array<{ authorId: string; entries: typeof unique }>>((list, entry) => {
    const authorId = fieldText(itemOf(session, entry.id) ?? {}, 'author_id')
    const found = list.find((candidate) => candidate.authorId === authorId)
    if (found) found.entries.push(entry)
    else list.push({ authorId, entries: [entry] })
    return list
  }, [])
  return (
    <div className="inline-vote-result-overview">
      {groups.length ? groups.map((author) => (
        <div key={author.authorId} className="inline-vote-result-author-group">
          <AuthorHeader participant={participantOf(session, author.authorId)} participants={participants} />
          {author.entries.map((entry) => <ResultItem key={entry.id} session={session} itemId={entry.id} outcome={entry.outcome} />)}
        </div>
      )) : <Text size="footnote" tone="tertiary" className="inline-vote-result-none">本次投票没有形成最终条目。</Text>}
    </div>
  )
}

type SeenVote = { key: string; title: string; lines: string[] }

/** In the transcript every participant keeps their place as the vote advances. */
function InlineVoteProgress({ session, participants, loading, error, result }: {
  session: VotingSession; participants: Map<string, Bot>; loading: boolean; error: string
  result: ReactNode
}) {
  const [seen, setSeen] = useState<SeenVote | null>(null)
  const detailId = useId()
  const { expected, submitted } = session.progress
  const finished = session.status === 'complete'
  const waiting = session.status === 'awaiting_human'
  const stopped = session.status === 'stopped'
  const privatePhase = isPrivateVotingPhase(session.phase)
  const voting = session.phase.startsWith('ballot')
  const stage = voteStage(session)
  const title = finished ? '最终结果' : stageTitle(session)
  const step = session.phase + '/' + (session.stage.report_id || '')
  const summary = stageSummary(session)
  const count = privatePhase || (!waiting && expected <= 0) ? ''
    : waiting ? submitted + ' 票同意' : submitted + '/' + expected + (voting ? ' 已投票' : ' 已提交')
  const pending = loading || (!!error && !Object.keys(session.activity).length && !finished)
  const rows = privatePhase ? [] : session.participants.map((p) => ({ p, actor: actorProgress(session, p.id) }))
  const failed = rows.filter(({ actor }) => actor.state === 'failed').length
  const outcome = session.result
  const total = outcome ? RESULT_GROUPS.reduce((n, group) => n + resultIds(outcome, group.key).length, 0) : 0
  const stages = voteStages(session)

  return <>
    <section className="vote-activity inline-vote-progress" aria-label={finished ? '投票结果' : '模型动态'} data-paused={!!error || waiting || loading || stopped}>
      <div className="vote-activity-top">
        <div className="vote-activity-title" role="status" aria-atomic="true">
          <Text size="caption" weight="semibold">{title}</Text>
          {!finished && count ? <Text size="caption" tone="secondary" tabular truncate>{count}</Text> : null}
        </div>
        {error ? <Text size="caption" tone="attention">上次进度</Text> :
          finished ? !loading && <Text size="caption" tone="secondary" truncate tabular>{summary}</Text> :
          <StageTime deadline={session.deadline} />}
      </div>
      <div className="inline-vote-stage-track" aria-label="投票阶段" role="list">
        {stages.map(([key, label], i) => <span role="listitem" key={key} title={label} aria-label={label}
          aria-current={!finished && i === stage ? 'step' : undefined} data-done={finished || i < stage} />)}
      </div>
      <div className="inline-vote-content" data-size={finished && session.result ? Math.max(1, Math.min(4, total)) : 4}>
        {finished ? result : privatePhase ? <PrivateVotingNotice phase={session.phase} compact /> : <>
          <div className="vote-actors">
            {rows.map(({ p, actor }) => {
              const key = step + '/' + p.id
              const lines = pending ? undefined : actor.lines
              const preview = !pending && (actor.summary || lines?.[0])
              const paused = pending || !!(error && actor.motion)
              const label = paused ? (loading ? '同步中' : '等待同步') : actor.label
              const motion = paused ? '' : actor.motion
              const icon = paused ? 'clock' : actor.icon
              return (
                <div className="vote-actor inline-vote-actor" key={p.id} data-state={paused ? 'queued' : actor.state}>
                  <span className="vote-person" title={p.name + ' · ' + p.model_id}>
                    <ModelMark participant={p} participants={participants} />
                    <Text size="caption" weight="medium" truncate>{p.name}</Text>
                  </span>
                  <span className="vote-action-icon" data-motion={motion} aria-hidden="true">
                    {motion === 'vote' ? <span className="inline-vote-bars"><i /><i /><i /></span> : <Icon name={icon} size={13} />}
                  </span>
                  <span className="inline-vote-action" title={actor.summary || label} data-preview={!!preview && actor.state === 'completed'}>
                    <Text size="caption" truncate className="inline-vote-action-label">{label}</Text>
                    {preview && <Text size="caption" tone="secondary" truncate className="vote-preview" title={preview}>{preview}</Text>}
                  </span>
                  {lines?.length ? <button type="button" className="inline-vote-reveal"
                    aria-expanded={seen?.key === key} aria-controls={seen?.key === key ? detailId : undefined}
                    aria-label={p.name + ' · ' + label + ' · ' + (seen?.key === key ? '收起' : '展开')}
                    onClick={() => setSeen(seen?.key === key ? null : { key, title: p.name + ' · ' + title, lines })}>
                    <Icon name="chevron.down" size={10} className="vote-chevron" />
                  </button> : null}
                </div>
              )
            })}
          </div>
          <div className="inline-vote-foot">
            {failed > 0 && <Text size="caption" tone="danger">{failed} 失败</Text>}
            {error || pending ? <Text size="caption" tone={error ? 'attention' : 'secondary'} truncate>{error || '正在同步投票进度'}</Text> :
              stopped ? <Text size="caption" tone="secondary" truncate>已保留提交记录，未生成最终结果</Text> :
              voting && submitted > 0 ? <LiveCounts session={session} /> :
              <Text size="caption" tone="secondary" truncate title={summary}>{summary}</Text>}
          </div>
        </>}
      </div>
    </section>
    {seen && <div id={detailId} className="inline-vote-reading">
      <HStack justify="space-between">
        <Text size="caption" weight="medium" truncate>{seen.title}</Text>
        <button type="button" className="inline-vote-icon-button" aria-label="收起模型内容" onClick={() => setSeen(null)}>
          <Icon name="xmark" size={11} />
        </button>
      </HStack>
      <div className="vote-lines">{seen.lines.map((line, i) => <Text size="caption" key={i} className="selectable">{line}</Text>)}</div>
    </div>}
  </>
}

export function InlineVotingRow({ initial, group }: { initial: VotingSession; group: Bot }) {
  const store = useStore()
  const { session: snapshot, loading, error } = useVotingSession(initial.id)
  const session = snapshot ?? initial
  const [expanded, setExpanded] = useState(false)
  const [open, setOpen] = useState(false)
  const participants = useMemo(() => new Map([...store.bots.values()].map((bot) => [bot.id, bot])), [store.bots])
  const result = session.result
  const live = !voteEnded(session.status)
  const showHistory = expanded
  const shortTopic = session.status === 'complete' && !showHistory
  const topicCharacters = shortTopic ? Array.from(session.topic) : []
  const topic = topicCharacters.length > COLLAPSED_TOPIC_LIMIT
    ? topicCharacters.slice(0, COLLAPSED_TOPIC_LIMIT - 1).join('').trimEnd() + '…'
    : session.topic
  const statusLabel = STATUS_LABELS[session.status]
  const resultSummary = result
    ? `${resultIds(result, 'consensus').length} 项共识 · ${resultIds(result, 'common_priority').length} 项优先 · ${resultIds(result, 'fallback').length} 项兜底`
    : ''
  const initiator = participantOf(session, session.initiator_bot_id || '')
  return (
    <div className="chat-row inline-vote-row">
      <article className="inline-vote-card inline-vote-result-card" aria-label={`四模型评审：${session.topic}`}>
        <header className="inline-vote-header inline-vote-result-header">
          <HStack gap={7} className="inline-vote-meta" title={startedAt(session.created_at)}>
            <span className="inline-vote-kicker-mark"><Icon name="chart.bar" size={12} /></span>
            <Text size="caption" weight="semibold" tone="secondary" className="inline-vote-label">{initiator ? 'Bot 发起投票' : '四模型评审'}</Text>
            <span className={`inline-vote-live-dot ${error ? '' : session.status}`} aria-hidden />
            <Text size="footnote" tone="tertiary">{error ? '同步中断' : statusLabel}</Text>
            {startedAt(session.created_at) ? <Text size="footnote" tone="tertiary" className="inline-vote-timestamp">· {startedAt(session.created_at)}</Text> : null}
          </HStack>
          <HStack gap={10} align="flex-start" className="inline-vote-title-row inline-vote-result-title-row">
            <VStack gap={3} grow>
              <Text as="h3" size="title3" weight="semibold" tone="text" className="inline-vote-topic"
                lines={shortTopic ? 2 : undefined} title={shortTopic ? session.topic : undefined}>{topic}</Text>
              {initiator && <Text size="footnote" tone="secondary">由 {initiator.name} 发起</Text>}
            </VStack>
          </HStack>
          <HStack gap={4} align="center" className="inline-vote-header-actions inline-vote-result-actions">
            <StopVoteButton session={session} compact />
            {session.status === 'awaiting_human' ? <Button kind="secondary" onClick={() => setOpen(true)}>人工裁定</Button> :
              <button type="button" className="inline-vote-icon-button" aria-label="查看投票详情" title="查看投票详情" onClick={() => setOpen(true)}>
                <Icon name="arrow.up.right.square" size={14} />
              </button>}
            <button type="button" className="inline-vote-icon-button" aria-expanded={expanded} aria-label={expanded ? '收起投票历史' : '展开投票历史'} title={expanded ? '收起' : '展开'} onClick={() => setExpanded((value) => !value)}>
              <Icon name={expanded ? 'chevron.up' : 'chevron.down'} size={12} />
            </button>
          </HStack>
        </header>
        {(live || session.status === 'stopped' || showHistory || result || loading || error) ? (
          <div className="inline-vote-body inline-vote-result-body">
            {(live || !showHistory || !snapshot) && <InlineVoteProgress
              session={session} participants={participants} loading={loading} error={error}
              result={result ? <ResultOverview session={session} result={result} participants={participants} compact /> :
                <div className="inline-vote-result-loading">{loading && <Spinner size={14} />}<Text size="caption" tone="secondary">{error || '正在读取投票结果…'}</Text></div>}
            />}
            {snapshot && showHistory ? (
              <div className="inline-vote-expanded-history">
                <VotingHistory session={session} participants={participants} />
                {result ? (
                  <>
                    <HistoryHeading title="最终裁定" detail={resultSummary} icon="checkmark.seal" />
                    <ResultOverview session={session} result={result} participants={participants} />
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {!live && <footer className="inline-vote-end"><Text size="footnote" tone="tertiary">投票结束</Text></footer>}
        <Sheet open={open} onClose={() => setOpen(false)} width={760} height={780}>
          {isGroup(group) ? <VotingView group={group} initialSessionId={session.id} /> : null}
        </Sheet>
      </article>
    </div>
  )
}
