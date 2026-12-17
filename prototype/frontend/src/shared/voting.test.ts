import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actorProgress, ballotFor, stageSummary, stageTitle, voteStage } from './vote-activity.ts'
import { isPrivateVotingPhase, itemTextAtVersion, normalizeVotingPermissions, normalizeVotingSession, roundItemText, roundItemVersion, unclarifiedItemLabel, VOTING_PHASES } from './voting.ts'

const base = {
  id: 'vote-1', group_id: 'group:room', topic: 'Bot vote', participants: [], phase: 'complete',
  status: 'complete', mode: 'collect', deadline: null, progress: { expected: 0, submitted: 0 },
  submissions: {}, items: [], rounds: {}, challenges: [], replies: [], campaigns: [], reports: [],
  rejections: [], result: null,
}

test('a stopped vote preserves submissions without showing pending actions or a finished result', () => {
  const session = normalizeVotingSession({
    ...base, status: 'stopped', phase: 'submission', stopped_at: '2026-12-13T01:02:03Z',
    stage: { actors: ['a', 'b'], completed: ['a'], pending: [] },
    items: [{ id: '1', author_id: 'a', text: '保留提案' }],
    activity: { a: { state: 'completed', attempt: 1 }, b: { state: 'stopped', attempt: 1 } },
  })!
  assert.equal(session.stopped_at, '2026-12-13T01:02:03Z')
  assert.equal(session.status, 'stopped')
  assert.equal(session.result, null)
  assert.equal(session.activity.b.state, 'stopped')
  assert.equal(actorProgress(session, 'b').label, '已停止')
  assert.equal(actorProgress(session, 'b').motion, '')
  assert.deepEqual(actorProgress(session, 'a').lines, ['保留提案'])
  assert.match(stageTitle(session), /停止/)
})

test('a Bot-started vote keeps its source message and initiator', () => {
  const session = normalizeVotingSession({
    ...base,
    source_message_id: 'message-1',
    initiator_bot_id: 'direct:planner',
  })
  assert.equal(session?.source_message_id, 'message-1')
  assert.equal(session?.initiator_bot_id, 'direct:planner')
})

test('a user-started or older vote reads with no Bot origin', () => {
  const session = normalizeVotingSession(base)
  assert.equal(session?.source_message_id, null)
  assert.equal(session?.initiator_bot_id, null)
})


test('group voting permissions normalize grants and requests independently', () => {
  const permissions = normalizeVotingPermissions({
    granted_bot_ids: ['deepseek', 7, ''],
    requests: [{
      id: 'request-1', group_id: 'room', bot_id: 'deepseek', source_message_id: 'message-1',
      topic: '是否采用方案 A', status: 'pending', created_at: '2026-12-10T01:00:00Z',
      bot_ids: ['deepseek', 'kimi'], session_id: null,
    }],
  })
  assert.deepEqual(permissions.granted_bot_ids, ['deepseek'])
  assert.deepEqual(permissions.requests.map((row) => [row.id, row.bot_id, row.status, row.bot_ids]), [
    ['request-1', 'deepseek', 'pending', ['deepseek', 'kimi']],
  ])
})

test('legacy and versioned votes each use their stable phase rail', () => {
  const at = (phase: typeof VOTING_PHASES[number], protocol: 1 | 2) => normalizeVotingSession({ ...base, phase, status: 'running', protocol })!
  const legacy = ['submission', 'abstention_1', 'ballot_1', 'challenge', 'challenge_review', 'reply', 'reply_review', 'campaign', 'campaign_review', 'abstention_2', 'ballot_2', 'complete'] as const
  assert.deepEqual(legacy.map((phase) => voteStage(at(phase, 1))), [0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5])
  const versioned = ['draft', 'quality_review', 'quality_correction', 'abstention_1', 'ballot_1', 'challenge', 'reply', 'revision', 'campaign', 'campaign_review', 'abstention_2', 'ballot_2', 'complete'] as const
  assert.deepEqual(versioned.map((phase) => voteStage(at(phase, 2))), [0, 0, 0, 1, 1, 2, 2, 2, 3, 3, 4, 4, 4])
  const snapshot = normalizeVotingSession({
    ...base, phase: 'abstention_1', status: 'running',
    rounds: { 1: { declarations: { a: true, b: false, c: null } } },
  })!
  assert.equal(stageSummary(snapshot), '1 位参与 · 1 位弃权')
  snapshot.phase = 'challenge_review'
  snapshot.reports = [{ id: 'r', phase: 'challenge', reporter_id: 'a', accused_id: 'b', clause_text: '举报原因' }]
  assert.equal(stageSummary(snapshot), '本阶段收到 1 条举报')
  snapshot.stage.report_id = 'r'
  snapshot.participants = [{ id: 'a', name: '甲', model_id: 'm1' }, { id: 'b', name: '乙', model_id: 'm2' }]
  assert.equal(stageSummary(snapshot), '甲 举报 乙 · 举报原因')
  assert.equal(stageSummary(normalizeVotingSession({
    ...base, rounds: { 1: { actual_voter_count: 4 }, 2: { actual_voter_count: 3 } },
  })!), '首轮 4 人投票 · 次轮 3 人投票')
})

test('only dispatched actions animate and accepted text is visible before the phase closes', () => {
  const session = normalizeVotingSession({
    ...base, revision: 13, status: 'running', phase: 'submission',
    stage: { actors: ['a', 'b', 'c', 'd'], completed: ['b'], failures: { c: 1 } },
    activity: {
      a: { state: 'running', attempt: 1 }, b: { state: 'completed' },
      c: { state: 'retrying', attempt: 2, reason: '格式有误' }, d: { state: 'queued' },
      unused: { state: 'unknown' },
    },
    items: [{ author_id: 'b', id: 'x', text: '首条建议' }, { author_id: 'b', id: 'y', text: '第二条建议' }],
  })!
  assert.equal(session.revision, 13)
  assert.equal(session.activity.unused, undefined)
  assert.equal(actorProgress(session, 'a').motion, 'write')
  assert.deepEqual(actorProgress(session, 'b').lines, ['首条建议', '第二条建议'])
  assert.equal(actorProgress(session, 'b').motion, '')
  assert.equal(actorProgress(session, 'c').motion, 'retry')
  assert.equal(actorProgress(session, 'c').summary, '格式有误')
  assert.equal(actorProgress(session, 'd').motion, '')
  assert.equal(actorProgress(session, 'd').label, '排队中')
  session.stage.failures.c = 2
  assert.equal(actorProgress(session, 'c').label, '提交失败')
  assert.equal(actorProgress(session, 'c').motion, '')
})

test('the ballot ledger distinguishes submitted preferences from the final counted subset', () => {
  const session = normalizeVotingSession({
    ...base, status: 'running', phase: 'ballot_1',
    stage: { actors: ['a', 'b'], completed: ['a'] },
    items: [{ id: 'x', text: '一' }, { id: 'y', text: '二' }, { id: 'z', text: '三' }],
    rounds: { 1: { declarations: { a: true, b: true, c: false, d: null },
      submitted_ballots: { a: { self_vote: 'x', external_votes: ['y', 'z'] } } } },
  })!
  assert.deepEqual(actorProgress(session, 'a').lines, ['自投 #1 一', '支持 #2 二', '支持 #3 三'])
  assert.equal(ballotFor(session, '1', 'b'), null)
  assert.equal(actorProgress(session, 'c').label, '本轮弃权')
  assert.equal(actorProgress(session, 'd').label, '未表态')
  Object.assign(session.rounds['1'], {
    actual_voter_count: 2, ballots: { a: { self_vote: 'x', external_votes: ['y'] } },
  })
  const settled = ballotFor(session, '1', 'a')!
  assert.deepEqual(settled.lines, ['自投 #1 一', '支持 #2 二', '未计入 #3 三'])
  assert.deepEqual(settled.dropped, ['z'])
  assert.equal(ballotFor(session, '2', 'a'), null)
})

test('report voting shows each actual position and pauses for a human without animating the accused', () => {
  const session = normalizeVotingSession({
    ...base, status: 'running', phase: 'challenge_review', mode: 'report_votes',
    stage: { actors: ['a', 'b', 'c'], completed: ['a', 'b'], report_id: 'r' },
    reports: [{ id: 'r', accused_id: 'd', votes: { a: true, b: false } }],
    activity: { c: { state: 'running' } },
  })!
  assert.equal(actorProgress(session, 'a').label, '同意举报')
  assert.equal(actorProgress(session, 'b').label, '反对举报')
  assert.equal(actorProgress(session, 'c').motion, 'review')
  assert.equal(actorProgress(session, 'd').label, '回避表决')
  assert.equal(actorProgress(session, 'd').motion, '')
  session.status = 'awaiting_human'
  session.stage.completed = ['a', 'b', 'c']
  session.reports[0].votes = { a: true, b: true, c: true }
  assert.equal(stageTitle(session), '等待人工裁定')
  assert.equal(actorProgress(session, 'c').label, '同意举报')
  assert.equal(actorProgress(session, 'c').motion, '')
})

test('private protocol phases never expose participant progress', () => {
  const session = normalizeVotingSession({
    ...base, phase: 'quality_review', status: 'running', protocol: 2,
    stage: { actors: [], completed: [], pending: [] }, progress: { expected: 0, submitted: 0 },
  })!
  assert.equal(isPrivateVotingPhase(session.phase), true)
  assert.equal(session.protocol, 2)
  assert.equal(session.stage.actors.length, 0)
  assert.equal(session.progress.expected, 0)
  assert.match(stageSummary(session), /质量审查私密/)
})

test('rounds preserve voted text while current items expose the final revision', () => {
  const session = normalizeVotingSession({
    ...base, phase: 'revision', status: 'running', protocol: 2,
    items: [{ id: 'x', author_id: 'a', text: '终稿说明', version: 2, state: 'active' }],
    rounds: {
      1: { item_versions: { x: 1 }, item_texts: { x: '首轮原文' }, declarations: { a: true }, submitted_ballots: { a: { self_vote: 'x', external_votes: [] } } },
      2: { item_versions: { x: 2 }, item_texts: { x: '终稿说明' } },
    },
    replies: [{ id: 'r', item_id: 'x', author_id: 'a', disposition: 'unclarified', item_version: 1 }],
    revisions: [{ item_id: 'x', author_id: 'a', reply_id: 'r', from_version: 1, to_version: 2, before: '首轮原文', after: '终稿说明', diff: [{ op: 'replace', before: '原文', after: '说明' }] }],
  })!
  assert.equal(roundItemVersion(session, '1', 'x'), 1)
  assert.equal(roundItemText(session, '1', 'x'), '首轮原文')
  assert.equal(roundItemVersion(session, '2', 'x'), 2)
  assert.equal(roundItemText(session, '2', 'x'), '终稿说明')
  assert.equal(itemTextAtVersion(session, 'x', 1), '首轮原文')
  assert.equal(itemTextAtVersion(session, 'x', 2), '终稿说明')
  assert.deepEqual(ballotFor(session, '1', 'a')?.lines, ['自投 #1 v1 首轮原文'])
  assert.equal(unclarifiedItemLabel(session, 'x'), '未澄清 · 次轮仍为有效候选')
  session.items[0]!.state = 'locked'
  delete session.rounds['2'].item_versions
  assert.equal(unclarifiedItemLabel(session, 'x'), '未澄清')
})