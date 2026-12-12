import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Entry } from '../../../shared/models.ts'
import type { VotingPermissionRequest, VotingSession } from '../../../shared/voting.ts'
import { mergeVotingItems, mergeVotingPermissionItems, type ChatItem } from './chat-items.ts'

const entry = (id: string, createdAt: number): Entry => ({
  id, seq: createdAt, botId: 'group:room', rev: 1, kind: 'user', turn: 0, createdAt, updatedAt: 0,
  data: { text: id },
})

const request = (status: VotingPermissionRequest['status']): VotingPermissionRequest => ({
  id: `request-${status}`, group_id: 'room', bot_id: 'deepseek', source_message_id: 'message-1',
  topic: '是否采用方案 A', status, created_at: '1970-01-01T00:00:00.200Z',
  bot_ids: ['deepseek', 'kimi'], session_id: null, decided_at: null,
})

test('a Bot-started vote follows its source message, before the initiating reply', () => {
  const items: ChatItem[] = [
    { id: 'message-1', kind: 'entry', entry: entry('message-1', 100), groupStart: true },
    { id: 'message-2', kind: 'entry', entry: entry('message-2', 300), groupStart: true },
  ]
  const session = {
    id: 'vote-1', source_message_id: 'message-1', created_at: '1970-01-01T00:00:00.200Z',
  } as unknown as VotingSession
  const merged = mergeVotingItems(items, [session])
  assert.deepEqual(merged.map((item) => item.id), ['message-1', 'voting-vote-1', 'message-2'])
})

test('a user vote follows chat time and never attaches to the separator or a previous vote', () => {
  const items: ChatItem[] = [
    { id: 'separator', kind: 'separator', date: 100 },
    { id: 'message-1', kind: 'entry', entry: entry('message-1', 100), groupStart: true },
    { id: 'message-2', kind: 'entry', entry: entry('message-2', 300), groupStart: true },
  ]
  const vote = (id: string, at: number) => ({
    id, created_at: new Date(at).toISOString(), source_message_id: null,
  }) as VotingSession
  const merged = mergeVotingItems(items, [vote('live', 400), vote('first', 200)])
  assert.deepEqual(merged.map((item) => item.id), ['separator', 'message-1', 'voting-first', 'message-2', 'voting-live'])
})

test('a pending Bot vote request follows the message that authorized it', () => {
  const items: ChatItem[] = [
    { id: 'message-1', kind: 'entry', entry: entry('message-1', 100), groupStart: true },
    { id: 'message-2', kind: 'entry', entry: entry('message-2', 300), groupStart: true },
  ]
  const merged = mergeVotingPermissionItems(items, [request('pending')])
  assert.deepEqual(merged.map((item) => item.id), ['message-1', 'voting-permission-request-pending', 'message-2'])
})

test('approved and rejected requests do not leave an approval card', () => {
  const items: ChatItem[] = [{ id: 'message-1', kind: 'entry', entry: entry('message-1', 100), groupStart: true }]
  assert.equal(mergeVotingPermissionItems(items, [request('approved'), request('rejected')]), items)
})
