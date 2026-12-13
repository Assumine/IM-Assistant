import assert from 'node:assert/strict'
import { test } from 'node:test'
import { researchAction, sameResearchState, type ResearchDetails } from './research.ts'
import { normalizeWork } from './work.ts'

const info: ResearchDetails = {
  current: true, goal: '核对数量', acceptance: '保留原文', plan: ['提取数量'], trial: true,
  workflowId: 'w', runId: 'run', revision: 3, phase: 'approval', stepId: 'gate',
}
const active = { id: 'run', status: 'approval', research: info,
  steps: [{ id: 'gate', kind: 'approval', status: 'approval' }] }

test('the work list keeps the current research pointer and drops review, plan and material', () => {
  const research = { ...info, material: 'private', review: { summary: 'private' } }
  const [row] = normalizeWork([{ id: 't', status: 'needsYou', research }])
  assert.deepEqual(row.research, { runId: 'run', stepId: 'gate', phase: 'approval' })
  assert.equal(normalizeWork([{ id: 't', status: 'done', research: { ...info, phase: 'unknown' } }])[0].research, undefined)
})

test('a research decision is bound to its current run and approval step', () => {
  assert.equal(researchAction(active), 'decide')
  assert.equal(researchAction({ ...active, id: 'next' }), null)
  assert.equal(researchAction({ ...active, research: { ...info, current: false } }), null)
  assert.equal(researchAction({ ...active, steps: [{ ...active.steps[0], id: 'later' }] }), null)
  assert.equal(researchAction({ ...active, steps: [{ ...active.steps[0], sandboxRequest: 'file' }] }), null)
  assert.equal(researchAction({ ...active, steps: [] }), null)
})

test('stale action errors only apply to the same step, turn and review attempt', () => {
  assert.equal(sameResearchState(info, { ...info }), true)
  for (const change of [{ phase: 'completed' as const }, { current: false }, { stepId: 'new' }, { runId: 'next' }, { reviewAttempt: 2 }]) {
    assert.equal(sameResearchState(info, { ...info, ...change }), false)
  }
})

test('review interruption is distinct from an execution error and a rejected verdict', () => {
  const done = { id: 'run', status: 'done', steps: [{ id: 'gate', kind: 'output', status: 'done' }] }
  const research: ResearchDetails = { ...info, phase: 'review_failed', reviewAttempt: 1 }
  assert.equal(researchAction({ ...done, research }), 'review')
  assert.equal(researchAction({ ...done, research: { ...research, phase: 'reviewing' } }), 'stop')
  assert.equal(researchAction({ ...done, research: { ...research, phase: 'needs_revision' } }), null)
  assert.equal(researchAction({ ...done, research: { ...research, phase: 'completed' } }), null)
  const failed = { ...done, status: 'failed', research: { ...info, phase: 'failed' as const } }
  assert.equal(researchAction({ ...failed, steps: [{ id: 'gate', kind: 'agent', status: 'failed' }] }), 'retry')
  assert.equal(researchAction({ ...failed, steps: [{ id: 'gate', kind: 'approval', status: 'failed' }] }), null)
})
