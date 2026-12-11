import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeVotingPermissions, normalizeVotingSession } from './voting.ts'

const base = {
  id: 'vote-1', group_id: 'group:room', topic: 'Bot vote', participants: [], phase: 'complete',
  status: 'complete', mode: 'collect', deadline: null, progress: { expected: 0, submitted: 0 },
  submissions: {}, items: [], rounds: {}, challenges: [], replies: [], campaigns: [], reports: [],
  rejections: [], result: null,
}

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
