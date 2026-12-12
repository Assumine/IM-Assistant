import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BotAvatar } from '../../components/Avatar'
import { Button, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { ModalHeader, Sheet, SheetPage } from '../../components/Overlay'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import { isGroup, type Bot } from '@shared/models'
import {
  asRecord,
  fieldNumber,
  fieldText,
  isReviewPhase,
  phaseIndex,
  VOTING_PHASES,
  VOTING_PHASE_LABELS,
  type VotingParticipant,
  type VotingPhase,
  type VotingRecord,
  type VotingSession,
} from '@shared/voting'
import { VotingAccessPanel } from './VotingPermission'
import './voting.css'

const DEFAULT_SECONDS = 120
const PHASE_SECONDS = [60, 120, 180, 300, 600]
const STATUS_LABELS = { running: '进行中', awaiting_human: '等待裁定', complete: '已完成' } as const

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
    const timer = window.setInterval(refresh, 10_000)
    return () => { stopped = true; window.clearInterval(timer) }
  }, [excludedGroup, store])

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

/** A group-scoped voting dashboard. All protocol actions are server-managed; this page polls snapshots. */
export function VotingView({ group, initialSessionId = null }: { group: Bot; initialSessionId?: string | null }) {
  const store = useStore()
  const members = store.members(group)
  const [sessions, setSessions] = useState<VotingSession[]>([])
  const [session, setSession] = useState<VotingSession | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(initialSessionId)
  const [loadingSessions, setLoadingSessions] = useState(true)
  const [loadingSession, setLoadingSession] = useState(false)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [showCreate, setShowCreate] = useState(false)
  const latest = useRef<VotingSession | null>(null)
  latest.current = session

  const refreshSessions = useCallback(async () => {
    setLoadingSessions(true)
    try {
      const list = await store.votingSessions(group.id)
      setSessions(list)
      setError('')
      if (!sessionId && list.length) setSessionId(list[0]!.id)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setShowCreate(true)
    } finally {
      setLoadingSessions(false)
    }
  }, [group.id, sessionId, store])

  const loadSession = useCallback(async (id: string, quiet = false) => {
    if (!quiet) setLoadingSession(true)
    try {
      const next = await store.votingSession(id)
      setSession(next)
      latest.current = next
      setError('')
      setSessions((current) => {
        const found = current.findIndex((item) => item.id === next.id)
        if (found < 0) return [next, ...current]
        const copy = [...current]
        copy[found] = next
        return copy
      })
    } catch (reason) {
      if (!quiet) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (!quiet) setLoadingSession(false)
    }
  }, [store])

  useEffect(() => { void refreshSessions() }, [refreshSessions])

  useEffect(() => {
    if (!sessionId) return
    void loadSession(sessionId)
    let busy = false
    const timer = window.setInterval(() => {
      if (busy || latest.current?.status === 'complete') return
      busy = true
      void loadSession(sessionId, true).finally(() => { busy = false })
    }, 1500)
    return () => window.clearInterval(timer)
  }, [loadSession, sessionId])

  const chooseSession = (id: string) => {
    setSessionId(id)
    setSession(null)
    setShowCreate(false)
  }

  const create = async (topic: string, botIds: string[], phaseSeconds: number) => {
    setCreating(true)
    try {
      const next = await store.createVotingSession(group.id, topic, botIds, phaseSeconds)
      setSession(next)
      latest.current = next
      setSessionId(next.id)
      setShowCreate(false)
      setError('')
      await refreshSessions()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCreating(false)
    }
  }

  const decide = async (reportId: string, violation: boolean, reason: string) => {
    if (!session) return
    try {
      const next = await store.decideVotingReport(session.id, reportId, violation, reason)
      setSession(next)
      latest.current = next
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
        subtitle={`${group.name} · 四人独立审议，所有裁定由服务端记录`}
        trailing={!showCreate && session?.status === 'complete' ? <Button kind="secondary" onClick={() => setShowCreate(true)}><Icon name="plus" size={12} /> 新投票</Button> : null}
      />
      <div className="voting-layout">
        <aside className="voting-history">
          <HStack justify="space-between" align="center">
            <Text size="caption" weight="semibold" tone="secondary">投票记录</Text>
            {loadingSessions ? <Spinner size={12} /> : <Text size="caption" tone="tertiary" tabular>{sessions.length}</Text>}
          </HStack>
          <button
            className={`voting-new${showCreate ? ' on' : ''}`}
            disabled={sessions.some((item) => item.status !== 'complete')}
            title={sessions.some((item) => item.status !== 'complete') ? '本群已有进行中的投票' : undefined}
            onClick={() => { setShowCreate(true); setSession(null); setSessionId(null) }}
          >
            <Icon name="plus" size={12} /> 发起新投票
          </button>
          <VotingAccessPanel group={group} />
          <VStack gap={5} className="voting-history-list">
            {sessions.map((item) => (
              <button key={item.id} className={`voting-history-row${session?.id === item.id && !showCreate ? ' selected' : ''}`} onClick={() => chooseSession(item.id)}>
                <StatusDot status={item.status} />
                <VStack gap={2} grow>
                  <Text size="callout" weight="medium" tone="text" truncate>{item.topic}</Text>
                  <HStack gap={5}>
                    <Text size="footnote" tone="secondary" truncate>{VOTING_PHASE_LABELS[item.phase]}</Text>
                    <Text size="footnote" tone="tertiary">{item.progress.submitted}/{item.progress.expected}</Text>
                  </HStack>
                </VStack>
                <Icon name="chevron.right" size={9} weight="semibold" color="var(--tertiary)" />
              </button>
            ))}
          </VStack>
        </aside>
        <main className="voting-main">
          {error ? <div className="voting-error" role="alert"><Icon name="exclamationmark.triangle" size={14} /><span>{error}</span></div> : null}
          {showCreate || (!session && !loadingSession && !loadingSessions) ? (
            <CreateVoting members={members} busy={creating} onCreate={create} />
          ) : loadingSession && !session ? (
            <div className="voting-loading"><Spinner size={24} /><Text tone="secondary">载入投票会话…</Text></div>
          ) : session ? (
            <SessionView session={session} onDecide={decide} />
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
  const [selected, setSelected] = useState(initial)
  const [topic, setTopic] = useState('')
  const [phaseSeconds, setPhaseSeconds] = useState(DEFAULT_SECONDS)

  useEffect(() => setSelected(initial), [initial])

  const toggle = (member: Bot) => {
    if (selected.some((item) => item.id === member.id)) {
      setSelected(selected.filter((item) => item.id !== member.id))
    } else if (selected.length < 4) {
      setSelected([...selected, member])
    }
  }
  const models = selected.map((member) => member.model || member.id)
  const distinctModels = new Set(models).size
  const ready = selected.length === 4 && distinctModels === 4 && topic.trim().length > 0 && !busy

  return (
    <div className="voting-create">
      <div className="voting-create-heading">
        <span className="voting-create-kicker">NEW SESSION</span>
        <Text as="h3" size="title2" weight="semibold">让四个模型独立审议同一个议题</Text>
        <Text tone="secondary">服务端依次完成提交、弃权、投票、质疑、回复、竞选和第二轮投票。页面只展示阶段与审计，不代提交模型选票。</Text>
        <Text size="footnote" tone="tertiary">每位模型默认整理 2–3 条结论，最多 5 条，也可留空；每条不超过 50 字。Bot 在消息中发起投票时，首次使用会先请求当前群的授权。</Text>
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
        <Text size="caption" tone="secondary">模型动作由服务端执行。质疑、回复和票型在截止前只显示计数。</Text>
        <Button disabled={!ready} onClick={() => onCreate(topic.trim(), selected.map((member) => member.id), phaseSeconds)}>{busy ? '正在创建…' : '开始四模型投票'}</Button>
      </div>
    </div>
  )
}

function SessionView({ session, onDecide }: { session: VotingSession; onDecide: (reportId: string, violation: boolean, reason: string) => Promise<void> }) {
  const initiator = session.participants.find((participant) => participant.id === session.initiator_bot_id)
  return (
    <VStack gap={18} className="voting-session">
      <HStack gap={10} align="flex-start">
        <StatusDot status={session.status} />
        <VStack gap={4} grow>
          <HStack gap={8} wrap>
            <StatusBadge session={session} />
            <Countdown deadline={session.deadline} />
          </HStack>
          <Text as="h3" size="title2" weight="semibold">{session.topic}</Text>
          {initiator ? <Text size="footnote" tone="secondary">由 {initiator.name} 发起 · 基于其获授权的群聊讨论</Text> : null}
        </VStack>
      </HStack>
      <SessionParticipants session={session} />
      <PhaseRail phase={session.phase} status={session.status} />
      <Progress session={session} />
      {session.status === 'awaiting_human' && session.pending_report_id ? (
        <div className="voting-human-gate"><Icon name="exclamationmark.triangle" size={16} color="var(--warning)" /><VStack gap={1} grow><Text size="callout" weight="semibold">需要人工裁定</Text><Text size="footnote" tone="secondary">举报已由另外三名模型一致确认；处理当前举报后才会继续后续阶段。</Text></VStack></div>
      ) : null}
      <PhaseBody session={session} onDecide={onDecide} />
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
            <Text size="footnote" tone="tertiary" truncate>{member?.model || participant.model_id}</Text>
          </span>
        )
      })}
    </div>
  )
}

function PhaseRail({ phase, status }: { phase: VotingPhase; status: VotingSession['status'] }) {
  const current = phaseIndex(phase)
  return (
    <div className="voting-phases" aria-label="投票阶段">
      {VOTING_PHASES.map((item, index) => {
        const done = status === 'complete' || index < current
        return (
          <div key={item} className={`voting-phase-step${index === current ? ' current' : ''}${done ? ' done' : ''}`} aria-current={index === current ? 'step' : undefined}>
            <span>{done ? <Icon name="checkmark" size={9} weight="bold" /> : index + 1}</span>
            <Text size="footnote" tone={index === current ? 'text' : 'secondary'}>{VOTING_PHASE_LABELS[item]}</Text>
          </div>
        )
      })}
    </div>
  )
}

function Progress({ session }: { session: VotingSession }) {
  const total = Math.max(1, session.progress.expected)
  const value = Math.min(100, Math.round(session.progress.submitted / total * 100))
  return (
    <div className="voting-progress">
      <HStack justify="space-between"><Text size="caption" tone="secondary">本阶段进度</Text><Text size="caption" weight="medium" tabular>{session.progress.submitted}/{session.progress.expected}</Text></HStack>
      <div className="voting-progress-track"><span style={{ width: `${value}%` }} /></div>
    </div>
  )
}

function PhaseBody({ session, onDecide }: { session: VotingSession; onDecide: (reportId: string, violation: boolean, reason: string) => Promise<void> }) {
  return (
    <>
      <div className="voting-stage-heading">
        <div><Text size="caption" tone="tertiary">当前阶段</Text><Text size="title3" weight="semibold">{VOTING_PHASE_LABELS[session.phase]}</Text></div>
        <Text size="callout" tone="secondary">{phaseDescription(session.phase)}</Text>
      </div>
      <Items session={session} />
      <PrivateCollections session={session} />
      <Campaigns session={session} />
      {session.status === 'awaiting_human' || isReviewPhase(session.phase) ? <Reports session={session} onDecide={onDecide} /> : null}
      {session.result ? <Result session={session} /> : null}
    </>
  )
}

function Items({ session }: { session: VotingSession }) {
  if (!session.items.length) return <EmptyStage text={session.phase === 'submission' ? '模型正在独立提交条目，收齐或截止后才公开正文。' : '当前没有有效条目。'} />
  return (
    <section className="voting-section">
      <SectionTitle icon="doc.text" title="提交条目" count={session.items.filter((item) => fieldText(item, 'state') === 'active').length} />
      <div className="voting-items">
        {session.items.map((item, index) => {
          const state = fieldText(item, 'state', 'status') || 'active'
          const participant = participantFor(session, item)
          const slot = fieldNumber(item, 'slot') || index + 1
          return (
            <article key={fieldText(item, 'id') || String(index)} className={`voting-item ${state}`}>
              <HStack gap={8}>
                {participant ? <Text size="caption" weight="semibold" tone="text">{participant.name}</Text> : null}
                <Text size="footnote" tone="tertiary">槽位 {slot}</Text>
                <span className="voting-spacer" />
                {fieldNumber(item, 'locked_round') ? <Text size="footnote" tone="secondary">第 {fieldNumber(item, 'locked_round')} 轮锁定</Text> : null}
                {itemExitLabel(session, fieldText(item, 'id')) ? <Text size="footnote" tone="danger">{itemExitLabel(session, fieldText(item, 'id'))}</Text> : null}
                <span className={`voting-state ${state}`}>{statusLabel(state)}</span>
              </HStack>
              <Text size="callout" lines={8}>{fieldText(item, 'text', 'content', 'summary', 'proposal') || '服务端暂未公开条目正文。'}</Text>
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

function PrivateCollections({ session }: { session: VotingSession }) {
  const challengeVisible = phaseIndex(session.phase) > phaseIndex('challenge')
  const replyVisible = phaseIndex(session.phase) > phaseIndex('reply')
  return (
    <div className="voting-private-grid">
      <Collection name="质疑" icon="exclamationmark.bubble" rows={session.challenges} visible={challengeVisible} progress={session.progress} session={session} />
      <Collection name="回复" icon="arrowshape.turn.up.left" rows={session.replies} visible={replyVisible} progress={session.progress} session={session} />
      <Ballots session={session} roundKey="1" title="第一轮票型" />
      <Ballots session={session} roundKey="2" title="第二轮票型" />
    </div>
  )
}

function Collection({ name, icon, rows, visible, progress, session }: { name: string; icon: string; rows: VotingRecord[]; visible: boolean; progress: VotingSession['progress']; session: VotingSession }) {
  return (
    <section className="voting-collection">
      <SectionTitle icon={icon} title={name} count={rows.length} />
      {visible ? (rows.length ? rows.map((row, index) => <CollectionRow key={fieldText(row, 'id') || `${name}-${index}`} row={row} session={session} />) : <Text size="footnote" tone="tertiary">本阶段没有{name}。</Text>) : (
        <div className="voting-private-count"><Icon name="lock" size={12} color="var(--tertiary)" /><span>已提交</span><Text size="caption" weight="semibold" tabular>{progress.submitted}/{progress.expected}</Text><span>收齐后公开</span></div>
      )}
    </section>
  )
}

function CollectionRow({ row, session }: { row: VotingRecord; session: VotingSession }) {
  const participant = participantFor(session, row)
  const itemId = fieldText(row, 'item_id')
  const item = session.items.find((candidate) => fieldText(candidate, 'id') === itemId)
  const point = fieldText(row, 'point')
  const basis = fieldText(row, 'basis')
  const first = fieldText(row, 'first')
  const second = fieldText(row, 'second')
  const unanswered = row.unanswered === true
  return (
    <div className="voting-collection-row">
      <HStack gap={6}><Text size="footnote" weight="semibold" tone="secondary">{participant?.name || '模型'}</Text>{item ? <Text size="footnote" tone="tertiary" truncate>· {fieldText(item, 'text')}</Text> : null}<span className="voting-spacer" />{unanswered ? <span className="voting-unanswered">未回复</span> : null}</HStack>
      {point ? <Text size="callout">{point}</Text> : null}
      {basis ? <Text size="footnote" tone="secondary">依据：{basis}</Text> : null}
      {first || second ? <Text size="callout">{first}{first && second ? ' ' : ''}{second}</Text> : null}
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
  const counts = asRecord(round.counts)
  const abstentions = asRecord(round.abstentions)
  const rows = session.items
    .map((item) => ({ id: fieldText(item, 'id'), record: asRecord(counts[fieldText(item, 'id')]) }))
    .filter((row) => row.id && Object.keys(row.record).length > 0)
  if (!opened) {
    const phase = `ballot_${roundKey}` as VotingPhase
    const submitted = session.phase === phase || phaseIndex(session.phase) > phaseIndex(phase) ? session.progress.submitted : 0
    return (
      <section className="voting-collection">
        <SectionTitle icon="checkmark.seal" title={title} count={0} />
        <div className="voting-private-count"><Icon name="lock" size={12} color="var(--tertiary)" /><span>已提交</span><Text size="caption" weight="semibold" tabular>{submitted}/{session.progress.expected}</Text><span>开票后公开</span></div>
      </section>
    )
  }
  return (
    <section className="voting-collection">
      <SectionTitle icon="checkmark.seal" title={title} count={rows.length} />
      <Text size="footnote" tone="tertiary">实际投票 {people} 人</Text>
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
                <Text size="footnote" tone="text" truncate className="voting-count-copy">{itemText(session, id)}</Text>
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

function Campaigns({ session }: { session: VotingSession }) {
  const visible = phaseIndex(session.phase) > phaseIndex('campaign')
  if (!session.campaigns.length && phaseIndex(session.phase) < phaseIndex('campaign')) return null
  return (
    <section className="voting-section">
      <SectionTitle icon="megaphone" title="竞选" count={session.campaigns.length} />
      {visible || session.campaigns.length ? session.campaigns.map((row, index) => <CollectionRow key={fieldText(row, 'id') || String(index)} row={row} session={session} />) : <Text size="footnote" tone="tertiary">竞选内容在截止后公开。</Text>}
    </section>
  )
}

function Reports({ session, onDecide }: { session: VotingSession; onDecide: (reportId: string, violation: boolean, reason: string) => Promise<void> }) {
  if (!session.reports.length && session.status !== 'awaiting_human') return null
  return (
    <section className="voting-section voting-reviews">
      <SectionTitle icon="shield.lefthalf.filled" title="举报与裁定" count={session.reports.length} />
      {session.reports.length ? session.reports.map((report, index) => <Report key={fieldText(report, 'id') || String(index)} report={report} session={session} onDecide={onDecide} />) : <Text size="footnote" tone="tertiary">当前阶段没有待处理的举报。</Text>}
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
  const voting = status === 'pending'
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
      <div className="voting-report-quote"><Text size="callout">{fieldText(original, 'text', 'point', 'first') || pretty(original)}</Text></div>
      {Object.keys(votes).length ? <Text size="footnote" tone="tertiary">三模型表决：{Object.entries(votes).map(([id, vote]) => `${session.participants.find((participant) => participant.id === id)?.name || id.slice(-6)}=${vote === true ? '同意' : vote === false ? '反对' : '缺席'}`).join(' · ')}</Text> : null}
      {voting ? <Text size="footnote" tone="tertiary">另外三名模型正在表决。</Text> : null}
      {awaitingHuman ? (
        <div className="voting-decision">
          <input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="裁定理由（可选）" maxLength={500} />
          <Button kind="destructive" disabled={busy} onClick={() => decide(true)}>{busy ? '提交中…' : '判定违规'}</Button>
          <Button kind="secondary" disabled={busy} onClick={() => decide(false)}>判定未违规</Button>
        </div>
      ) : decided ? <Text size="footnote" tone={status === 'violation' ? 'danger' : 'tertiary'}>已裁定：{status === 'violation' ? '违规' : status === 'cleared' ? '未违规' : '三模型未一致，举报驳回'}{fieldText(decision, 'reason') ? ` · ${fieldText(decision, 'reason')}` : ''}</Text> : null}
    </article>
  )
}

function Result({ session }: { session: VotingSession }) {
  const store = useStore()
  const [exporting, setExporting] = useState(false)
  const result = session.result!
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
    } finally {
      setExporting(false)
    }
  }
  return (
    <section className="voting-result">
      <HStack justify="space-between" align="center"><SectionTitle icon="checkmark.seal.fill" title="最终结果" count={null} /><Button kind="secondary" disabled={exporting} onClick={download}>{exporting ? '正在导出…' : '导出完整 JSON'}</Button></HStack>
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
      <SectionTitle icon="list.number" title="审计记录" count={rounds.length + session.rejections.length} />
      {rounds.map(([key, round]) => (
        <details key={key} className="voting-audit-details">
          <summary>第 {key} 轮 · {fieldText(round, 'status', 'phase') || '已记录'}</summary>
          <pre>{pretty(round)}</pre>
        </details>
      ))}
      {session.rejections.length ? <details className="voting-audit-details"><summary>结构拒收 · {session.rejections.length}</summary><pre>{pretty(session.rejections)}</pre></details> : null}
    </section>
  )
}

function SectionTitle({ icon, title, count }: { icon: string; title: string; count: number | null }) {
  return <HStack gap={7} className="voting-section-title"><Icon name={icon} size={13} color="var(--secondary)" /><Text size="caption" weight="semibold" tone="text">{title}</Text>{count !== null ? <Text size="footnote" tone="tertiary" tabular>{count}</Text> : null}</HStack>
}

function StatusBadge({ session }: { session: VotingSession }) {
  const mode = session.mode === 'report_votes' ? '三模型举报表决' : null
  return <span className={`voting-status ${session.status}`}>{STATUS_LABELS[session.status]} · {mode || VOTING_PHASE_LABELS[session.phase]}</span>
}

function StatusDot({ status }: { status: VotingSession['status'] }) {
  return <span className={`voting-status-dot ${status}`} aria-hidden />
}

function Countdown({ deadline }: { deadline: string | null }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!deadline) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [deadline])
  if (!deadline) return null
  const seconds = Math.max(0, Math.floor((new Date(deadline).getTime() - now) / 1000))
  const minutes = Math.floor(seconds / 60)
  const rest = String(seconds % 60).padStart(2, '0')
  return <Text size="caption" tone="tertiary" tabular>剩余 {minutes}:{rest}</Text>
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

function phaseDescription(phase: VotingPhase) {
  return ({
    submission: '各 Bot 独立提交结论，默认 2–3 条，最多 5 条且可留空；每条不超过 50 字。',
    abstention_1: '模型可选择弃权；弃权声明会逐个公开。',
    ballot_1: '模型基于全部合法提交进行第一轮独立投票。',
    challenge: '模型可对候选条目提出质疑，截止前只显示数量。',
    challenge_review: '质疑已公开，正在收集对质疑的举报。',
    reply: '模型针对质疑作出回复，截止前只显示数量。',
    reply_review: '回复已公开，正在收集对回复的举报。',
    campaign: '排名靠前的模型可进行最终竞选陈述。',
    campaign_review: '竞选内容已公开，正在收集举报。',
    abstention_2: '第二次弃权窗口，弃权声明逐个公开。',
    ballot_2: '结合质疑、回复和竞选进行最终投票。',
    complete: '服务端已封存结果与完整审计。',
  } satisfies Record<VotingPhase, string>)[phase]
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
