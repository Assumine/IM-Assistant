import { asRecord, fieldNumber, fieldText, phaseIndex, roundItemText, roundItemVersion, VOTING_PHASE_LABELS, type VotingPhase, type VotingSession } from './voting.ts'

export const stageTitle = (session: VotingSession) => {
  const phase = session.protocol === 2 && session.phase === 'campaign_review' ? '举报审核' : VOTING_PHASE_LABELS[session.phase]
  return session.status === 'stopped' ? (session.mode === 'report_votes' ? '停止于举报表决' : '停止于' + phase)
    : session.status === 'awaiting_human' ? '等待人工裁定'
    : session.mode === 'report_votes' ? '举报表决' : phase
}

const working: Record<VotingPhase | 'report_votes', [string, string, string]> = {
  draft: ['起草结论', 'pencil', 'write'],
  quality_review: ['审查草稿质量', 'checkmark.shield', 'review'],
  quality_correction: ['修正草稿', 'pencil', 'write'],
  submission: ['整理结论', 'pencil', 'write'],
  abstention_1: ['确认是否参与', 'hand.raised', 'signal'],
  abstention_2: ['确认是否参与', 'hand.raised', 'signal'],
  ballot_1: ['投票', 'chart.bar', 'vote'],
  ballot_2: ['投票', 'chart.bar', 'vote'],
  challenge: ['核对其他提案', 'magnifyingglass', 'review'],
  reply: ['撰写回应', 'arrowshape.turn.up.left', 'write'],
  revision: ['按澄清修订条目', 'pencil', 'write'],
  campaign: ['准备补充陈述', 'speaker.wave.2', 'signal'],
  challenge_review: ['审核质疑', 'shield', 'review'],
  reply_review: ['审核回应', 'shield', 'review'],
  campaign_review: ['审核陈述', 'shield', 'review'],
  report_votes: ['核对举报原文', 'exclamationmark.shield', 'review'],
  complete: ['已完成', 'checkmark', ''],
}

const ids = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []

export const VOTE_STAGES = [
  ['submission', '提案'], ['abstention_1', '首轮'], ['challenge', '质疑'],
  ['reply', '回应'], ['campaign', '陈述'], ['abstention_2', '次轮'],
] as const

export const VERSIONED_VOTE_STAGES = [
  ['draft', '草案质检'], ['abstention_1', '首轮'], ['challenge', '质疑修订'],
  ['campaign', '陈述'], ['abstention_2', '次轮'],
] as const

export const voteStages = (session: VotingSession) => session.protocol === 2 ? VERSIONED_VOTE_STAGES : VOTE_STAGES

export const voteStage = (session: VotingSession) =>
  voteStages(session).findLastIndex(([start]) => phaseIndex(start) <= phaseIndex(session.phase))

/** One line of facts beneath the four participants, even before the first ballot arrives. */
export function stageSummary(session: VotingSession) {
  const { phase, stage } = session
  if (phase === 'draft') return '草稿私密 · 各模型完成后统一公示'
  if (phase === 'quality_review') return '质量审查私密进行 · 修正后统一公示'
  if (phase === 'quality_correction') return '作者正在修正草稿 · 首轮投票前统一公示'
  if (phase === 'revision') return session.revisions.length + ' 项条目已按澄清修订'
  const report = session.reports.find((r) => r.id === stage.report_id)
  if (report) {
    const name = (id: unknown) => session.participants.find((p) => p.id === id)?.name || '模型'
    return name(report.reporter_id) + ' 举报 ' + name(report.accused_id) + ' · ' + fieldText(report, 'clause_text', 'clause')
  }
  if (phase === 'submission') return '已收到 ' + session.items.length + ' 条提案'
  if (phase.startsWith('abstention')) {
    const decisions = Object.values(asRecord(session.rounds[phase.slice(-1)]?.declarations))
    return decisions.filter((v) => v === true).length + ' 位参与 · ' + decisions.filter((v) => v === false).length + ' 位弃权'
  }
  if (phase.startsWith('ballot')) return '等待首张选票'
  if (phase.endsWith('_review')) {
    const count = session.reports.filter((r) => r.phase === phase.slice(0, -7)).length
    return '本阶段收到 ' + count + ' 条举报'
  }
  if (phase === 'challenge') return '已提出 ' + session.challenges.length + ' 条质疑'
  if (phase === 'reply') return '已回应 ' + session.replies.filter((r) => !r.unanswered).length + ' 项提案'
  if (phase === 'campaign') return '已收到 ' + session.campaigns.length + ' 条陈述'
  return '首轮 ' + fieldNumber(session.rounds['1'] ?? {}, 'actual_voter_count') + ' 人投票 · 次轮 ' +
    fieldNumber(session.rounds['2'] ?? {}, 'actual_voter_count') + ' 人投票'
}

export function votingIssue(reason: string) {
  return reason === '模型输出不是有效 JSON' ? '模型回复格式有误' : reason
}

export const proposalNumber = (session: VotingSession, id: string) => {
  const i = session.items.findIndex((row) => row.id === id)
  return i < 0 ? '未知条目' : '#' + (i + 1)
}
export function proposalLabel(session: VotingSession, id: string, round?: string) {
  const row = session.items.find((row) => row.id === id)
  if (!row) return '未知条目'
  const text = round ? roundItemText(session, round, id) : fieldText(row, 'text')
  const version = round && session.protocol === 2 ? ' v' + roundItemVersion(session, round, id) : ''
  return proposalNumber(session, id) + version + ' ' + text
}

/** The preview follows the original order. Only the settled count decides which external votes were counted. */
export function ballotFor(session: VotingSession, number: string, actor: string) {
  const round = session.rounds[number] ?? {}
  const effective = asRecord(round.ballots)
  const submitted = asRecord(round.submitted_ballots)
  if (!Object.hasOwn(submitted, actor) && !Object.hasOwn(effective, actor)) return null
  const ballot = asRecord(submitted[actor] ?? effective[actor])
  const own = fieldText(ballot, 'self_vote')
  const votes = ids(ballot.external_votes)
  const settled = typeof round.actual_voter_count === 'number'
  const counted = settled ? ids(asRecord(effective[actor]).external_votes) : votes
  const dropped = votes.filter((id) => !counted.includes(id))
  const numbers = (values: string[]) => values.map((id) => proposalNumber(session, id)).join(' ')
  const summary = [own && '自投 ' + proposalNumber(session, own), counted.length && '支持 ' + numbers(counted),
    dropped.length && '未计入 ' + numbers(dropped)].filter(Boolean).join('　') || '无可投条目'
  const lines = [
    ...(own ? ['自投 ' + proposalLabel(session, own, number)] : []),
    ...counted.map((id) => '支持 ' + proposalLabel(session, id, number)),
    ...dropped.map((id) => '未计入 ' + proposalLabel(session, id, number)),
  ]
  return { summary, lines, dropped }
}

type Submitted = { label: string; lines?: string[]; summary?: string }
function submission(session: VotingSession, id: string): Submitted {
  const { phase, stage } = session
  if (session.mode === 'report_votes') {
    const current = session.reports.find((r) => r.id === stage.report_id)
    const vote = asRecord(current?.votes)[id]
    return { label: vote === true ? '同意举报' : vote === false ? '反对举报' : '已表决' }
  }
  if (phase === 'submission') {
    const lines = session.items.filter((item) => item.author_id === id).map((item) => fieldText(item, 'text'))
    return { label: lines.length ? '提交 ' + lines.length + ' 条' : '未提案', lines }
  }
  if (phase.startsWith('abstention')) {
    const participate = asRecord(session.rounds[phase.slice(-1)]?.declarations)[id]
    return { label: participate === true ? '参与投票' : participate === false ? '本轮弃权' : '已表态' }
  }
  if (phase.startsWith('ballot')) return { label: '已投票', ...ballotFor(session, phase.slice(-1), id) }
  if (phase.endsWith('_review')) {
    const report = session.reports.find((row) => row.reporter_id === id && row.phase === phase.slice(0, -7))
    if (!report) return { label: '未举报' }
    const subject = session.participants.find((bot) => bot.id === report.accused_id)
    return { label: '已举报', lines: [(subject?.name ?? '模型') + ' · ' + fieldText(report, 'clause_text')] }
  }
  const rows = phase === 'challenge' ? session.challenges : phase === 'reply' ? session.replies : session.campaigns
  const lines = rows.filter((r) => r.author_id === id && !r.unanswered).map((row) => {
    const text = phase === 'challenge' ? fieldText(row, 'point') + '　依据 ' + fieldText(row, 'basis')
      : [fieldText(row, 'first'), fieldText(row, 'second')].filter(Boolean).join(' ')
    return proposalNumber(session, fieldText(row, 'item_id')) + ' ' + text
  })
  const [yes, no] = phase === 'challenge' ? ['提出质疑', '无质疑'] : phase === 'reply' ? ['已回应', '未回应'] : ['已陈述', '未补充']
  return { label: lines.length ? yes : no, lines }
}

export function actorProgress(session: VotingSession, id: string) {
  const { stage, phase } = session
  const task = session.activity[id]
  const failures = fieldNumber(stage.failures, id)
  const [action, glyph, motion] = working[session.mode === 'report_votes' ? 'report_votes' : phase]
  const state = !stage.actors.includes(id) ? 'skip' : stage.completed.includes(id) ? 'completed'
    : failures >= 2 ? 'failed' : session.status === 'stopped' ? 'stopped' : task?.state ?? 'queued'
  const active = session.status === 'running' && (state === 'running' || state === 'retrying')
  let details: Submitted
  if (state === 'completed') details = submission(session, id)
  else if (state === 'stopped') details = { label: '已停止' }
  else if (state === 'failed') details = { label: '提交失败', summary: votingIssue(task?.reason || '两次提交未通过') }
  else if (state === 'skip') {
    const declared = asRecord(session.rounds[phase.slice(-1)]?.declarations)[id]
    const label = session.mode === 'report_votes' ? '回避表决' : phase.startsWith('ballot') && declared === false ? '本轮弃权'
      : phase.startsWith('ballot') && declared === null ? '未表态' : phase === 'reply' ? '无需回应' : '无需参与'
    details = { label }
  } else if (active) details = { label: (state === 'retrying' ? '重试中 · ' : '正在') + action, summary: votingIssue(task?.reason || '') }
  else details = { label: failures ? '等待重试' : '排队中', summary: votingIssue(task?.reason || '') }
  const icon = state === 'completed' ? 'checkmark.circle.fill' : state === 'failed' ? 'exclamationmark.triangle'
    : state === 'stopped' ? 'stop.circle' : state === 'skip' ? 'minus.circle' : state === 'retrying' ? 'arrow.clockwise' : active ? glyph : 'clock'
  return { state, icon, motion: active ? (state === 'retrying' ? 'retry' : motion) : '', ...details }
}
