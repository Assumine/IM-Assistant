export const PROPOSAL_PHASES = ['draft', 'reading', 'discussion', 'review_collect', 'review', 'frozen', 'published'] as const
export type ProposalPhase = (typeof PROPOSAL_PHASES)[number]

export const EDIT_KINDS = ['replace', 'append', 'delete', 'keep', 'defer'] as const
export type EditKind = (typeof EDIT_KINDS)[number]

export const STANCES = ['agree', 'disagree', 'unsure'] as const
export type Stance = (typeof STANCES)[number]

export const ANNOTATION_KINDS = ['addition', 'challenge'] as const
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number]

export type ProposalTime = string | number | null

export interface ProposalAnchor {
  id: string
  text: string
  version: number
}

export interface ProposalSentence extends ProposalAnchor {
  state: string
}

export interface ProposalParagraph {
  id: string
  sentences: ProposalSentence[]
}

export interface ProposalSpan {
  sentence_id: string
  start: number
  end: number
  text: string
  version: number
  replacement?: string
}

export interface ProposalAnnotation {
  id: string
  author_id: string
  sentence_ids: string[]
  anchors: ProposalAnchor[]
  span?: ProposalSpan
  kind: AnnotationKind
  text: string
  basis: string
  suggestion: string
  issue_id: string | null
  cycle: string
  status: string
  at: ProposalTime
  new_problem?: string
  previous_annotation_id?: string
  successor_id?: string
}

export interface IssueProposal {
  version: number
  kind: EditKind
  text: string
  basis: string
  anchors: ProposalAnchor[]
  author_id: string
  voters?: string[]
}

export interface IssueStance {
  version: number
  stance: Stance
  at: ProposalTime
}

export interface IssueMessage {
  author_id: string
  text: string
  at: ProposalTime
}

export interface IssueTurn {
  actor_id: string
  stage: string
  deadline: ProposalTime
  expired?: boolean
}

export interface ProposalVoteOption {
  id: string
  label: string
  kind?: string
  text?: string
  basis?: string
  anchors?: ProposalAnchor[]
}

export interface ProposalIssue {
  id: string
  title: string
  annotation_ids: string[]
  sentence_ids: string[]
  status: string
  cycle: string
  proposal: IssueProposal | null
  stances: Record<string, IssueStance>
  messages: IssueMessage[]
  depends_on: string[]
  blocking: boolean
  writer_rejected?: boolean
  options: ProposalVoteOption[]
  attempts: number
  proposal_version?: number
  vote_id?: string
  reopens?: string
  merged_into?: string
  round_messages?: Record<string, number>
  discussion_anchors?: ProposalAnchor[]
  turn?: IssueTurn | null
  close_reason?: string
}

export interface ProposalVote {
  id: string
  issue_id: string
  options: ProposalVoteOption[]
  voters: string[]
  ballots: Record<string, string | null>
  counts: Record<string, number>
  threshold: number
  status: string
  winner_id: string | null
  deadline: ProposalTime
  depends_on: string[]
}

export interface ProposalActivity {
  id: string
  actor_id: string
  state: string
  slot: string
  started_at: ProposalTime
  finished_at: ProposalTime
  retry_at: ProposalTime
  reason: string | null
}

export interface ProposalActivityEntry extends ProposalActivity {
  slot: string
}

export interface ProposalHistoryEvent {
  action: string
  actor_id: string
  at: ProposalTime
  [key: string]: unknown
}

export interface ProposalSnapshot {
  id: string
  group_id: string
  title: string
  goal: string
  constraints: string
  writer_id: string
  member_ids: string[]
  include_owner: boolean
  phase_seconds: number
  draft_paragraphs: number
  phase: ProposalPhase
  auto_advance: boolean
  paused: boolean
  paused_at: ProposalTime
  revision: number
  body_revision: number
  frozen_body_revision: number | null
  deadline: ProposalTime
  created_at: ProposalTime
  published_at: ProposalTime
  paragraphs: ProposalParagraph[]
  annotations: ProposalAnnotation[]
  issues: ProposalIssue[]
  active_issue_id: string | null
  votes: ProposalVote[]
  history: ProposalHistoryEvent[]
  activity: Record<string, ProposalActivity>
}

export interface StanceSummary {
  voters: string[]
  agree: string[]
  disagree: string[]
  unsure: string[]
  unanswered: string[]
  counts: { agree: number; disagree: number; unsure: number; unanswered: number }
}

type Rec = Record<string, unknown>

export const asRecord = (value: unknown): Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {}

const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)
const num = (value: unknown, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const optionalNum = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const boolean = (value: unknown, fallback = false) => (typeof value === 'boolean' ? value : fallback)
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const strings = (value: unknown): string[] => rows(value).filter((item): item is string => typeof item === 'string')
const timeValue = (value: unknown): ProposalTime =>
  typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? value : null
const unique = (items: string[]) => [...new Set(items)]

function normalizeAnchor(raw: unknown): ProposalAnchor {
  const row = asRecord(raw)
  return { id: str(row.id), text: str(row.text), version: num(row.version, 1) }
}

function normalizeSentence(raw: unknown): ProposalSentence {
  const row = asRecord(raw)
  return { ...normalizeAnchor(row), state: str(row.state, 'active') }
}

function normalizeProposalEdit(raw: unknown): IssueProposal | null {
  if (raw === null || raw === undefined) return null
  const row = asRecord(raw)
  if (!row || Object.keys(row).length === 0) return null
  const kind = str(row.kind) as EditKind
  return {
    version: num(row.version, 1),
    kind: EDIT_KINDS.includes(kind) ? kind : 'replace',
    text: str(row.text),
    basis: str(row.basis),
    anchors: rows(row.anchors).map(normalizeAnchor),
    author_id: str(row.author_id),
    ...(Array.isArray(row.voters) ? { voters: strings(row.voters) } : {}),
  }
}

function normalizeNumberRecord(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(asRecord(raw))) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

function normalizeBallots(raw: unknown): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(asRecord(raw))) {
    if (value === null || typeof value === 'string') out[key] = value
  }
  return out
}

function normalizeStances(raw: unknown): Record<string, IssueStance> {
  const out: Record<string, IssueStance> = {}
  for (const [actor, value] of Object.entries(asRecord(raw))) {
    const row = asRecord(value)
    const stance = str(row.stance)
    if (!STANCES.includes(stance as Stance)) continue
    out[actor] = { version: num(row.version, 0), stance: stance as Stance, at: timeValue(row.at) }
  }
  return out
}

function normalizeVoteOption(raw: unknown): ProposalVoteOption {
  const row = asRecord(raw)
  return {
    id: str(row.id),
    label: str(row.label),
    ...(typeof row.kind === 'string' ? { kind: row.kind } : {}),
    ...(typeof row.text === 'string' ? { text: row.text } : {}),
    ...(typeof row.basis === 'string' ? { basis: row.basis } : {}),
    ...(Array.isArray(row.anchors) ? { anchors: rows(row.anchors).map(normalizeAnchor) } : {}),
  }
}

function normalizeSpan(raw: unknown): ProposalSpan | null {
  const row = asRecord(raw)
  const sentenceId = str(row.sentence_id)
  const text = str(row.text)
  const start = num(row.start, -1)
  const end = num(row.end, -1)
  if (!sentenceId || start < 0 || end < start) return null
  return {
    sentence_id: sentenceId,
    start,
    end,
    text,
    version: num(row.version, 1),
    ...(typeof row.replacement === 'string' ? { replacement: row.replacement } : {}),
  }
}

function normalizeAnnotation(raw: unknown): ProposalAnnotation {
  const row = asRecord(raw)
  const kind = str(row.kind)
  const span = normalizeSpan(row.span)
  return {
    id: str(row.id),
    author_id: str(row.author_id),
    sentence_ids: strings(row.sentence_ids),
    anchors: rows(row.anchors).map(normalizeAnchor),
    ...(span ? { span } : {}),
    kind: kind === 'challenge' ? 'challenge' : 'addition',
    text: str(row.text),
    basis: str(row.basis),
    suggestion: str(row.suggestion),
    issue_id: typeof row.issue_id === 'string' ? row.issue_id : null,
    cycle: str(row.cycle, 'initial'),
    status: str(row.status, 'open'),
    at: timeValue(row.at),
    ...(typeof row.new_problem === 'string' ? { new_problem: row.new_problem } : {}),
    ...(typeof row.previous_annotation_id === 'string' ? { previous_annotation_id: row.previous_annotation_id } : {}),
    ...(typeof row.successor_id === 'string' ? { successor_id: row.successor_id } : {}),
  }
}

function normalizeTurn(raw: unknown): IssueTurn | null {
  if (raw === null || raw === undefined) return null
  const row = asRecord(raw)
  const actorId = str(row.actor_id)
  const stage = str(row.stage)
  if (!actorId || !stage) return null
  return {
    actor_id: actorId,
    stage,
    deadline: timeValue(row.deadline),
    ...(row.expired === true ? { expired: true } : {}),
  }
}

function normalizeIssue(raw: unknown): ProposalIssue {
  const row = asRecord(raw)
  const proposal = normalizeProposalEdit(row.proposal)
  const turn = normalizeTurn(row.turn)
  return {
    id: str(row.id),
    title: str(row.title),
    annotation_ids: strings(row.annotation_ids),
    sentence_ids: strings(row.sentence_ids),
    status: str(row.status, 'queued'),
    cycle: str(row.cycle, 'initial'),
    proposal,
    stances: normalizeStances(row.stances),
    messages: rows(row.messages).map((item) => {
      const message = asRecord(item)
      return { author_id: str(message.author_id), text: str(message.text), at: timeValue(message.at) }
    }),
    depends_on: strings(row.depends_on),
    blocking: boolean(row.blocking),
    ...(row.writer_rejected === true ? { writer_rejected: true } : {}),
    options: rows(row.options).map(normalizeVoteOption),
    attempts: num(row.attempts),
    ...(typeof row.proposal_version === 'number' ? { proposal_version: row.proposal_version } : {}),
    ...(typeof row.vote_id === 'string' ? { vote_id: row.vote_id } : {}),
    ...(typeof row.reopens === 'string' ? { reopens: row.reopens } : {}),
    ...(typeof row.merged_into === 'string' ? { merged_into: row.merged_into } : {}),
    ...(row.round_messages && typeof row.round_messages === 'object' ? { round_messages: normalizeNumberRecord(row.round_messages) } : {}),
    ...(Array.isArray(row.discussion_anchors) ? { discussion_anchors: rows(row.discussion_anchors).map(normalizeAnchor) } : {}),
    ...(turn ? { turn } : {}),
    ...(typeof row.close_reason === 'string' && row.close_reason ? { close_reason: row.close_reason } : {}),
  }
}

function normalizeVote(raw: unknown): ProposalVote {
  const row = asRecord(raw)
  return {
    id: str(row.id),
    issue_id: str(row.issue_id),
    options: rows(row.options).map(normalizeVoteOption),
    voters: strings(row.voters),
    ballots: normalizeBallots(row.ballots),
    counts: normalizeNumberRecord(row.counts),
    threshold: num(row.threshold, 0),
    status: str(row.status, 'open'),
    winner_id: typeof row.winner_id === 'string' ? row.winner_id : null,
    deadline: timeValue(row.deadline),
    depends_on: strings(row.depends_on),
  }
}

function normalizeHistory(raw: unknown): ProposalHistoryEvent {
  const row = asRecord(raw)
  return {
    ...row,
    action: str(row.action),
    actor_id: str(row.actor_id, 'owner'),
    at: timeValue(row.at),
  } as ProposalHistoryEvent
}

function normalizeActivity(raw: unknown): Record<string, ProposalActivity> {
  const out: Record<string, ProposalActivity> = {}
  for (const [slot, value] of Object.entries(asRecord(raw))) {
    const row = asRecord(value)
    out[slot] = {
      id: str(row.id),
      actor_id: str(row.actor_id),
      state: str(row.state, 'unknown'),
      slot: str(row.slot, slot),
      started_at: timeValue(row.started_at),
      finished_at: timeValue(row.finished_at),
      retry_at: timeValue(row.retry_at),
      reason: typeof row.reason === 'string' ? row.reason : null,
    }
  }
  return out
}

export function normalizeProposal(raw: unknown): ProposalSnapshot | null {
  const row = asRecord(raw)
  const id = str(row.id)
  if (!id) return null
  const phase = str(row.phase) as ProposalPhase
  const constraints = typeof row.constraints === 'string'
    ? row.constraints
    : Array.isArray(row.constraints) ? strings(row.constraints).join('\n') : ''
  return {
    id,
    group_id: str(row.group_id),
    title: str(row.title),
    goal: str(row.goal),
    constraints,
    writer_id: str(row.writer_id),
    member_ids: strings(row.member_ids),
    include_owner: boolean(row.include_owner),
    phase_seconds: num(row.phase_seconds, 120),
    draft_paragraphs: num(row.draft_paragraphs, 3),
    phase: PROPOSAL_PHASES.includes(phase) ? phase : 'draft',
    auto_advance: boolean(row.auto_advance, true),
    paused: boolean(row.paused),
    paused_at: timeValue(row.paused_at),
    revision: num(row.revision),
    body_revision: num(row.body_revision),
    frozen_body_revision: optionalNum(row.frozen_body_revision),
    deadline: timeValue(row.deadline),
    created_at: timeValue(row.created_at),
    published_at: timeValue(row.published_at),
    paragraphs: rows(row.paragraphs).map((paragraph) => {
      const item = asRecord(paragraph)
      return { id: str(item.id), sentences: rows(item.sentences).map(normalizeSentence) }
    }),
    annotations: rows(row.annotations).map(normalizeAnnotation),
    issues: rows(row.issues).map(normalizeIssue),
    active_issue_id: typeof row.active_issue_id === 'string' ? row.active_issue_id : null,
    votes: rows(row.votes).map(normalizeVote),
    history: rows(row.history).map(normalizeHistory),
    activity: normalizeActivity(row.activity),
  }
}

export const PHASE_META: Record<ProposalPhase, { label: string; description: string; short: string }> = {
  draft: { label: '起草', short: '起草', description: '主写 Bot 与用户逐段完善正文，其他成员可同步评阅。' },
  reading: { label: '全文阅读', short: '阅读', description: '全员统一阅读全文，完成后自动按正文位置进入讨论。' },
  discussion: { label: '讨论与表态', short: '讨论', description: '质疑方与主写依次讨论；主写可拒绝质疑并升级为分歧，系统自动推进复核与投票。' },
  review_collect: { label: '复核收集', short: '收集', description: '集中收集新意见；结束时冻结这一轮复核名单。' },
  review: { label: '集中复核', short: '复核', description: '逐项复核冻结后的分歧；完成的拟稿进入正文冻结。' },
  frozen: { label: '冻结待发布', short: '冻结', description: '正文与复核清单已冻结；处理阻断和投票后即可发布。' },
  published: { label: '已发布', short: '发布', description: '方案已发布；需要调整时可基于原因重开指定议题。' },
}

export const ISSUE_CLOSE_REASON_LABELS: Record<string, string> = {
  no_draft: '未形成修改稿',
  missing_stances: '缺少表态',
  unconfirmed: '未达成确认',
  missing_material: '需要补充材料',
  no_vote_options: '缺少可投备选',
  insufficient_voters: '投票人数不足',
  stale_anchor: '正文已变化',
}

export const ISSUE_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  discussing: '讨论中',
  tentative: '首轮已同意',
  resolved: '已解决',
  decided: '投票已决',
  awaiting: '待补充',
  disputed: '已升级为分歧',
  information_needed: '信息不足',
  stale: '待重定位',
  ready_to_vote: '待自动投票',
  voting: '投票中',
  unresolved: '仍未决',
  merged: '已合并',
}

export const EDIT_KIND_LABELS: Record<EditKind, string> = {
  replace: '替换原文',
  append: '追加正文',
  delete: '删除原文',
  keep: '拒绝修改',
  defer: '暂不决策',
}

export const STANCE_LABELS: Record<Stance, string> = { agree: '同意', disagree: '不同意', unsure: '暂无法判断' }
export const CYCLE_LABELS: Record<string, string> = { initial: '首轮', review: '复核', backlog: '后续待办' }
export const ANNOTATION_KIND_LABELS: Record<AnnotationKind, string> = { addition: '补充', challenge: '质疑' }
export const ANNOTATION_STATUS_LABELS: Record<string, string> = {
  open: '待处理',
  stale: '原句已变化',
  needs_reanchor: '原句已删除',
  reanchored: '已重定位',
  resolved: '已解决',
}
export const ACTIVITY_STATE_LABELS: Record<string, string> = {
  running: '处理中',
  complete: '已完成',
  failed: '失败',
  interrupted: '已中断',
}

const PENDING_STATUSES = new Set(['queued', 'awaiting', 'disputed', 'information_needed', 'ready_to_vote', 'unresolved', 'stale'])
const FINISHED_STATUSES = new Set(['resolved', 'decided', 'merged'])
const EDITABLE_MEMBER_PHASES = new Set<ProposalPhase>(['draft', 'reading', 'review_collect'])

export const phaseLabel = (phase: string) => PHASE_META[phase as ProposalPhase]?.label ?? phase
export const phaseDescription = (phase: string) => PHASE_META[phase as ProposalPhase]?.description ?? ''
export const issueStatusLabel = (status: string, closeReason?: string | null) => {
  const reason = closeReason ? ISSUE_CLOSE_REASON_LABELS[closeReason] ?? closeReason : ''
  return reason || ISSUE_STATUS_LABELS[status] || status
}
export const editKindLabel = (kind: string) => EDIT_KIND_LABELS[kind as EditKind] ?? kind
export const stanceLabel = (stance: string) => STANCE_LABELS[stance as Stance] ?? stance
export const cycleLabel = (cycle: string) => CYCLE_LABELS[cycle] ?? cycle
export const annotationKindLabel = (kind: string) => ANNOTATION_KIND_LABELS[kind as AnnotationKind] ?? kind
export const annotationStatusLabel = (status: string) => ANNOTATION_STATUS_LABELS[status] ?? status
export const activityStateLabel = (state: string) => ACTIVITY_STATE_LABELS[state] ?? state

export function issueStatusToneFor(issue: Pick<ProposalIssue, 'status' | 'close_reason'>): 'neutral' | 'accent' | 'success' | 'attention' | 'danger' | 'muted' {
  if (issue.close_reason === 'missing_material' || issue.close_reason === 'stale_anchor') return 'danger'
  if (issue.close_reason) return 'attention'
  return issueStatusTone(issue.status)
}

export function issueTurnDeadline(issue: Pick<ProposalIssue, 'turn'>): ProposalTime {
  const turn = issue.turn
  if (!turn || turn.expired) return null
  return turn.deadline
}

export function issueTurnStageLabel(stage: string): string {
  if (stage.startsWith('stance:')) return `对 v${stage.slice('stance:'.length)} 表态`
  if (stage.startsWith('turn:')) return '讨论发言'
  return stage
}

export function issueStatusTone(status: string): 'neutral' | 'accent' | 'success' | 'attention' | 'danger' | 'muted' {
  if (status === 'discussing' || status === 'voting') return 'accent'
  if (status === 'tentative' || status === 'resolved' || status === 'decided') return 'success'
  if (status === 'disputed' || status === 'stale' || status === 'ready_to_vote') return 'attention'
  if (status === 'unresolved' || status === 'information_needed') return 'danger'
  if (status === 'merged') return 'muted'
  return 'neutral'
}

export function annotationStatusTone(status: string): 'neutral' | 'accent' | 'success' | 'attention' | 'danger' | 'muted' {
  if (status === 'resolved' || status === 'reanchored') return 'success'
  if (status === 'stale' || status === 'needs_reanchor') return 'danger'
  if (status === 'open') return 'accent'
  return 'neutral'
}

export function parseProposalTime(value: ProposalTime | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

export function formatDateTime(value: ProposalTime | undefined): string {
  const ms = parseProposalTime(value)
  if (ms === null) return '—'
  return new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

export function formatCountdown(value: ProposalTime | undefined, now: number): string {
  const ms = parseProposalTime(value)
  if (ms === null) return ''
  const diff = ms - now
  if (diff <= 0) return '已到期'
  const total = Math.ceil(diff / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

export function formatStageLimit(seconds: number): string {
  if (seconds >= 3600) return `${seconds / 3600} 小时`
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} 分钟`
  return `${seconds} 秒`
}

export function phaseIndex(phase: ProposalPhase): number {
  return PROPOSAL_PHASES.indexOf(phase)
}

export function proposalVoters(proposal: ProposalSnapshot): string[] {
  return unique([...proposal.member_ids, ...(proposal.include_owner ? ['owner'] : [])])
}

export function voteThreshold(voterCount: number): number {
  return Math.max(1, Math.floor(voterCount / 2) + 1)
}

export function issueVoters(proposal: ProposalSnapshot, issue: ProposalIssue): string[] {
  return issue.proposal?.voters?.length ? unique(issue.proposal.voters) : proposalVoters(proposal)
}

export function stanceSummary(proposal: ProposalSnapshot, issue: ProposalIssue): StanceSummary {
  const voters = issueVoters(proposal, issue)
  const version = issue.proposal?.version ?? -1
  const agree: string[] = []
  const disagree: string[] = []
  const unsure: string[] = []
  const unanswered: string[] = []
  for (const actor of voters) {
    const row = issue.stances[actor]
    if (!row || row.version !== version) unanswered.push(actor)
    else if (row.stance === 'agree') agree.push(actor)
    else if (row.stance === 'disagree') disagree.push(actor)
    else unsure.push(actor)
  }
  return { voters, agree, disagree, unsure, unanswered, counts: { agree: agree.length, disagree: disagree.length, unsure: unsure.length, unanswered: unanswered.length } }
}

export function activeIssue(proposal: ProposalSnapshot): ProposalIssue | null {
  return proposal.issues.find((issue) => issue.id === proposal.active_issue_id) ?? null
}

export function findIssue(proposal: ProposalSnapshot, id: string | null | undefined): ProposalIssue | null {
  return id ? proposal.issues.find((issue) => issue.id === id) ?? null : null
}

export function findVote(proposal: ProposalSnapshot, id: string | null | undefined): ProposalVote | null {
  return id ? proposal.votes.find((vote) => vote.id === id) ?? null : null
}

export function activeSentences(proposal: ProposalSnapshot): ProposalSentence[] {
  return proposal.paragraphs.flatMap((paragraph) => paragraph.sentences.filter((sentence) => sentence.state === 'active'))
}

export function allSentences(proposal: ProposalSnapshot): ProposalSentence[] {
  return proposal.paragraphs.flatMap((paragraph) => paragraph.sentences)
}

export function findSentence(proposal: ProposalSnapshot, id: string | null | undefined): ProposalSentence | null {
  if (!id) return null
  for (const paragraph of proposal.paragraphs) {
    const found = paragraph.sentences.find((sentence) => sentence.id === id)
    if (found) return found
  }
  return null
}

export function isContiguousSelection(proposal: ProposalSnapshot, ids: string[]): boolean {
  const order = activeSentences(proposal).map((sentence) => sentence.id)
  const indices = ids.map((id) => order.indexOf(id)).filter((index) => index >= 0).sort((a, b) => a - b)
  if (!indices.length || indices.length !== ids.length || new Set(ids).size !== ids.length) return false
  return indices.every((value, index) => index === 0 || value === indices[index - 1]! + 1)
}

export function sortByDocumentOrder(proposal: ProposalSnapshot, ids: string[]): string[] {
  const order = new Map(activeSentences(proposal).map((sentence, index) => [sentence.id, index]))
  return unique(ids).sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER))
}

export function pendingIssues(proposal: ProposalSnapshot): ProposalIssue[] {
  return proposal.issues.filter((issue) => PENDING_STATUSES.has(issue.status))
}

export function finishedIssues(proposal: ProposalSnapshot): ProposalIssue[] {
  return proposal.issues.filter((issue) => FINISHED_STATUSES.has(issue.status))
}

export function blockedIssues(proposal: ProposalSnapshot): ProposalIssue[] {
  return proposal.issues.filter((issue) => issue.blocking && !FINISHED_STATUSES.has(issue.status))
}

export function openVotes(proposal: ProposalSnapshot): ProposalVote[] {
  return proposal.votes.filter((vote) => vote.status === 'open')
}

export function canPublishProposal(proposal: ProposalSnapshot): boolean {
  return proposal.phase === 'frozen' && openVotes(proposal).length === 0 && blockedIssues(proposal).length === 0
}

export function canEditMembers(proposal: ProposalSnapshot): boolean {
  return EDITABLE_MEMBER_PHASES.has(proposal.phase)
}

export function canChangeWriter(proposal: ProposalSnapshot): boolean {
  return proposal.phase !== 'published'
}

export function canMergeIssue(proposal: ProposalSnapshot, issue: ProposalIssue): boolean {
  return issue.status === 'queued' && ['draft', 'reading', 'discussion', 'review_collect'].includes(proposal.phase)
}

export function canOpenVote(proposal: ProposalSnapshot, issue: ProposalIssue): boolean {
  return proposal.phase === 'frozen' && issue.status === 'ready_to_vote' && !proposal.votes.some((vote) => vote.issue_id === issue.id && vote.status === 'open')
}

export function canReopenIssue(proposal: ProposalSnapshot, issue: ProposalIssue): boolean {
  return ['frozen', 'published'].includes(proposal.phase) && openVotes(proposal).length === 0 && !['merged', 'voting'].includes(issue.status)
}

export function isProcessedIssue(issue: ProposalIssue): boolean {
  return !['queued', 'discussing', 'ready_to_vote', 'voting', 'merged'].includes(issue.status)
}

export interface SentenceClause {
  start: number
  end: number
  text: string
}

/** Split one sentence into editable clauses while keeping exact UTF-16 offsets for backend spans. */
export function splitSentenceClauses(text: string): SentenceClause[] {
  if (!text) return []
  const clauses: SentenceClause[] = []
  const push = (start: number, end: number) => {
    let left = start
    let right = end
    while (left < right && /\s/.test(text[left]!)) left += 1
    while (right > left && /\s/.test(text[right - 1]!)) right -= 1
    if (right > left) clauses.push({ start: left, end: right, text: text.slice(left, right) })
  }
  let segmentStart = 0
  let index = 0
  while (index < text.length) {
    const char = text[index]!
    let boundaryEnd = -1
    if ('，,；;：:'.includes(char)) {
      let next = index + 1
      while (next < text.length && '，,；;：:'.includes(text[next]!)) next += 1
      boundaryEnd = next
    } else if (char === '—' && text[index + 1] === '—') {
      let next = index + 2
      if (text[next] === '—') next += 1
      boundaryEnd = next
    }
    if (boundaryEnd > 0) {
      push(segmentStart, boundaryEnd)
      segmentStart = boundaryEnd
      index = boundaryEnd
    } else {
      index += 1
    }
  }
  push(segmentStart, text.length)
  return clauses.length ? clauses : [{ start: 0, end: text.length, text }]
}

export function composeSpanRevision(sentenceText: string, span: Pick<ProposalSpan, 'start' | 'end'>, replacement: string): string {
  const start = Math.max(0, Math.min(span.start, sentenceText.length))
  const end = Math.max(start, Math.min(span.end, sentenceText.length))
  return sentenceText.slice(0, start) + replacement + sentenceText.slice(end)
}

export function revisedSpanText(sentenceText: string, span: ProposalSpan, fullSuggestion: string): string {
  if (typeof span.replacement === 'string') return span.replacement
  const start = Math.max(0, Math.min(span.start, sentenceText.length))
  const end = Math.max(start, Math.min(span.end, sentenceText.length))
  const prefix = sentenceText.slice(0, start)
  const suffix = sentenceText.slice(end)
  if (fullSuggestion.startsWith(prefix) && fullSuggestion.endsWith(suffix) && fullSuggestion.length >= prefix.length + suffix.length) {
    return fullSuggestion.slice(prefix.length, fullSuggestion.length - suffix.length)
  }
  return span.text
}

export interface IssueDiscussionParticipants {
  writerId: string
  challengerIds: string[]
  primaryChallengerId: string | null
}

export function issueDiscussionParticipants(proposal: ProposalSnapshot, issue: ProposalIssue): IssueDiscussionParticipants {
  const annotationIds = new Set(issue.annotation_ids)
  const annotations = proposal.annotations.filter((annotation) => (
    annotationIds.has(annotation.id) || annotation.issue_id === issue.id
  ))
  const challengerIds = unique(annotations
    .map((annotation) => annotation.author_id)
    .filter((actorId) => Boolean(actorId) && actorId !== proposal.writer_id))
  if (!challengerIds.length) {
    for (const message of issue.messages) {
      if (message.author_id && message.author_id !== proposal.writer_id && !challengerIds.includes(message.author_id)) {
        challengerIds.push(message.author_id)
      }
    }
  }
  return {
    writerId: proposal.writer_id,
    challengerIds,
    primaryChallengerId: challengerIds[0] ?? null,
  }
}

export type IssueMessageRole = 'writer' | 'challenger' | 'owner' | 'other'

export function issueMessageRole(authorId: string, participants: IssueDiscussionParticipants): IssueMessageRole {
  if (authorId === participants.writerId) return 'writer'
  if (participants.challengerIds.includes(authorId)) return 'challenger'
  if (authorId === 'owner') return 'owner'
  return 'other'
}

export function activityEntries(proposal: ProposalSnapshot): ProposalActivityEntry[] {
  return Object.entries(proposal.activity)
    .map(([slot, job]) => ({ ...job, slot: job.slot || slot }))
    .sort((a, b) => (parseProposalTime(b.started_at) ?? 0) - (parseProposalTime(a.started_at) ?? 0))
}

export function activityWaitingRetry(job: ProposalActivity | null | undefined): boolean {
  return Boolean(job && job.state === 'running' && job.retry_at !== null)
}

export function activityLabelForSlot(slot: string): string {
  if (slot === 'draft') return '自动起草'
  if (slot.startsWith('annotation:')) return '正文评阅'
  if (slot.startsWith('issue:')) return '议题协作'
  if (slot.startsWith('vote:')) return '固定选项投票'
  return '模型协作'
}

export function activityBelongsToIssue(slot: string, issueId: string): boolean {
  return slot.startsWith('issue:') && slot.includes(issueId)
}

export function activityBelongsToVote(slot: string, voteId: string): boolean {
  return slot.startsWith(`vote:${voteId}:`)
}

export function splitSentenceText(text: string): string[] {
  const endings = /(?:[。！？!?]+|\.(?=[ \t\r\n]|$))[”’」』）)】\]"']*|\r?\n+/g
  const result: string[] = []
  let start = 0
  let match: RegExpExecArray | null
  while ((match = endings.exec(text)) !== null) {
    const segment = text.slice(start, match.index + match[0].length).trim()
    if (segment) result.push(segment)
    start = match.index + match[0].length
  }
  const tail = text.slice(start).trim()
  if (tail) result.push(tail)
  return result
}

export function singleSentenceError(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return '请输入句子内容'
  if (trimmed.length > 2500) return '单句最多 2500 字'
  if (splitSentenceText(trimmed).length !== 1) return '替换单句时只能写一句，请不要包含换行或多个句末标点'
  return null
}

export function truncateText(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function describedOption(vote: ProposalVote | undefined, optionId: unknown): string {
  if (optionId === null) return '弃权'
  if (typeof optionId !== 'string') return ''
  return vote?.options.find((option) => option.id === optionId)?.label ?? optionId.slice(0, 8)
}

export type CharacterDiffKind = 'equal' | 'added' | 'modified' | 'deleted'

export interface CharacterDiffPart {
  kind: CharacterDiffKind
  text: string
  before?: string
  after?: string
}

export interface CharacterDiffResult {
  parts: CharacterDiffPart[]
  added: string
  modified: { before: string; after: string }[]
  deleted: string
  changed: boolean
}

type RawCharOp = { kind: 'equal' | 'delete' | 'insert'; char: string }

function pushEqual(parts: CharacterDiffPart[], char: string) {
  const last = parts[parts.length - 1]
  if (last?.kind === 'equal') last.text += char
  else parts.push({ kind: 'equal', text: char })
}

function pushReplaceBlock(parts: CharacterDiffPart[], deleted: string, added: string) {
  const oldChars = Array.from(deleted)
  const newChars = Array.from(added)
  const paired = Math.min(oldChars.length, newChars.length)
  if (paired > 0) {
    const before = oldChars.slice(0, paired).join('')
    const after = newChars.slice(0, paired).join('')
    parts.push({ kind: 'modified', text: after, before, after })
  }
  if (oldChars.length > paired) parts.push({ kind: 'deleted', text: oldChars.slice(paired).join('') })
  if (newChars.length > paired) parts.push({ kind: 'added', text: newChars.slice(paired).join('') })
}

/**
 * Character-level diff with three explicit rewrite buckets: modified pairs, additions and deletions.
 * Common prefix/suffix are trimmed first and large blocks fall back to a single replace block so typing
 * in long sentences never blocks the renderer.
 */
export function diffCharacters(before: string, after: string): CharacterDiffResult {
  if (before === after) {
    return {
      parts: before ? [{ kind: 'equal', text: before }] : [],
      added: '',
      modified: [],
      deleted: '',
      changed: false,
    }
  }
  const oldChars = Array.from(before)
  const newChars = Array.from(after)
  let prefix = 0
  const prefixLimit = Math.min(oldChars.length, newChars.length)
  while (prefix < prefixLimit && oldChars[prefix] === newChars[prefix]) prefix += 1
  let suffix = 0
  const suffixLimit = Math.min(oldChars.length - prefix, newChars.length - prefix)
  while (suffix < suffixLimit && oldChars[oldChars.length - 1 - suffix] === newChars[newChars.length - 1 - suffix]) suffix += 1

  const oldMiddle = oldChars.slice(prefix, oldChars.length - suffix)
  const newMiddle = newChars.slice(prefix, newChars.length - suffix)
  const rawParts: CharacterDiffPart[] = []
  if (prefix > 0) rawParts.push({ kind: 'equal', text: oldChars.slice(0, prefix).join('') })

  if (!oldMiddle.length) {
    if (newMiddle.length) rawParts.push({ kind: 'added', text: newMiddle.join('') })
  } else if (!newMiddle.length) {
    rawParts.push({ kind: 'deleted', text: oldMiddle.join('') })
  } else if (oldMiddle.length * newMiddle.length > 360000) {
    pushReplaceBlock(rawParts, oldMiddle.join(''), newMiddle.join(''))
  } else {
    const m = oldMiddle.length
    const n = newMiddle.length
    const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i]![j] = oldMiddle[i] === newMiddle[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
      }
    }
    const ops: RawCharOp[] = []
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (oldMiddle[i] === newMiddle[j]) {
        ops.push({ kind: 'equal', char: oldMiddle[i]! })
        i += 1
        j += 1
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ kind: 'delete', char: oldMiddle[i]! })
        i += 1
      } else {
        ops.push({ kind: 'insert', char: newMiddle[j]! })
        j += 1
      }
    }
    while (i < m) ops.push({ kind: 'delete', char: oldMiddle[i++]! })
    while (j < n) ops.push({ kind: 'insert', char: newMiddle[j++]! })

    let deleted = ''
    let added = ''
    const flush = () => {
      if (!deleted && !added) return
      pushReplaceBlock(rawParts, deleted, added)
      deleted = ''
      added = ''
    }
    for (const op of ops) {
      if (op.kind === 'equal') {
        flush()
        pushEqual(rawParts, op.char)
      } else if (op.kind === 'delete') {
        deleted += op.char
      } else {
        added += op.char
      }
    }
    flush()
  }
  if (suffix > 0) rawParts.push({ kind: 'equal', text: newChars.slice(newChars.length - suffix).join('') })

  const parts: CharacterDiffPart[] = []
  for (const part of rawParts) {
    if (!part.text) continue
    const last = parts[parts.length - 1]
    if (last?.kind === 'equal' && part.kind === 'equal') last.text += part.text
    else parts.push({ ...part })
  }
  const maxLength = Math.max(oldChars.length, newChars.length)
  const equalParts = parts.filter((part) => part.kind === 'equal')
  const equalLength = equalParts.reduce((total, part) => total + Array.from(part.text).length, 0)
  const longestEqual = equalParts.reduce((longest, part) => Math.max(longest, Array.from(part.text).length), 0)
  const equalRatio = maxLength > 0 ? equalLength / maxLength : 1

  // When nearly the whole text was rewritten, scattered short matches do not represent reusable context.
  if (maxLength >= 12 && (equalRatio < 0.42 || (equalRatio < 0.58 && longestEqual < 5))) {
    const rewritten: CharacterDiffPart[] = []
    if (before) rewritten.push({ kind: 'deleted', text: before })
    if (after) rewritten.push({ kind: 'added', text: after })
    return { parts: rewritten, added: after, modified: [], deleted: before, changed: true }
  }

  let finalParts = parts
  if (equalRatio < 0.68 && longestEqual < 8) {
    const adjusted: CharacterDiffPart[] = []
    parts.forEach((part, index) => {
      const previous = parts[index - 1]
      const next = parts[index + 1]
      const isolated = Boolean(previous && next && previous.kind !== 'equal' && next.kind !== 'equal')
      if (part.kind === 'equal' && isolated && Array.from(part.text).length < 4) {
        adjusted.push({ kind: 'deleted', text: part.text }, { kind: 'added', text: part.text })
      } else {
        adjusted.push(part)
      }
    })
    finalParts = adjusted
  }

  const added = finalParts.filter((part) => part.kind === 'added').map((part) => part.text).join('')
  const deleted = finalParts.filter((part) => part.kind === 'deleted').map((part) => part.text).join('')
  const modified = finalParts
    .filter((part) => part.kind === 'modified')
    .map((part) => ({ before: part.before ?? '', after: part.after ?? '' }))
  return { parts: finalParts, added, modified, deleted, changed: Boolean(added || deleted || modified.length) }
}

export function historySummary(event: ProposalHistoryEvent, proposal: ProposalSnapshot): string {
  const row = asRecord(event)
  switch (event.action) {
    case 'create':
      return `创建方案${str(row.writer_id) ? `，主写 ${str(row.writer_id).slice(0, 8)}` : ''}`
    case 'phase':
      return `进入「${phaseLabel(str(row.phase))}」`
    case 'paragraph': {
      const count = rows(row.after).length
      return `添加段落${count ? `（${count} 句）` : ''}`
    }
    case 'replace_draft': {
      const before = asRecord(rows(row.before)[0])
      const after = asRecord(rows(row.after)[0])
      return `修改句子 v${num(before.version, 1)} → v${num(after.version, 1)}`
    }
    case 'annotate':
      return `添加注释${str(row.issue_id) ? ` · 议题 ${str(row.issue_id).slice(0, 6)}` : ''}`
    case 'reanchor':
      return '注释重新定位到新句子'
    case 'discuss':
      return '在议题中发言'
    case 'propose': {
      const edit = asRecord(row.proposal)
      const kind = str(edit.kind)
      return kind === 'keep'
        ? `拒绝质疑并保留原文 v${num(edit.version, 1)}`
        : `拟定${editKindLabel(kind)}方案 v${num(edit.version, 1)}`
    }
    case 'stance': {
      const implicit = row.implicit === true ? '（提交时确认）' : ''
      return `对 v${num(row.version, 1)} 表态：${stanceLabel(str(row.stance))}${implicit}`
    }
    case 'close_issue':
      return `结束当前讨论 · ${issueStatusLabel(str(row.status), str(row.reason))}`
    case 'merge':
      return '合并两个议题'
    case 'open_issue':
      return `打开${cycleLabel(str(row.cycle))}议题`
    case 'needs_reanchor':
      return '原句已变化，标记为待重定位'
    case 'review_proposal': {
      const edit = asRecord(row.proposal)
      return `复核拟稿 v${num(edit.version, 1)}`
    }
    case 'freeze_review':
      return `冻结复核清单（${rows(row.issue_ids).length} 项）`
    case 'write_back':
      return `${editKindLabel(str(row.kind))}写回正文 · ${str(row.basis) || '未填写依据'}`
    case 'open_vote': {
      const vote = findVote(proposal, str(row.vote_id))
      return `发起固定选项投票${vote ? `（${vote.options.length} 项）` : ''}`
    }
    case 'vote': {
      const vote = findVote(proposal, str(row.vote_id))
      return `投票：${describedOption(vote ?? undefined, row.option_id)}`
    }
    case 'close_vote': {
      const vote = findVote(proposal, str(row.vote_id))
      const winner = vote?.options.find((option) => option.id === vote.winner_id)?.label
      return `投票结束 · ${winner ? `胜出：${winner}` : '无人过半，仍未决'}`
    }
    case 'publish': {
      const pending = rows(row.pending).length
      return `发布方案${pending ? `，保留 ${pending} 项待决` : ''}`
    }
    case 'reopen':
      return `重开议题 · ${str(row.reason)}`
    case 'change_writer':
      return '更换主写 Bot'
    case 'set_members':
      return `调整下一窗口名单（${rows(row.member_ids).length} 个 Bot${row.include_owner === true ? ' + 我' : ''}）`
    default:
      return event.action || '方案操作'
  }
}
