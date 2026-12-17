/** The server-managed four-model voting protocol. The backend owns every phase transition and ballot. */
export const VOTING_PHASES = [
  'draft',
  'quality_review',
  'quality_correction',
  'submission',
  'abstention_1',
  'ballot_1',
  'challenge',
  'challenge_review',
  'reply',
  'reply_review',
  'revision',
  'campaign',
  'campaign_review',
  'abstention_2',
  'ballot_2',
  'complete',
] as const

export type VotingPhase = typeof VOTING_PHASES[number]
export type VotingStatus = 'running' | 'awaiting_human' | 'complete' | 'stopped'

export const voteEnded = (status: VotingStatus) => status === 'complete' || status === 'stopped'

export const VOTING_PHASE_LABELS: Record<VotingPhase, string> = {
  draft: '起草结论',
  quality_review: '质量审查',
  quality_correction: '草稿修正',
  submission: '提交结论',
  abstention_1: '首轮表态',
  ballot_1: '第一轮投票',
  challenge: '质疑',
  challenge_review: '质疑审核',
  reply: '回复',
  reply_review: '回复审核',
  revision: '回复后修订',
  campaign: '竞选',
  campaign_review: '竞选审核',
  abstention_2: '次轮表态',
  ballot_2: '第二轮投票',
  complete: '完成',
}

export interface VotingParticipant {
  id: string
  name: string
  model_id: string
}

export interface VotingProgress {
  submitted: number
  expected: number
}

/** Only accepted entries count towards completion. A dispatched request is distinct from a waiting one. */
export interface VotingActivity {
  state: 'queued' | 'running' | 'retrying' | 'completed' | 'failed' | 'stopped'
  attempt: number
  reason: string
  started_at: string
  submitted_at: string
}

export interface VotingStage {
  phase: VotingPhase
  mode: string
  actors: string[]
  completed: string[]
  pending: string[]
  failures: Record<string, number>
  report_id: string | null
}

export type VotingRecord = Record<string, unknown>

export interface VotingSession {
  id: string
  revision: number
  activity: Record<string, VotingActivity>
  group_id: string
  topic: string
  participants: VotingParticipant[]
  phase: VotingPhase
  status: VotingStatus
  mode: string
  deadline: string | null
  stage: VotingStage
  progress: VotingProgress
  pending_report_id: string | null
  submissions: Record<string, VotingRecord>
  items: VotingRecord[]
  rounds: Record<string, VotingRecord>
  challenges: VotingRecord[]
  replies: VotingRecord[]
  campaigns: VotingRecord[]
  reports: VotingRecord[]
  rejections: VotingRecord[]
  result: VotingRecord | null
  phase_seconds?: number
  created_at?: string
  stopped_at?: string
  /** The user message a Bot was authorized to turn into this group vote. */
  source_message_id: string | null
  /** The Bot that started this group vote; null for a user-started vote. */
  initiator_bot_id: string | null
  /** How many conclusions have been submitted so far. */
  submitted_item_count: number
  /** Items removed by a human violation decision, with `report_id` back to the report. */
  exits: VotingRecord[]
  /** Accepted post-reply revisions, oldest first. */
  revisions: VotingRecord[]
  /** Protocol 2 adds private drafting, versioned entries and correction before the first ballot. */
  protocol: 1 | 2
}

export const asRecord = (value: unknown): VotingRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as VotingRecord : {}

export const asRows = (value: unknown): VotingRecord[] =>
  Array.isArray(value) ? value.filter((item): item is VotingRecord => item !== null && typeof item === 'object' && !Array.isArray(item)) : []

export const fieldText = (row: VotingRecord, ...keys: string[]) => {
  for (const key of keys) {
    const value = row[key]
    if (typeof value === 'string' && value.trim()) return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

export const fieldNumber = (row: VotingRecord, key: string, fallback = 0) => {
  const value = row[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

const phaseOf = (value: unknown): VotingPhase =>
  typeof value === 'string' && (VOTING_PHASES as readonly string[]).includes(value) ? value as VotingPhase : 'submission'

export const PRIVATE_VOTING_PHASES = ['draft', 'quality_review', 'quality_correction'] as const
export const isPrivateVotingPhase = (phase: VotingPhase) => (PRIVATE_VOTING_PHASES as readonly VotingPhase[]).includes(phase)
export const VERSIONED_VOTING_PHASES = ['draft', 'quality_review', 'quality_correction', 'revision'] as const
export const isVersionedVotingPhase = (phase: VotingPhase) => (VERSIONED_VOTING_PHASES as readonly VotingPhase[]).includes(phase)

const statusOf = (value: unknown): VotingStatus =>
  value === 'awaiting_human' || value === 'complete' || value === 'stopped' ? value : 'running'


export type VotingPermissionStatus = 'pending' | 'approved' | 'rejected'

export interface VotingPermissionRequest {
  id: string
  group_id: string
  bot_id: string
  source_message_id: string
  topic: string
  status: VotingPermissionStatus
  created_at: string | null
  bot_ids: string[]
  session_id: string | null
  decided_at: string | null
}

export interface VotingPermissions {
  granted_bot_ids: string[]
  requests: VotingPermissionRequest[]
}

const stringIds = (value: unknown) =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())) : []

const permissionStatus = (value: unknown): VotingPermissionStatus =>
  value === 'approved' || value === 'rejected' ? value : 'pending'

export function normalizeVotingPermissions(value: unknown): VotingPermissions {
  const raw = asRecord(value)
  const requests = asRows(raw.requests).flatMap((entry) => {
    const id = fieldText(entry, 'id')
    const groupId = fieldText(entry, 'group_id', 'groupId')
    const botId = fieldText(entry, 'bot_id', 'botId')
    if (!id || !groupId || !botId) return []
    return [{
      id,
      group_id: groupId,
      bot_id: botId,
      source_message_id: fieldText(entry, 'source_message_id', 'sourceMessageId'),
      topic: fieldText(entry, 'topic') || '未命名投票',
      status: permissionStatus(entry.status),
      created_at: fieldText(entry, 'created_at', 'createdAt') || null,
      bot_ids: stringIds(entry.bot_ids ?? entry.botIds),
      session_id: fieldText(entry, 'session_id', 'sessionId') || null,
      decided_at: fieldText(entry, 'decided_at', 'decidedAt') || null,
    }]
  })
  return { granted_bot_ids: stringIds(raw.granted_bot_ids ?? raw.grantedBotIds), requests }
}

/** Accepts either a snapshot or `{ session: snapshot }`, filling fields the browser can render independently. */
export function normalizeVotingSession(value: unknown): VotingSession | null {
  const outer = asRecord(value)
  const raw = asRecord(outer.session && typeof outer.session === 'object' ? outer.session : outer)
  const id = fieldText(raw, 'id')
  if (!id) return null
  const participants = asRows(raw.participants).flatMap((entry) => {
    const participantId = fieldText(entry, 'id', 'bot_id')
    return participantId ? [{
      id: participantId,
      name: fieldText(entry, 'name') || participantId,
      model_id: fieldText(entry, 'model_id', 'model'),
    }] : []
  })
  const rawStage = asRecord(raw.stage)
  const progress = asRecord(raw.progress)
  const rounds = asRecord(raw.rounds)
  const submissions = asRecord(raw.submissions)
  const result = raw.result === null || raw.result === undefined ? null : asRecord(raw.result)
  const items = asRows(raw.items)
  const phase = statusOf(raw.status) === 'complete' ? 'complete' : phaseOf(raw.phase)
  const protocol = raw.protocol === 2 || isVersionedVotingPhase(phase)
    || items.some((item) => fieldNumber(item, 'version', 1) > 1)
    || Object.values(rounds).some((round) => Object.keys(asRecord(asRecord(round).item_versions)).length > 0)
    || asRows(raw.revisions).length > 0 ? 2 : 1
  const ids = (value: unknown) => Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
    : []
  const failures = Object.fromEntries(Object.entries(asRecord(rawStage.failures)).flatMap(([key, value]) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? [[key, value]] : []))
  const activity = Object.fromEntries(Object.entries(asRecord(raw.activity)).flatMap(([id, value]) => {
    const row = asRecord(value)
    const state = row.state
    if (state !== 'queued' && state !== 'running' && state !== 'retrying' && state !== 'completed' && state !== 'failed' && state !== 'stopped') return []
    return [[id, {
      state, attempt: fieldNumber(row, 'attempt'), reason: fieldText(row, 'reason'),
      started_at: fieldText(row, 'started_at'), submitted_at: fieldText(row, 'submitted_at'),
    } satisfies VotingActivity]]
  }))
  return {
    id,
    revision: fieldNumber(raw, 'revision'),
    activity,
    group_id: fieldText(raw, 'group_id', 'groupId'),
    topic: fieldText(raw, 'topic') || '未命名投票',
    participants,
    phase,
    status: statusOf(raw.status),
    mode: fieldText(raw, 'mode') || 'collect',
    deadline: typeof raw.deadline === 'string' && raw.deadline.trim() ? raw.deadline : null,
    stage: {
      phase: statusOf(raw.status) === 'complete' ? 'complete' : phaseOf(rawStage.phase ?? raw.phase),
      mode: fieldText(rawStage, 'mode') || fieldText(raw, 'mode') || 'collect',
      actors: ids(rawStage.actors),
      completed: ids(rawStage.completed),
      pending: ids(rawStage.pending),
      failures,
      report_id: fieldText(rawStage, 'report_id') || null,
    },
    progress: {
      submitted: fieldNumber(progress, 'submitted'),
      expected: fieldNumber(progress, 'expected', participants.length),
    },
    pending_report_id: fieldText(raw, 'pending_report_id') || null,
    submissions: Object.fromEntries(Object.entries(submissions).map(([key, item]) => [key, asRecord(item)])),
    items,
    rounds: Object.fromEntries(Object.entries(rounds).flatMap(([key, item]) => {
      const round = asRecord(item)
      return Object.keys(round).length ? [[key, round]] : []
    })),
    challenges: asRows(raw.challenges),
    replies: asRows(raw.replies),
    campaigns: asRows(raw.campaigns),
    reports: asRows(raw.reports),
    rejections: asRows(raw.rejections),
    result,
    ...(typeof raw.phase_seconds === 'number' ? { phase_seconds: raw.phase_seconds } : {}),
    ...(typeof raw.created_at === 'string' ? { created_at: raw.created_at } : {}),
    ...(typeof raw.stopped_at === 'string' ? { stopped_at: raw.stopped_at } : {}),
    source_message_id: fieldText(raw, 'source_message_id', 'sourceMessageId') || null,
    initiator_bot_id: fieldText(raw, 'initiator_bot_id', 'initiatorBotId') || null,
    submitted_item_count: fieldNumber(raw, 'submitted_item_count'),
    exits: asRows(raw.exits),
    revisions: asRows(raw.revisions),
    protocol,
  }
}

export function normalizeVotingSessions(value: unknown): VotingSession[] {
  const raw = asRecord(value)
  const source = Array.isArray(raw.sessions) ? raw.sessions : Array.isArray(value) ? value : []
  return source.flatMap((item) => {
    const session = normalizeVotingSession(item)
    return session ? [session] : []
  })
}

export const isReviewPhase = (phase: VotingPhase) =>
  phase === 'challenge_review' || phase === 'reply_review' || phase === 'campaign_review'

export const phaseIndex = (phase: VotingPhase) => Math.max(0, VOTING_PHASES.indexOf(phase))

export const itemVersion = (item: VotingRecord) => fieldNumber(item, 'version', 1) || 1

export function roundItemVersion(session: VotingSession, round: string, itemId: string) {
  return fieldNumber(asRecord(asRecord(session.rounds[round]).item_versions), itemId, itemVersion(asRecord(session.items.find((item) => fieldText(item, 'id') === itemId))))
}

export function roundItemText(session: VotingSession, round: string, itemId: string) {
  const text = asRecord(asRecord(session.rounds[round]).item_texts)[itemId]
  return typeof text === 'string' && text ? text : fieldText(session.items.find((item) => fieldText(item, 'id') === itemId) ?? {}, 'text', 'content', 'summary') || itemId
}

/** The text a participant saw at a recorded item version, falling back to current text for legacy records. */
export function itemTextAtVersion(session: VotingSession, itemId: string, version?: number) {
  const item = session.items.find((row) => fieldText(row, 'id') === itemId)
  if (!item) return itemId
  const current = itemVersion(item)
  if (version === undefined || version === current) return fieldText(item, 'text', 'content', 'summary') || itemId
  for (const round of ['1', '2']) {
    if (roundItemVersion(session, round, itemId) === version) return roundItemText(session, round, itemId)
  }
  const to = session.revisions.find((row) => fieldText(row, 'item_id') === itemId && fieldNumber(row, 'to_version') === version)
  if (to) return fieldText(to, 'after')
  const from = session.revisions.find((row) => fieldText(row, 'item_id') === itemId && fieldNumber(row, 'from_version') === version)
  if (from) return fieldText(from, 'before')
  return fieldText(item, 'text', 'content', 'summary') || itemId
}

/** An unclarified reply keeps an active item eligible, or records one that actually reached round two. */
export function unclarifiedItemLabel(session: VotingSession, itemId: string) {
  const item = session.items.find((row) => fieldText(row, 'id') === itemId)
  if (!item || !session.replies.some((reply) => fieldText(reply, 'item_id') === itemId && fieldText(reply, 'disposition') === 'unclarified')) return ''
  const state = fieldText(item, 'state', 'status') || 'active'
  const inSecondRound = Object.hasOwn(asRecord(asRecord(session.rounds['2']).item_versions), itemId)
  return state === 'active' || inSecondRound ? '未澄清 · 次轮仍为有效候选' : '未澄清'
}