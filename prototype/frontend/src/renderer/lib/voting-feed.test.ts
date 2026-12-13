import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { normalizeVotingSession, type VotingSession } from '../../shared/voting.ts'
import { publishVotingIndex, subscribeVotingIndex, VotingFeed, votingIndex, type VoteSnapshot } from './voting-feed.ts'

const vote = (revision: number, status = 'running') => normalizeVotingSession({ id: 'v', status, revision })!

function controlled() {
  const reads: Array<{ after?: number; resolve: (v: VotingSession | null) => void; reject: (why: Error) => void }> = []
  const feed = new VotingFeed((_, after) => new Promise((resolve, reject) => reads.push({ after, resolve, reject })))
  const snapshots: VoteSnapshot[] = []
  const stop = feed.subscribe('v', (item) => snapshots.push(item))
  return { feed, reads, snapshots, stop }
}

test('the chat and its sheet share one live read and stop after the final snapshot', async () => {
  const { feed, reads, snapshots, stop } = controlled()
  const sheet: VoteSnapshot[] = []
  const close = feed.subscribe('v', (item) => sheet.push(item))
  assert.equal(reads.length, 1)
  reads[0].resolve(vote(1))
  await setImmediate()
  assert.equal(reads[1].after, 1)
  reads[1].resolve(null)
  await setImmediate()
  assert.equal(reads[2].after, 1)
  assert.equal(snapshots.length, 2)
  reads[2].resolve(vote(2, 'awaiting_human'))
  await setImmediate()
  assert.equal(reads[3].after, 2)
  assert.deepEqual(snapshots, sheet)
  close()
  reads[3].resolve(vote(4, 'complete'))
  await setImmediate()
  assert.equal(reads.length, 4)
  assert.equal(snapshots.at(-1)?.session?.status, 'complete')
  assert.equal(sheet.at(-1)?.session?.status, 'awaiting_human')
  stop()
})

test('a decision wins over an older in-flight response and a closed card never consumes another read', async () => {
  const { feed, reads, snapshots, stop } = controlled()
  reads[0].resolve(vote(1))
  await setImmediate()
  feed.publish(vote(4))
  reads[1].resolve(vote(2))
  await setImmediate()
  assert.equal(reads[2].after, 4)
  assert.deepEqual(snapshots.map((item) => item.session?.revision), [undefined, 1, 4])
  stop()
  const close = feed.subscribe('v', (item) => snapshots.push(item))
  reads[2].resolve(vote(5, 'complete'))
  await setImmediate()
  assert.equal(snapshots.at(-1)?.session, undefined)
  reads[3].resolve(vote(6))
  await setImmediate()
  assert.equal(snapshots.at(-1)?.session?.revision, 6)
  close()
})

test('a stopped vote stays closed when another client or a delayed poll returns an earlier phase', async () => {
  const { feed, reads, snapshots, stop } = controlled()
  reads[0].resolve(vote(1))
  await setImmediate()
  feed.publish(vote(3, 'stopped'))
  reads[1].resolve(vote(2, 'awaiting_human'))
  await setImmediate()
  assert.equal(snapshots.at(-1)?.session?.status, 'stopped')
  assert.equal(reads.length, 2)
  stop()
})

test('a failed watch keeps the last result and releases its retry when hidden', async () => {
  const { snapshots, reads, stop } = controlled()
  reads[0].resolve(vote(2))
  await setImmediate()
  reads[1].reject(new Error('network'))
  await setImmediate()
  assert.equal(snapshots.at(-1)?.session?.revision, 2)
  assert.match(snapshots.at(-1)?.error ?? '', /重新连接/)
  stop()
})

test('only an actual index change invalidates voting lists and permissions', () => {
  let hits = 0
  const close = subscribeVotingIndex(() => { hits++ })
  publishVotingIndex('one')
  publishVotingIndex('one')
  assert.equal(votingIndex(), 'one')
  assert.equal(hits, 1)
  close()
  publishVotingIndex('two')
  assert.equal(hits, 1)
})
