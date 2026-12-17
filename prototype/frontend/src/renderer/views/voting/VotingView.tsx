import { useEffect, useMemo, useState } from 'react'
import { BotAvatar } from '../../components/Avatar'
import { Button, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { Dialog, ModalHeader, Sheet, SheetPage } from '../../components/Overlay'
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
  itemVersion,
  phaseIndex,
  roundItemText,
  roundItemVersion,
  unclarifiedItemLabel,
  VOTING_PHASE_LABELS,
  voteEnded,
  type VotingParticipant,
  type VotingPhase,
  type VotingRecord,
  type VotingSession,
} from '@shared/voting'
import { VotingAccessPanel } from './VotingPermission'
import { BallotLedger, VotingActivity, VotingIssues } from './VotingActivity'
import { useVotingIndex, useVotingSession } from './useVoting'
import { VotingRevisions, replyDisposition } from './VotingRevisions'
import { stageTitle, voteStage, voteStages } from '@shared/vote-activity'
import './voting.css'

const DEFAULT_SECONDS = 120
const PHASE_SECONDS = [60, 120, 180, 300, 600]
export const STATUS_LABELS = { running: '进行中', awaiting_human: '等待裁定', complete: '已完成', stopped: '已停止' } as const

/** A stop applies only to this vote, even if the group has started another one. */
export function StopVoteButton({ session, compact = false }: { session: VotingSession; compact?: boolean }) {
  const store = useStore()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (voteEnded(session.status)) return null
  const stop = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await store.stopVotingSession(session.id)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setConfirm(true)
    } finally {
      setBusy(false)
    }
  }
  return <>
    {compact ? <button type="button" className="inline-vote-icon-button" aria-label="停止投票" title="停止投票"
      disabled={busy} onClick={() => setConfirm(true)}>
      {busy ? <Spinner size={13} /> : <Icon name="stop.circle" size={14} />}
    </button> :
      <Button kind="secondary" disabled={busy} onClick={() => setConfirm(true)}>{busy ? '正在停止…' : '停止投票'}</Button>}
    <Dialog open={confirm} title="停止这场投票？"
      message={error || `「${session.topic}」将保留已提交的内容，不再接收新票或生成最终结果。`}
      actions={[{ title: '确认停止', destructive: true, action: () => void stop() }]}
      onClose={() => { setConfirm(false); setError('') }} />
  </>
}

/** The compact entry in a group's Details panel. */
export function GroupVotingCard({ group }: { group: Bot }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button className="group-voting-entry" onClick={() => setOpen(true)}>
        <span className="group-voting-entry-icon"><Icon name="chart.bar" size={16} /></span>
        <VStack gap={2} grow>
          <Text size="body" weight="semibold" tone="text">四模型投票</Text>
          <Text size="caption" tone="secondary">用户或授权 Bot 均可发起；Bot 首次发起需在本群批准。</Text>
        </VStack>
        <Icon name="chevron.right" size={11} weight="semibold" color="var(--tertiary)" />
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} width={860} height={760}>
        <VotingView group={group} />
      </Sheet>
    </>
  )
}

/** A quiet global reminder for votes that have stopped on a human report decision. */
export function VotingPendingReminder({ excludeGroupId = null }: { excludeGroupId?: string | null }) {
  const store = useStore()
  const [pending, setPending] = useState<VotingSession[]>([])
  const [open, setOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const excludedGroup = excludeGroupId?.replace(/^group:/, '') ?? null
  const index = useVotingIndex()

  useEffect(() => {
    let stopped = false
    const refresh = async () => {
      try {
        const next = await store.pendingVotingSessions()
        if (!stopped) setPending(next.filter((item) => item.group_id !== excludedGroup))
      } catch {
        // The voting API may not exist on an older host; the group card still explains what is available.
      }
    }
    void refresh()
    return () => { stopped = true }
  }, [excludedGroup, store, index])

  useEffect(() => {
    if (selectedId && pending.some((item) => item.id === selectedId)) return
    setSelectedId(pending[0]?.id ?? null)
  }, [pending, selectedId])

  if (!pending.length) return null
  const selected = pending.find((item) => item.id === selectedId) ?? pending[0]!
  const group = [...store.bots.values()].find((bot) => isGroup(bot) && bot.id === `group:${selected.group_id}`)
  if (!group) return null
  return (
    <>
      <button className="voting-pending-reminder" onClick={() => setOpen(true)}>
        <span className="voting-pending-dot" aria-hidden />
        <Text size="caption" weight="semibold">{pending.length} 项投票待裁定</Text>
        <Icon name="chevron.right" size={9} weight="semibold" />
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} width={860} height={760}>
        <div className="voting-pending-shell">
          {pending.length > 1 ? (
            <div className="voting-pending-picker">
              {pending.map((item) => <button key={item.id} className={item.id === selected.id ? 'on' : ''} onClick={() => setSelectedId(item.id)}>{item.topic}</button>)}
            </div>
          ) : null}
          <div className="voting-pending-content">
            <VotingView key={`${group.id}:${selected.id}`} group={group} initialSessionId={selected.id} />
          </div>
        </div>
      </Sheet>
    </>
  )
}

/** Shares the selected vote's live feed with the chat card. */
export function VotingView({ group, initialSessionId = null }: { group: Bot; initialSessionId?: string | null }) {
  const store = useStore()
  const members = store.members(group)
  const [sessions, setSessions] = useState<VotingSession[]>([])
  const [sessionId, setSessionId] = useState<string | null>(initialSessionId)
  const [loadingSessions, setLoadingSessions] = useState(true)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [showCreate, setShowCreate] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const index = useVotingIndex()
  const { session, loading: loadingSession, error: liveError } = useVotingSession(showCreate ? null : sessionId)

  useEffect(() => {
    let stopped = false
    const refresh = async () => {
      try {
        const list = await store.votingSessions(group.id)
        if (stopped) return
        setSessions(list)
        setSessionId((current) => current ?? list[0]?.id ?? null)
      } catch (reason) {
        if (!stopped) setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (!stopped) setLoadingSessions(false)
      }
    }
    void refresh()
    return () => { stopped = true }
  }, [group.id, store, index])

  const chooseSession = (id: string) => {
    setSessionId(id)
    setShowCreate(false)
    setShowHistory(false)
    setError('')
  }
  const records = session ? sessions.map((row) => row.id === session.id ? session : row) : sessions

  const create = async (topic: string, botIds: string[], phaseSeconds: number) => {
    setCreating(true)
    try {
      const next = await store.createVotingSession(group.id, topic, botIds, phaseSeconds)
      setSessions((current) => [next, ...current.filter((row) => row.id !== next.id)])
      chooseSession(next.id)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCreating(false)
    }
  }

  const decide = async (reportId: string, violation: boolean, reason: string) => {
    if (!session) return
    try {
      await store.decideVotingReport(session.id, reportId, violation, reason)
      setError('')
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem))
    }
  }

  return (
    <SheetPage className="voting-page">
      <ModalHeader
        icon="chart.bar"
        title="四模型投票"
        subtitle={group.name}
      />
      <div className="voting-layout">
        <aside className="voting-history" data-open={showHistory}>
          <button className="voting-history-trigger" aria-expanded={showHistory} onClick={() => setShowHistory((value) => !value)}>
            <Icon name="clock.arrow.circlepath" size={13} />投票记录与权限
            <span className="voting-spacer" />{records.length}
            <Icon name={showHistory ? 'chevron.up' : 'chevron.down'} size={10} />
          </button>
          <HStack justify="space-between" align="center" className="voting-history-heading">
            <Text size="caption" weight="semibold" tone="secondary">投票记录</Text>
            {loadingSessions ? <Spinner size={12} /> : <Text size="caption" tone="tertiary" tabular>{sessions.length}</Text>}
          </HStack>
          <button
            className={`voting-new${showCreate ? ' on' : ''}`}
            disabled={records.some((item) => !voteEnded(item.status))}
            title={records.some((item) => !voteEnded(item.status)) ? '本群已有进行中的投票' : undefined}
            onClick={() => { setShowCreate(true); setShowHistory(false); setError('') }}
          >
            <Icon name="plus" size={12} /> 发起新投票
          </button>
          <VotingAccessPanel group={group} />
          <VStack gap={5} className="voting-history-list">
            {records.map((item) => (
              <button key={item.id} className={`voting-history-row${session?.id === item.id && !showCreate ? ' selected' : ''}`} onClick={() => chooseSession(item.id)}>
                <StatusDot status={item.status} />
                <VStack gap={2} grow>
                  <Text size="callout" weight="medium" tone="text" truncate>{item.topic}</Text>
                  <HStack gap={5}>
                    <Text size="footnote" tone="secondary" truncate>{stageTitle(item)}</Text>
                    {item.status === 'running' && item.progress.expected > 0 && <Text size="footnote" tone="tertiary">{item.progress.submitted}/{item.progress.expected}</Text>}
                  </HStack>
                </VStack>
                <Icon name="chevron.right" size={9} weight="semibold" color="var(--tertiary)" />
              </button>
            ))}
          </VStack>
        </aside>
        <main className="voting-main" key={showCreate ? "new" : sessionId}>
          {error || liveError ? <div className="voting-error" role="alert"><Icon name="exclamationmark.triangle" size={14} /><span>{error || liveError}</span></div> : null}
          {showCreate || (!sessionId && !loadingSessions && !error) ? (
            <CreateVoting members={members} busy={creating} onCreate={create} />
          ) : loadingSession && !session ? (
            <div className="voting-loading"><Spinner size={24} /><Text tone="secondary">载入投票会话…</Text></div>
          ) : session ? (
            <SessionView key={session.id} session={session} disconnected={!!liveError} onDecide={decide} />
          ) : null}
        </main>
      </div>
    </SheetPage>
  )
}

function CreateVoting({ members, busy, onCreate }: { members: Bot[]; busy: boolean; onCreate: (topic: string, botIds: string[], phaseSeconds: number) => void }) {
  const initial = useMemo(() => {
    const chosen: Bot[] = []
    const seen = new Set<string>()
    for (const member of members) {
      const model = member.model || member.id
      if (seen.has(model) || chosen.length >= 4) continue
      seen.add(model)
      chosen.push(member)
    }
    return chosen
  }, [members])
  const [chosenIds, setChosenIds] = useState<string[] | null>(null)
  const selected = chosenIds === null ? initial : chosenIds.flatMap((id) => members.find((m) => m.id === id) ?? [])
  const [topic, setTopic] = useState('')
  const [phaseSeconds, setPhaseSeconds] = useState(DEFAULT_SECONDS)

  const toggle = (member: Bot) => {
    if (selected.some((item) => item.id === member.id)) {
      setChosenIds(selected.filter((item) => item.id !== member.id).map((item) => item.id))
    } else if (selected.length < 4) {
      setChosenIds([...selected, member].map((item) => item.id))
    }
  }
  const models = selected.map((member) => member.model || member.id)
  const distinctModels = new Set(models).size
  const ready = selected.length === 4 && distinctModels === 4 && topic.trim().length > 0 && !busy

  return (
    <div className="voting-create">
      <div className="voting-create-heading">
        <Text as="h3" size="title2" weight="semibold">发起四模型投票</Text>
        <Text tone="secondary">四个模型独立提交结论，经过质疑和回应后再次投票。你可以实时查看每个模型的发言和投向。</Text>
      </div>
      <label className="voting-field">
        <span>议题</span>
        <textarea value={topic} onChange={(event) => setTopic(event.target.value)} maxLength={2000} rows={4} placeholder="例如：是否应采用本地优先、云端转发的多端消息架构？" />
        <Text size="footnote" tone="tertiary" tabular>{topic.length}/2000</Text>
      </label>
      <div className="voting-field">
        <HStack justify="space-between"><span>参会 Bot</span><Text size="footnote" tone={distinctModels === 4 ? 'tertiary' : 'attention'}>{selected.length}/4 · {distinctModels} 个不同模型</Text></HStack>
        <div className="voting-participant-picker">
          {members.map((member) => {
            const on = selected.some((item) => item.id === member.id)
            return (
              <button key={member.id} className={`voting-participant${on ? ' selected' : ''}`} onClick={() => toggle(member)} aria-pressed={on}>
                <BotAvatar bot={member} size={30} animated={false} />
                <VStack gap={1} grow>
                  <Text size="callout" weight="medium" tone="text" truncate>{member.name}</Text>
                  <Text size="footnote" tone="secondary" truncate>{member.model || '未配置模型'}</Text>
                </VStack>
                <span className={`voting-check${on ? ' on' : ''}`}><Icon name="checkmark" size={10} weight="bold" /></span>
              </button>
            )
          })}
        </div>
        {members.length < 4 || distinctModels < 4 ? <Text size="caption" tone="attention">需要至少四名成员，且四名成员分别配置不同模型。</Text> : null}
      </div>
      <label className="voting-field voting-phase-field">
        <span>每个阶段时限</span>
        <select value={phaseSeconds} onChange={(event) => setPhaseSeconds(Number(event.target.value))}>
          {PHASE_SECONDS.map((seconds) => <option key={seconds} value={seconds}>{seconds < 60 ? `${seconds} 秒` : `${seconds / 60} 分钟`}</option>)}
        </select>
      </label>
      <div className="voting-create-footer">
        <Text size="caption" tone="secondary">收齐提交后自动进入下一阶段。</Text>
        <Button disabled={!ready} onClick={() => onCreate(topic.trim(), selected.map((member) => member.id), phaseSeconds)}>{busy ? '正在创建…' : '开始四模型投票'}</Button>
      </div>
    </div>
  )
}

function SessionView({ session, disconnected, onDecide }: {
  session: VotingSession; disconnected: boolean
  onDecide: (reportId: string, violation: boolean, reason: string) => Promise<void>
}) {
  const initiator = session.participants.find((participant) => participant.id === session.initiator_bot_id)
  const ended = voteEnded(session.status)
  const reached = (phase: VotingPhase) => phaseIndex(session.phase) >= phaseIndex(phase)
  return (
    <VStack gap={16} className="voting-session">
      <VStack gap={4}>
        <HStack gap={6} align="center">
          <StatusDot status={session.status} />
          <Text size="caption" tone="secondary">{STATUS_LABELS[session.status]}</Text>
          {initiator && <Text size="caption" tone="secondary" truncate>由 {initiator.name} 发起</Text>}
          <span className="voting-spacer" />
          <StopVoteButton session={session} />
        </HStack>
        <Text as="h3" size="title2" weight="semibold">{session.topic}</Text>
      </VStack>
      {session.status === 'stopped' && <HStack gap={8} align="center">
        <Text size="caption" tone="secondary" grow>{stageTitle(session)}，未生成最终结果</Text>
        <ExportVote session={session} />
      </HStack>}
      {ended ? <SessionParticipants session={session} /> : <VotingActivity session={session} disconnected={disconnected} />}
      {session.result && <Result session={session} />}
      <Reports session={session} onDecide={onDecide} />
      {!ended && <PhaseRail session={session} />}
      <Items session={session} />
      {reached('ballot_1') && <Ballots session={session} roundKey="1" title="第一轮投票" />}
      {reached('challenge') && <Collection phase="challenge" name="质疑" icon="bubble.left" rows={session.challenges} session={session} />}
      {reached('reply') && <Collection phase="reply" name="回复" icon="arrowshape.turn.up.left" rows={session.replies} session={session} />}
      {reached('revision') && <VotingRevisions session={session} />}
      {reached('campaign') && <Collection phase="campaign" name="竞选陈述" icon="speaker.wave.2" rows={session.campaigns} session={session} />}
      {reached('ballot_2') && <Ballots session={session} roundKey="2" title="第二轮投票" />}
      <Audit session={session} />
    </VStack>
  )
}

function SessionParticipants({ session }: { session: VotingSession }) {
  const store = useStore()
  return (
    <div className="voting-participants">
      {session.participants.map((participant) => {
        const member = store.bots.get(participant.id) ?? store.bots.get(`direct:${participant.id}`)
        return (
          <span key={participant.id} className="voting-participant-chip">
            {member ? <BotAvatar bot={member} size={20} animated={false} /> : <span className="voting-participant-placeholder" />}
            <Text size="footnote" weight="medium" truncate>{participant.name}</Text>
            {member?.model !== participant.name && <Text size="footnote" tone="tertiary" truncate>{member?.model || participant.model_id}</Text>}
          </span>
        )
      })}
    </div>
  )
}

function PhaseRail({ session }: { session: VotingSession }) {
  const current = voteStage(session)
  const stages = voteStages(session)
  return (
    <ol className="voting-phases" aria-label="投票阶段">
      {stages.map(([start, label], index) => (
        <li key={start} className={index < current ? 'done' : ''} aria-current={index === current ? 'step' : undefined}>
          {index < current && <Icon name="checkmark" size={10} color="var(--added)" />}
          {label}
        </li>
      ))}
    </ol>
  )
}

function Items({ session }: { session: VotingSession }) {
  if (isPrivateVotingPhase(session.phase)) return null
  if (!session.items.length) return <EmptyStage text={session.phase === 'submission' ? '正在收集结论。' : '当前没有有效条目。'} />
  return (
    <section className="voting-section">
      <SectionTitle icon="doc.text" title="提交条目" count={session.items.length} />
      <div className="voting-items">
        {session.items.map((item, index) => {
          const state = fieldText(item, 'state', 'status') || 'active'
          const participant = participantFor(session, item)
          const slot = fieldNumber(item, 'slot') || index + 1
          return (
            <article key={fieldText(item, 'id') || String(index)} className={`voting-item ${state}`}>
              <HStack gap={8}>
                {participant ? <Text size="caption" weight="semibold" tone="text">{participant.name}</Text> : null}
                <Text size="footnote" tone="tertiary">{session.phase === 'submission' ? '第 ' + slot + ' 条' : '#' + (index + 1)}</Text>
                <span className="voting-spacer" />
                {fieldNumber(item, 'locked_round') ? <Text size="footnote" tone="secondary">第 {fieldNumber(item, 'locked_round')} 轮锁定</Text> : null}
                {itemExitLabel(session, fieldText(item, 'id')) ? <Text size="footnote" tone="danger">{itemExitLabel(session, fieldText(item, 'id'))}</Text> : null}
                {unclarifiedItemLabel(session, fieldText(item, 'id')) ? <span className="voting-unanswered">{unclarifiedItemLabel(session, fieldText(item, 'id'))}</span> : null}
                {session.protocol === 2 ? <span className="voting-version-pill">v{itemVersion(item)}</span> : null}
                <span className={`voting-state ${state}`}>{statusLabel(state)}</span>
              </HStack>
              <Text size="callout" lines={8}>{fieldText(item, 'text', 'content', 'summary', 'proposal') || '未填写结论'}</Text>
            </article>
          )
        })}
        <Declarations session={session} />
      </div>
    </section>
  )
}

function Declarations({ session }: { session: VotingSession }) {
  if (phaseIndex(session.phase) < phaseIndex('abstention_1')) return null
  const declarations = ['1', '2'].flatMap((roundKey) => {
    const values = asRecord(session.rounds[roundKey]?.declarations)
    return Object.entries(values).flatMap(([participantId, participate]) => participate === false ? [{ participantId, round: roundKey }] : [])
  })
  if (!declarations.length) return null
  return (
    <div className="voting-declarations">
      <SectionTitle icon="hand.raised" title="公开弃权声明" count={declarations.length} />
      {declarations.map(({ participantId, round }) => {
        const participant = session.participants.find((item) => item.id === participantId)
        return <div key={`${round}-${participantId}`} className="voting-declaration"><Text size="caption" weight="semibold">{participant?.name || participantId}</Text><Text size="footnote" tone="secondary">第 {round} 轮弃权</Text></div>
      })}
    </div>
  )
}

function Collection({ name, icon, rows, phase, session }: {
  name: string; icon: string; rows: VotingRecord[]; phase: VotingPhase; session: VotingSession
}) {
  return (
    <section className="voting-collection">
      <SectionTitle icon={icon} title={name} count={rows.filter((row) => !row.unanswered).length} />
      {rows.length ? rows.map((row, index) => (
        <CollectionRow key={fieldText(row, 'id') || name + index} row={row} session={session} />
      )) : <Text size="footnote" tone="tertiary">{!voteEnded(session.status) && session.phase === phase ? '暂未收到' : '本轮没有'}{name}。</Text>}
    </section>
  )
}

function CollectionRow({ row, session }: { row: VotingRecord; session: VotingSession }) {
  const participant = participantFor(session, row)
  const itemId = fieldText(row, 'item_id')
  const item = session.items.find((candidate) => fieldText(candidate, 'id') === itemId)
  const version = fieldNumber(row, 'item_version', item ? itemVersion(item) : 1)
  const disposition = replyDisposition(row)
  const unclear = unclarifiedItemLabel(session, itemId)
  const point = fieldText(row, 'point')
  const basis = fieldText(row, 'basis')
  const first = fieldText(row, 'first')
  const second = fieldText(row, 'second')
  const unanswered = row.unanswered === true
  return (
    <div className="voting-collection-row">
      <HStack gap={6}><Text size="footnote" weight="semibold" tone="secondary">{participant?.name || '模型'}</Text>{item ? <Text size="footnote" tone="tertiary" truncate>· {session.protocol === 2 ? `v${version} ` : ''}{itemTextAtVersion(session, itemId, session.protocol === 2 ? version : undefined)}</Text> : null}<span className="voting-spacer" />{disposition ? <span className={`voting-unanswered${disposition === '未澄清' ? ' attention' : ''}`}>{disposition}</span> : unanswered ? <span className="voting-unanswered">未回复</span> : null}</HStack>
      {point ? <Text size="callout">{point}</Text> : null}
      {basis ? <Text size="footnote" tone="secondary">依据：{basis}</Text> : null}
      {first || second ? <Text size="callout">{first}{first && second ? ' ' : ''}{second}</Text> : null}
      {unclear ? <Text size="footnote" tone="attention">{unclear}</Text> : null}
    </div>
  )
}

function abstentionLabel(reason: string) {
  return reason === 'declared' ? '声明弃权' : reason === 'no_ballot' ? '漏交选票' : '未声明'
}

function Ballots({ session, roundKey, title }: { session: VotingSession; roundKey: string; title: string }) {
  const round = session.rounds[roundKey] ?? {}
  const opened = Object.prototype.hasOwnProperty.call(round, 'actual_voter_count')
  const people = fieldNumber(round, 'actual_voter_count')
  const counts = asRecord(round.counts ?? round.provisional_counts)
  const abstentions = asRecord(round.abstentions)
  const rows = session.items
    .map((item) => ({ id: fieldText(item, 'id'), record: asRecord(counts[fieldText(item, 'id')]) }))
    .filter((row) => row.id && Object.keys(row.record).length > 0)
  return (
    <section className="voting-collection">
      <SectionTitle icon="checkmark.seal" title={title} count={null} />
      <Text size="footnote" tone="secondary">{opened ? '实际投票 ' + people + ' 人' : session.status === 'stopped' ? '停止时的暂计票数，未结算' : '实时暂计，收票后按实际参与人数核算'}</Text>
      {opened && <BallotLedger session={session} round={roundKey} />}
      {rows.length ? (
        <div className="voting-counts">
          {rows.map(({ id, record }) => {
            const total = fieldNumber(record, 'total')
            const external = fieldNumber(record, 'external')
            const self = record.self === true
            const consensus = record.consensus === true
            const common = record.common_priority === true
            return (
              <div key={id} className="voting-count-row">
                <Text size="footnote" tone="text" className="voting-count-copy">#{session.items.findIndex((row) => row.id === id) + 1} {session.protocol === 2 ? `v${roundItemVersion(session, roundKey, id)} ` : ''}{roundItemText(session, roundKey, id)}</Text>
                <Text size="footnote" tone="tertiary" tabular>自投 {self ? '是' : '否'} · 外 {external} · 总 {total}</Text>
                {consensus ? <span className="voting-count-badge consensus">共识</span> : common ? <span className="voting-count-badge common">共同优先</span> : null}
              </div>
            )
          })}
        </div>
      ) : <Text size="footnote" tone="tertiary">本轮没有条目计票。</Text>}
      {Object.keys(abstentions).length ? (
        <div className="voting-abstentions">
          {Object.entries(abstentions).map(([participantId, reason]) => {
            const participant = session.participants.find((item) => item.id === participantId)
            const label = abstentionLabel(String(reason))
            return <span key={participantId} className={`voting-abstention ${String(reason)}`}>{participant?.name || participantId} · {label}</span>
          })}
        </div>
      ) : null}
    </section>
  )
}

function Reports({ session, onDecide }: { session: VotingSession; onDecide: (reportId: string, violation: boolean, reason: string) => Promise<void> }) {
  if (!session.reports.length && session.status !== 'awaiting_human') return null
  const current = session.stage.report_id
  const reports = current ? [...session.reports].sort((a, b) => Number(b.id === current) - Number(a.id === current)) : session.reports
  return (
    <section className="voting-section voting-reviews">
      <SectionTitle icon="shield" title="举报与裁定" count={session.reports.length} />
      {reports.length ? reports.map((report, index) => <Report key={fieldText(report, 'id') || String(index)} report={report} session={session} onDecide={onDecide} />) : <Text size="footnote" tone="tertiary">当前阶段没有待处理的举报。</Text>}
    </section>
  )
}

function Report({ report, session, onDecide }: { report: VotingRecord; session: VotingSession; onDecide: (reportId: string, violation: boolean, reason: string) => Promise<void> }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const reportId = fieldText(report, 'id')
  const status = fieldText(report, 'status')
  const decision = asRecord(report.decision)
  const original = asRecord(report.original)
  const reporter = session.participants.find((participant) => participant.id === fieldText(report, 'reporter_id'))
  const accused = session.participants.find((participant) => participant.id === fieldText(report, 'accused_id'))
  const votes = asRecord(report.votes)
  const voting = status === 'pending' && reportId === session.stage.report_id
  const awaitingHuman = session.status === 'awaiting_human' && session.pending_report_id === reportId
  const decided = status === 'violation' || status === 'cleared' || status === 'dismissed'
  const decide = (violation: boolean) => {
    if (!reportId || busy) return
    setBusy(true)
    void onDecide(reportId, violation, reason).finally(() => setBusy(false))
  }
  return (
    <article className={`voting-report${decided ? ' decided' : ''}`}>
      <HStack gap={8}>
        <Icon name="exclamationmark.triangle" size={13} color="var(--warning)" />
        <Text size="callout" weight="semibold">{reporter?.name || '模型'} 举报 {accused?.name || '模型'}</Text>
        <span className="voting-spacer" />
        <span className="voting-report-phase">{fieldText(report, 'phase') ? VOTING_PHASE_LABELS[fieldText(report, 'phase') as VotingPhase] : '审核'}</span>
      </HStack>
      <Text size="callout" tone="secondary">{fieldText(report, 'clause')} · {fieldText(report, 'clause_text') || fieldText(report, 'clause')}</Text>
      <div className="voting-report-quote"><Text size="callout">{[fieldText(original, 'text', 'point', 'first'), fieldText(original, 'basis', 'second')].filter(Boolean).join(' ')}</Text></div>
      {Object.keys(votes).length > 0 && !voting && !awaitingHuman && (
        <Text size="footnote" tone="secondary">{Object.entries(votes).map(([id, vote]) =>
          (session.participants.find((participant) => participant.id === id)?.name || '模型') +
          (vote === true ? '同意' : vote === false ? '反对' : '缺席')).join(' · ')}</Text>
      )}
      {status === 'stopped' && <Text size="footnote" tone="tertiary">投票已停止，举报未裁定</Text>}
      {status === 'pending' && <Text size="footnote" tone="tertiary">{voting ? '已表决 ' + Object.keys(votes).length + '/3' : '等待表决'}</Text>}
      {awaitingHuman ? (
        <div className="voting-decision">
          <input aria-label="裁定理由（可选）" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="裁定理由（可选）" maxLength={500} />
          <Button kind="destructive" disabled={busy} onClick={() => decide(true)}>{busy ? '提交中…' : '判定违规'}</Button>
          <Button kind="secondary" disabled={busy} onClick={() => decide(false)}>判定未违规</Button>
        </div>
      ) : decided ? <Text size="footnote" tone={status === 'violation' ? 'danger' : 'tertiary'}>已裁定：{status === 'violation' ? '违规' : status === 'cleared' ? '未违规' : '三模型未一致，举报驳回'}{fieldText(decision, 'reason') ? ` · ${fieldText(decision, 'reason')}` : ''}</Text> : null}
    </article>
  )
}

function ExportVote({ session }: { session: VotingSession }) {
  const store = useStore()
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')
  const download = async () => {
    setExporting(true)
    try {
      const data = await store.exportVotingSession(session.id)
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `voting-${session.id}.json`
      anchor.click()
      URL.revokeObjectURL(url)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExporting(false)
    }
  }
  return <VStack gap={4}>
    <Button kind="secondary" disabled={exporting} onClick={download}>{exporting ? '正在导出…' : '导出完整 JSON'}</Button>
    {error && <Text size="caption" tone="danger">{error}</Text>}
  </VStack>
}

function Result({ session }: { session: VotingSession }) {
  const result = session.result!
  return (
    <section className="voting-result">
      <HStack justify="space-between" align="center"><SectionTitle icon="checkmark.seal" title="最终结果" count={null} /><ExportVote session={session} /></HStack>
      <ResultIds label="共识" ids={result.consensus} session={session} />
      <ResultIds label="共同优先项" ids={result.common_priority} session={session} />
      <ResultIds label="兜底方案" ids={result.fallback} session={session} />
      {Array.isArray(result.fallback_ranking) && result.fallback_ranking.length ? (
        <details className="voting-audit-details">
          <summary>兜底排序</summary>
          <div className="voting-fallback-ranking">
            {result.fallback_ranking.map((row, index) => {
              const record = asRecord(row)
              const itemId = fieldText(record, 'item_id')
              return (
                <div key={itemId || String(index)} className={`voting-fallback-row${record.selected === true ? ' selected' : ''}`}>
                  <Text size="footnote" tone="text" truncate grow>{itemText(session, itemId)}</Text>
                  <Text size="footnote" tone="tertiary" tabular>二轮总 {fieldNumber(record, 'round_2_total')} · 二轮外 {fieldNumber(record, 'round_2_external')} · 首轮外 {fieldNumber(record, 'round_1_external')}</Text>
                  <Text size="footnote" tone={record.eligible === true ? 'secondary' : 'tertiary'}>{record.eligible === true ? (record.selected === true ? '已入选' : '可入选') : '未达标'}</Text>
                </div>
              )
            })}
          </div>
        </details>
      ) : null}
      {typeof result.random_seed === 'string' ? <Text size="footnote" tone="tertiary" tabular>随机种子 {result.random_seed}</Text> : null}
    </section>
  )
}

function ResultIds({ label, ids, session }: { label: string; ids: unknown; session: VotingSession }) {
  const values = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  return <div className="voting-result-row"><Text size="caption" weight="semibold" tone="secondary">{label}</Text>{values.length ? <div className="voting-result-ids">{values.map((id) => <span key={id}>{itemText(session, id)}</span>)}</div> : <Text size="footnote" tone="tertiary">无</Text>}</div>
}

function Audit({ session }: { session: VotingSession }) {
  const rounds = Object.entries(session.rounds)
  if (!rounds.length && !session.rejections.length) return null
  return (
    <section className="voting-section voting-audit">
      <SectionTitle icon="list.bullet" title="审计记录" count={rounds.length + session.rejections.length} />
      {rounds.map(([key, round]) => (
        <details key={key} className="voting-audit-details">
          <summary>第 {key} 轮 · {fieldText(round, 'status', 'phase') || '已记录'}</summary>
          <pre>{pretty(round)}</pre>
        </details>
      ))}
      <VotingIssues session={session} />
    </section>
  )
}

function SectionTitle({ icon, title, count }: { icon: string; title: string; count: number | null }) {
  return <HStack gap={7} className="voting-section-title"><Icon name={icon} size={13} color="var(--secondary)" /><Text size="caption" weight="semibold" tone="text">{title}</Text>{count !== null ? <Text size="footnote" tone="tertiary" tabular>{count}</Text> : null}</HStack>
}

function StatusDot({ status }: { status: VotingSession['status'] }) {
  return <span className={`voting-status-dot ${status}`} aria-hidden />
}

function participantFor(session: VotingSession, row: VotingRecord): VotingParticipant | undefined {
  const id = fieldText(row, 'participant_id', 'bot_id', 'author_id', 'id')
  return session.participants.find((participant) => participant.id === id)
}

function itemText(session: VotingSession, itemId: string): string {
  const item = session.items.find((candidate) => fieldText(candidate, 'id') === itemId)
  return fieldText(item ?? {}, 'text', 'content', 'summary') || itemId.slice(0, 8)
}

function statusLabel(value: string) {
  return ({ active: '有效', locked: '锁定', removed: '已清退', withdrawn: '已撤回' } as Record<string, string>)[value] || value
}

function itemExitLabel(session: VotingSession, itemId: string) {
  const exit = session.exits.find((row) => fieldText(row, 'item_id') === itemId)
  return exit ? `人工清退 · 举报 ${fieldText(exit, 'report_id').slice(0, 8)}` : ''
}

function EmptyStage({ text }: { text: string }) {
  return <div className="voting-empty"><Icon name="tray" size={18} color="var(--tertiary)" /><Text size="callout" tone="secondary">{text}</Text></div>
}

function pretty(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(pretty).join(' · ')
  if (value !== null && typeof value === 'object') return JSON.stringify(value, null, 2)
  return String(value ?? '')
}
