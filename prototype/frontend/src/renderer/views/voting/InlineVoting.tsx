import { useEffect, useMemo, useState, type ReactNode } from 'react'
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
  phaseIndex,
  VOTING_PHASE_LABELS,
  type VotingParticipant,
  type VotingRecord,
  type VotingSession,
} from '@shared/voting'
import { AuthorLabel } from '../chat/ChatRows'
import { VotingView } from './VotingView'
import './voting.css'

const SHOW_FULL_TICKET = false

const RESULT_GROUPS = [
  { key: 'consensus', label: '共识', shortLabel: '共识', tone: 'consensus' },
  { key: 'common_priority', label: '共同优先项', shortLabel: '优先', tone: 'common' },
  { key: 'fallback', label: '兜底方案', shortLabel: '兜底', tone: 'fallback' },
] as const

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

const resultItemOf = (result: VotingRecord, itemId: string) => {
  const rows = Array.isArray(result.items) ? result.items : []
  return rows.flatMap((row) => {
    const record = asRecord(row)
    return fieldText(record, 'item_id') === itemId ? [record] : []
  })[0] ?? {}
}

const startedAt = (value?: string) => {
  if (!value) return ''
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(at)
}

function memberFor(participants: Map<string, Bot>, participant: VotingParticipant) {
  return participants.get(participant.id)
    ?? [...participants.values()].find((bot) => bot.id.endsWith(participant.id) || bot.id.endsWith(`:${participant.id}`))
    ?? null
}

function ModelMark({ participant, participants, size = 20 }: { participant?: VotingParticipant; participants: Map<string, Bot>; size?: number }) {
  if (!participant) return <span className="inline-vote-model-placeholder" aria-hidden />
  const member = memberFor(participants, participant)
  return member
    ? <BotAvatar bot={member} size={size} animated={false} />
    : <span className="inline-vote-model-placeholder" aria-hidden>{participant.name.slice(0, 1)}</span>
}

function roundStats(session: VotingSession, result: VotingRecord | null, itemId: string, round: '1' | '2') {
  const fromResult = asRecord(asRecord(resultItemOf(result ?? {}, itemId).rounds)[round])
  if (Object.keys(fromResult).length) return fromResult
  return asRecord(asRecord(session.rounds[round]?.counts)[itemId])
}

function voteCount(session: VotingSession, result: VotingRecord | null, itemId: string, round: '1' | '2') {
  return fieldNumber(roundStats(session, result, itemId, round), 'total')
}

function firstRoundConsensus(session: VotingSession, result: VotingRecord | null, itemId: string) {
  const item = itemOf(session, itemId)
  return roundStats(session, result, itemId, '1').consensus === true
    || (fieldText(item ?? {}, 'state') === 'locked' && fieldNumber(item ?? {}, 'locked_round') === 1)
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
  const challengedReplies = session.replies.filter((row) => fieldText(row, 'item_id') === itemId && fieldText(row, 'author_id') === respondent?.id)
  const reply = challengedReplies.find((row) => row.unanswered !== true)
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
          {challenges.map((challenge, index) => {
            const challenger = participantOf(session, fieldText(challenge, 'author_id'))
            return (
              <div key={fieldText(challenge, 'id') || String(index)} className="inline-vote-thread">
                <ThreadMessage participant={challenger} participants={participants} side="left" label="质疑">
                  <Text size="callout" tone="text">{fieldText(challenge, 'point')}</Text>
                  {fieldText(challenge, 'basis') ? <Text size="footnote" tone="secondary">依据：{fieldText(challenge, 'basis')}</Text> : null}
                </ThreadMessage>
              </div>
            )
          })}
          {reply ? <ThreadMessage participant={respondent} participants={participants} side="right" label="回复">
            {fieldText(reply, 'first') ? <Text size="callout" tone="text">{fieldText(reply, 'first')}</Text> : null}
            {fieldText(reply, 'second') ? <Text size="callout" tone="text">{fieldText(reply, 'second')}</Text> : null}
          </ThreadMessage> : null}
        </div>
      ) : null}
    </span>
  )
}

function supportersFor(session: VotingSession, itemId: string, round: '1' | '2') {
  const ballots = asRecord(asRecord(session.rounds[round]).ballots)
  return session.participants.filter((participant) => {
    const ballot = asRecord(ballots[participant.id])
    const external = Array.isArray(ballot.external_votes) ? ballot.external_votes : []
    return fieldText(ballot, 'self_vote') === itemId || external.includes(itemId)
  })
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
  return fieldText(original, 'point', 'first', 'text', 'second')
}

function reportDecisionLabel(report: VotingRecord) {
  const status = fieldText(report, 'status')
  if (status === 'awaiting_human') return '等待人工裁定'
  if (status === 'cleared') return '已裁定无违规'
  if (status === 'violation') return '已裁定违规'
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

function ItemActivity({ session, result = null, itemId, participants, outcome = null, round: roundOverride = null }: { session: VotingSession; result?: VotingRecord | null; itemId: string; participants: Map<string, Bot>; outcome?: ResultOutcome | null; round?: '1' | '2' | null }) {
  const challenges = session.challenges.filter((row) => fieldText(row, 'item_id') === itemId)
  const reports = reportsForItem(session, itemId)
  const firstTotal = voteCount(session, result, itemId, '1')
  const secondTotal = voteCount(session, result, itemId, '2')
  const round: '1' | '2' = roundOverride ?? (secondTotal > 0 ? '2' : '1')
  const supportTotal = round === '2' ? secondTotal : firstTotal
  const supporters = supportersFor(session, itemId, round)
  const hasActions = Boolean(supportTotal || challenges.length || reports.length)
  if (!outcome && !hasActions) return null
  return (
    <div className="inline-vote-item-activity">
      {hasActions ? (
        <div className="inline-vote-item-actions">
          {supportTotal ? (
            <div className="inline-vote-support" title={`${supportTotal} 支持`} aria-label={`${supportTotal} 支持`}>
              <span className="inline-vote-support-avatars" aria-hidden>
                {supporters.slice(0, 3).map((participant) => <ModelMark key={participant.id} participant={participant} participants={participants} size={16} />)}
              </span>
              <Icon name="hand.thumbsup.fill" size={14} color="var(--tertiary)" className="inline-vote-signal-compact-icon" />
              <span className="inline-vote-support-count inline-vote-signal-count">{supportTotal}</span>
              <span className="inline-vote-signal-label">支持</span>
            </div>
          ) : null}
          {challenges.length ? <ChallengeDiscussion session={session} itemId={itemId} participants={participants} count={challenges.length} /> : null}
          {reports.length ? <ReportDiscussion session={session} itemId={itemId} participants={participants} /> : null}
        </div>
      ) : null}
      {outcome ? (
        <span className={`inline-vote-outcome ${outcome.tone}`} title={outcome.label} aria-label={outcome.label}>
          <span className="inline-vote-outcome-dot" aria-hidden />
          <span>{outcome.shortLabel}</span>
        </span>
      ) : null}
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

function HistoryHeading({ title, detail, icon = 'ellipsis.circle' }: { title: string; detail?: string; icon?: string }) {
  return (
    <div className="inline-vote-history-heading">
      <span />
      <span className="inline-vote-stage-title">
        <Icon name={icon} size={11} color="var(--tertiary)" />
        <Text size="footnote" weight="semibold" tone="secondary">{title}</Text>
      </span>
      {detail ? <Text size="footnote" tone="tertiary">{detail}</Text> : null}
      <span />
    </div>
  )
}

function VoteRound({ session, round, participants, closed }: { session: VotingSession; round: '1' | '2'; participants: Map<string, Bot>; closed: boolean }) {
  const data = asRecord(session.rounds[round])
  const people = fieldNumber(data, 'actual_voter_count')
  const declarations = asRecord(data.declarations)
  const ballots = asRecord(data.ballots)
  const counts = asRecord(data.counts)
  const locked = Object.values(counts).filter((entry) => asRecord(entry).consensus === true).length
  const abstained = Object.entries(declarations).flatMap(([id, participate]) => participate === false ? [participantOf(session, id)?.name || id.slice(-6)] : [])
  const detail = closed
    ? [`${people} 人参与`, locked ? `${locked} 项达成共识` : '', abstained.length ? `${abstained.join('、')} 弃权` : ''].filter(Boolean).join(' · ')
    : `等待投票完成 · ${people}/${session.progress.expected} 已投票`
  const reference = (itemId: string) => (
    <span key={itemId} className="inline-vote-ballot-ref" title={itemText(session, itemId)} aria-label={`第 ${itemOrdinal(session, itemId)} 项：${itemText(session, itemId)}`}>
      #{itemOrdinal(session, itemId)}
    </span>
  )
  const supplements = round === '2' ? [
    ...session.campaigns.flatMap((row) => {
      const itemId = fieldText(row, 'item_id')
      const participant = participantOf(session, fieldText(row, 'author_id'))
      if (!itemId) return []
      return [{ id: fieldText(row, 'id'), kind: '拉票', icon: 'speaker.wave.2', itemId, participant, text: [fieldText(row, 'first'), fieldText(row, 'second')].filter(Boolean).join(' ') }]
    }),
    ...session.replies.flatMap((row) => {
      const itemId = fieldText(row, 'item_id')
      if (!itemId || row.unanswered === true) return []
      return [{ id: fieldText(row, 'id'), kind: '回复', icon: 'bubble.left.fill', itemId, participant: participantOf(session, fieldText(row, 'author_id')), text: [fieldText(row, 'first'), fieldText(row, 'second')].filter(Boolean).join(' ') }]
    }),
  ].filter((row) => row.itemId && row.text) : []
  return (
    <section className={`inline-vote-vote-round round-${round}`}>
      <header className="inline-vote-vote-round-head">
        <span className="inline-vote-round-number">{round}</span>
        <Text size="footnote" weight="semibold" tone="secondary">{round === '1' ? '首轮投票' : '次轮投票'}</Text>
        <span className="inline-vote-spacer" />
        <Text size="footnote" tone="tertiary">{detail}</Text>
      </header>
      {closed ? (
        <div className="inline-vote-ballot-table" role="table" aria-label={round === '1' ? '首轮投票明细' : '次轮投票明细'}>
          <div className="inline-vote-ballot-table-head" role="row">
            <span role="columnheader">模型</span>
            <span role="columnheader">自投</span>
            <span role="columnheader">外投</span>
          </div>
          {session.participants.map((participant) => {
            const ballot = asRecord(ballots[participant.id])
            const hasBallot = Object.keys(ballot).length > 0
            const selfId = fieldText(ballot, 'self_vote')
            const external = Array.isArray(ballot.external_votes) ? ballot.external_votes.filter((id): id is string => typeof id === 'string') : []
            const declaration = declarations[participant.id]
            return (
              <div key={participant.id} className="inline-vote-ballot-row" role="row">
                <span className="inline-vote-ballot-voter" role="cell">
                  <ModelMark participant={participant} participants={participants} size={18} />
                  <Text size="footnote" weight="semibold" tone="text" truncate>{participant.name}</Text>
                </span>
                <span className="inline-vote-ballot-cell" role="cell">
                  {hasBallot && selfId ? reference(selfId) : <Text size="footnote" tone="tertiary">{declaration === false ? '弃权' : !hasBallot && declaration === true ? '未提交' : '无'}</Text>}
                </span>
                <span className="inline-vote-ballot-cell inline-vote-external-votes" role="cell">
                  {hasBallot && external.length ? external.map(reference) : <Text size="footnote" tone="tertiary">{declaration === false ? '弃权' : hasBallot ? '无' : '未参与'}</Text>}
                </span>
              </div>
            )
          })}
        </div>
      ) : null}
      {supplements.length ? (
        <div className="inline-vote-round-supplements" aria-label="次轮投票补充材料">
          <Text size="footnote" tone="tertiary">补充</Text>
          {supplements.map((row, index) => {
            const label = `${row.participant?.name || '模型'}${row.kind}#${itemOrdinal(session, row.itemId)}`
            return (
              <span key={`${row.id || row.kind}-${index}`} className={`inline-vote-round-supplement ${row.kind === '拉票' ? 'campaign' : 'reply'}`} title={`${label}：${row.text}`} aria-label={`${label}：${row.text}`}>
                <Icon name={row.icon} size={10} color="var(--tertiary)" />
                <span>{label}</span>
              </span>
            )
          })}
        </div>
      ) : null}
      {closed ? <Text size="footnote" tone="tertiary" className="inline-vote-ballot-note">编号对应首轮陈述，悬停可查看原文。</Text> : null}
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
    const reply = session.replies.find((row) => fieldText(row, 'item_id') === group.itemId
      && fieldText(row, 'author_id') === respondent?.id && row.unanswered !== true)
    return (
      <div key={group.itemId} className="inline-vote-exchange">
        {group.challenges.map(({ row: challenge, index }) => (
          <TimelineSpeaker key={fieldText(challenge, 'id') || String(index)} participant={participantOf(session, fieldText(challenge, 'author_id'))} participants={participants} label="质疑">
            <Text size="callout" tone="text">{fieldText(challenge, 'point')}</Text>
            {fieldText(challenge, 'basis') ? <Text size="footnote" tone="secondary">依据：{fieldText(challenge, 'basis')}</Text> : null}
            <Text size="footnote" tone="tertiary" lines={2}>针对：{fieldText(item ?? {}, 'text')}</Text>
          </TimelineSpeaker>
        ))}
        {reply ? <TimelineSpeaker participant={respondent} participants={participants} side="right" label="回复">
          {fieldText(reply, 'first') ? <Text size="callout" tone="text">{fieldText(reply, 'first')}</Text> : null}
          {fieldText(reply, 'second') ? <Text size="callout" tone="text">{fieldText(reply, 'second')}</Text> : null}
        </TimelineSpeaker> : null}
      </div>
    )
  }) : <Text size="footnote" tone="tertiary" className="inline-vote-history-empty">本轮没有质疑。</Text>
}

function liveNextStep(phase: VotingSession['phase']) {
  if (phase === 'submission') return '首次参与声明'
  if (phase === 'abstention_1') return '首轮投票'
  if (phase === 'ballot_1') return '质疑与回应'
  if (phase === 'challenge') return '质疑审核'
  if (phase === 'challenge_review') return '公开回复'
  if (phase === 'reply') return '回复审核'
  if (phase === 'reply_review') return '补充陈述'
  if (phase === 'campaign') return '竞选审核'
  if (phase === 'campaign_review') return '次轮参与声明'
  if (phase === 'abstention_2') return '次轮投票'
  if (phase === 'ballot_2') return '汇总结果'
  return '已完成'
}

function liveModelState(session: VotingSession, participant: VotingParticipant, report: VotingRecord) {
  const phase = session.phase
  if (session.status === 'awaiting_human') {
    if (fieldText(report, 'reporter_id') === participant.id) return ['已发起举报', '等待你裁定']
    if (fieldText(report, 'accused_id') === participant.id) return ['等待举报裁定', '继续后续阶段']
    return ['举报表决已完成', '等待你裁定']
  }
  const next = liveNextStep(phase)
  const stage = session.stage
  const tracked = session.status === 'running'
    && stage.phase === phase
    && stage.mode === session.mode
    && stage.actors.length > 0
  if (tracked && stage.completed.includes(participant.id)) return ['本阶段已完成', next]
  if (tracked && fieldNumber(stage.failures, participant.id) >= 2) return ['本阶段未完成', next]
  if (tracked && !stage.actors.includes(participant.id)) return ['等待其他模型', next]
  if (phase === 'submission') return ['正在整理结论', next]
  if (phase === 'abstention_1') return ['确认是否参与', next]
  if (phase === 'ballot_1') return ['正在独立投票', next]
  if (phase === 'challenge') return ['判断是否质疑', next]
  if (phase === 'challenge_review') return ['检查质疑内容', next]
  if (phase === 'reply') {
    const challenged = session.challenges.some((row) => fieldText(itemOf(session, fieldText(row, 'item_id')) ?? {}, 'author_id') === participant.id)
    return challenged ? ['正在回应质疑', next] : ['等待回应完成', next]
  }
  if (phase === 'reply_review') return ['检查回复内容', next]
  if (phase === 'campaign') return ['准备补充陈述', next]
  if (phase === 'campaign_review') return ['检查补充内容', next]
  if (phase === 'abstention_2') return ['确认是否继续参与', next]
  if (phase === 'ballot_2') return ['正在进行最终投票', next]
  return ['正在处理', next]
}

function LiveModelStates({ session, participants }: { session: VotingSession; participants: Map<string, Bot> }) {
  const report = session.reports.find((row) => fieldText(row, 'id') === session.pending_report_id) ?? {}
  return (
    <section className="inline-vote-live-board" aria-live="polite">
      <HStack gap={6} align="center">
        <span className="inline-vote-thinking-dots"><i /><i /><i /></span>
        <Text size="footnote" weight="semibold" tone="secondary">模型动态</Text>
        <span className="inline-vote-spacer" />
        <Text size="footnote" tone="tertiary" tabular>{session.progress.submitted}/{session.progress.expected}</Text>
      </HStack>
      <div className="inline-vote-live-grid">
        {session.participants.map((participant) => {
          const [action, next] = liveModelState(session, participant, report)
          const stage = session.stage
          const failed = session.status === 'running' && fieldNumber(stage.failures, participant.id) >= 2
          const complete = session.status === 'running' && stage.completed.includes(participant.id)
          return (
            <div key={participant.id} className={`inline-vote-live-model${complete ? ' complete' : failed ? ' failed' : ''}`}>
              <ModelMark participant={participant} participants={participants} size={18} />
              <VStack gap={1} grow>
                <Text size="footnote" weight="semibold" tone="text">{participant.name}</Text>
                <Text size="footnote" tone="secondary">{action}</Text>
                <Text size="footnote" tone="tertiary">接下来 · {next}</Text>
              </VStack>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function VotingHistory({ session, participants, result = null }: { session: VotingSession; participants: Map<string, Bot>; result?: VotingRecord | null }) {
  const current = phaseIndex(session.phase)
  const reached = (phase: number) => session.status === 'complete' || current >= phase
  const live = session.status !== 'complete'
  const submitting = session.phase === 'submission' && session.status === 'running'
  const challengeCount = session.challenges.length
  const replyCount = session.replies.filter((row) => fieldText(row, 'item_id') && row.unanswered !== true).length
  const campaignCount = session.campaigns.length
  return (
    <div className="inline-vote-history">
      {live ? <LiveModelStates session={session} participants={participants} /> : null}

      {reached(0) ? (
        <HistoryHeading
          title="首轮陈述"
          detail={live && submitting ? `${session.progress.submitted}/${session.progress.expected} 位模型已提交` : `${session.participants.length} 位模型 · ${session.items.length} 项结论`}
          icon="text.bubble"
        />
      ) : null}
      {session.participants.map((participant) => {
        const items = session.items.filter((item) => fieldText(item, 'author_id') === participant.id)
        if (!items.length && !submitting) return null
        return (
          <div key={participant.id} className="inline-vote-model-stream">
            <AuthorHeader participant={participant} participants={participants} />
            {items.map((item) => {
              const itemId = fieldText(item, 'id')
              return (
                <div key={itemId} className={`inline-vote-history-item${firstRoundConsensus(session, result, itemId) ? ' consensus' : ''}`}>
                  <TimelineSpeaker participant={participant} participants={participants} showAuthor={false}>
                    <Text size="callout" tone="text" lines={2}><span className="inline-vote-item-number">#{itemOrdinal(session, itemId)}</span>{fieldText(item, 'text', 'content', 'summary', 'proposal')}</Text>
                  </TimelineSpeaker>
                  <ItemActivity session={session} result={result} itemId={itemId} participants={participants} round="1" />
                </div>
              )
            })}
            {submitting && items.length === 0 ? (
              <div key={`${participant.id}-reserved`} className="inline-vote-history-item">
                <TimelineSpeaker participant={participant} participants={participants} showAuthor={false} className="reserved">
                  <span className="inline-vote-reserved-lines"><i /><i /></span>
                </TimelineSpeaker>
              </div>
            ) : null}
          </div>
        )
      })}
      {!session.items.length && !submitting ? <div className="inline-vote-progress-line"><span className="inline-vote-thinking-dots"><i /><i /><i /></span><Text size="footnote" tone="tertiary">模型正在独立整理结论</Text></div> : null}

      {reached(2) ? <VoteRound session={session} round="1" participants={participants} closed={session.status === 'complete' || current >= 3} /> : null}

      {reached(3) ? (
        <HistoryHeading
          title="质疑与回复"
          detail={`${challengeCount} 项质疑 · ${replyCount} 条回复`}
          icon="bubble.left.and.bubble.right"
        />
      ) : null}
      {reached(3) ? <ChallengeThreads session={session} participants={participants} /> : null}
      {current === 3 ? <div className="inline-vote-progress-line"><span className="inline-vote-thinking-dots"><i /><i /><i /></span><Text size="footnote" tone="tertiary">模型正在判断是否发起质疑 · {session.progress.submitted}/{session.progress.expected}</Text></div> : null}
      {current === 5 ? <div className="inline-vote-progress-line"><span className="inline-vote-thinking-dots"><i /><i /><i /></span><Text size="footnote" tone="tertiary">条目作者正在回复质疑 · {session.progress.submitted}/{session.progress.expected}</Text></div> : null}

      {reached(7) ? (
        <HistoryHeading
          title="补充陈述与拉票"
          detail={`${campaignCount} 条补充陈述`}
          icon="speaker.wave.2"
        />
      ) : null}
      {reached(7) && session.campaigns.length ? session.campaigns.map((row, index) => (
        <TimelineSpeaker key={fieldText(row, 'id') || String(index)} participant={participantOf(session, fieldText(row, 'author_id'))} participants={participants} label="拉票">
          <Text size="callout" tone="text" lines={3}>{fieldText(row, 'first', 'point', 'text', 'second')}</Text>
          {fieldText(row, 'second') ? <Text size="footnote" tone="secondary">{fieldText(row, 'second')}</Text> : null}
        </TimelineSpeaker>
      )) : null}
      {reached(7) && !session.campaigns.length && !live ? <Text size="footnote" tone="tertiary" className="inline-vote-history-empty">本轮没有形成补充陈述。</Text> : null}

      {reached(10) ? <VoteRound session={session} round="2" participants={participants} closed={session.status === 'complete' || current >= 11} /> : null}
    </div>
  )
}

function ResultItem({ session, result, itemId, participants, outcome }: { session: VotingSession; result: VotingRecord; itemId: string; participants: Map<string, Bot>; outcome?: ResultOutcome }) {
  return (
    <article className={`inline-vote-result-item${outcome?.tone === 'consensus' ? ' consensus' : ''}`}>
      <div className="inline-vote-result-message">
        <Text size="callout" tone="text" lines={2} className="inline-vote-result-copy"><span className="inline-vote-item-number inline-vote-result-item-number">#{itemOrdinal(session, itemId)}</span>{itemText(session, itemId)}</Text>
      </div>
      <ItemActivity session={session} result={result} itemId={itemId} participants={participants} outcome={outcome} />
    </article>
  )
}

function useVotingSession(initial: VotingSession) {
  const store = useStore()
  const [session, setSession] = useState(initial)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    let busy = false
    const pull = async () => {
      if (busy || stopped) return
      busy = true
      try {
        const next = await store.votingSession(initial.id)
        if (stopped) return
        setSession((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next)
        setError('')
        if (next.status !== 'complete') timer = window.setTimeout(() => void pull(), 1500)
      } catch (reason) {
        if (!stopped) setError(reason instanceof Error ? reason.message : String(reason))
        if (!stopped) timer = window.setTimeout(() => void pull(), 3000)
      } finally {
        busy = false
        if (!stopped) setLoading(false)
      }
    }
    void pull()
    return () => {
      stopped = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [initial.id, store])

  return { session, loading, error }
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
              <span className={`inline-vote-compact-type ${entry.outcome.tone}`}>
                <span className="inline-vote-outcome-dot" aria-hidden />
                <span>{entry.outcome.shortLabel}</span>
              </span>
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
          {author.entries.map((entry) => <ResultItem key={entry.id} session={session} result={result} itemId={entry.id} outcome={entry.outcome} participants={participants} />)}
        </div>
      )) : <Text size="footnote" tone="tertiary" className="inline-vote-result-none">本次投票没有形成最终条目。</Text>}
    </div>
  )
}

export function InlineVotingRow({ initial, group }: { initial: VotingSession; group: Bot }) {
  const store = useStore()
  const { session, loading, error } = useVotingSession(initial)
  const [expanded, setExpanded] = useState(initial.status !== 'complete')
  const [open, setOpen] = useState(false)
  const participants = useMemo(() => new Map([...store.bots.values()].map((bot) => [bot.id, bot])), [store.bots])
  const result = session.result
  const live = session.status !== 'complete'
  const showHistory = live || expanded
  const firstRound = fieldNumber(asRecord(session.rounds['1']), 'actual_voter_count')
  const secondRound = fieldNumber(asRecord(session.rounds['2']), 'actual_voter_count')
  const statusLabel = session.status === 'awaiting_human' ? '等待裁定' : session.status === 'complete' ? '已完成' : '进行中'
  const subtitle = live
    ? `${VOTING_PHASE_LABELS[session.phase]} · ${session.progress.submitted}/${session.progress.expected} 位提交`
    : `${session.participants.length} 位模型 · 首轮 ${firstRound} 人投票 · 次轮 ${secondRound} 人投票`
  const resultSummary = result
    ? `${resultIds(result, 'consensus').length} 项共识 · ${resultIds(result, 'common_priority').length} 项优先 · ${resultIds(result, 'fallback').length} 项兜底`
    : ''
  const initiator = participantOf(session, session.initiator_bot_id || '')
  const origin = initiator ? `由 ${initiator.name} 发起 · ` : ''
  return (
    <div className="chat-row inline-vote-row">
      <article className="inline-vote-card inline-vote-result-card" aria-label={`四模型评审：${session.topic}`}>
        <header className="inline-vote-header inline-vote-result-header">
          <VStack gap={8} grow>
            <HStack gap={7} align="center">
              <span className="inline-vote-kicker-mark"><Icon name="chart.bar" size={12} /></span>
              <Text size="caption" weight="semibold" tone="secondary">{initiator ? 'Bot 发起投票' : '四模型评审'}</Text>
              <span className={`inline-vote-live-dot ${session.status}`} aria-hidden />
              <Text size="footnote" tone="tertiary">{statusLabel}</Text>
              {startedAt(session.created_at) ? <Text size="footnote" tone="tertiary">· {startedAt(session.created_at)}</Text> : null}
            </HStack>
            <HStack gap={10} align="flex-start" className="inline-vote-title-row inline-vote-result-title-row">
              <span className="inline-vote-avatar-stack">
                {session.participants.map((participant, index) => <span key={participant.id} style={{ zIndex: 4 - index }}><ModelMark participant={participant} participants={participants} size={26} /></span>)}
              </span>
              <VStack gap={3} grow>
                <Text as="h3" size="title3" weight="semibold" tone="text" className="inline-vote-topic">{session.topic}</Text>
                <Text size="footnote" tone="secondary">{origin}{subtitle}</Text>
              </VStack>
            </HStack>
          </VStack>
          <HStack gap={4} align="center" className="inline-vote-header-actions inline-vote-result-actions">
            {SHOW_FULL_TICKET ? <Button kind="secondary" onClick={() => setOpen(true)}>完整票册</Button> : null}
            {!live ? <button className="inline-vote-icon-button" aria-label={expanded ? '收起投票历史' : '展开投票历史'} title={expanded ? '收起' : '展开'} onClick={() => setExpanded((value) => !value)}>
              <Icon name={expanded ? 'chevron.up' : 'chevron.down'} size={12} />
            </button> : null}
          </HStack>
        </header>
        {(showHistory || result || loading || error) ? (
          <div className="inline-vote-body inline-vote-result-body">
            {error ? <div className="inline-vote-error"><Icon name="exclamationmark.triangle" size={11} color="var(--warning)" /><Text size="footnote">{error}</Text></div> : null}
            {loading ? <div className="inline-vote-result-loading"><Spinner size={14} /><Text size="callout" tone="secondary">正在读取投票内容…</Text></div> : null}
            {!loading && showHistory ? (
              <div className="inline-vote-expanded-history">
                <VotingHistory session={session} participants={participants} result={result} />
                {result ? (
                  <>
                    <HistoryHeading title="最终裁定" detail={resultSummary} icon="checkmark.seal" />
                    <ResultOverview session={session} result={result} participants={participants} />
                  </>
                ) : null}
              </div>
            ) : null}
            {!loading && result && !showHistory ? <ResultOverview session={session} result={result} participants={participants} compact /> : null}
          </div>
        ) : null}
        <Sheet open={open} onClose={() => setOpen(false)} width={760} height={780}>
          {isGroup(group) ? <VotingView group={group} initialSessionId={session.id} /> : null}
        </Sheet>
      </article>
    </div>
  )
}
