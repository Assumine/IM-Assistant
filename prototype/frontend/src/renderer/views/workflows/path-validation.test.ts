import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PathDraft, PathStep } from './path-api.ts'
import { checkPathDraft } from './path-validation.ts'

const draft = (steps: PathStep[]): PathDraft => ({ title: '投票排名', bind_bot: 'bot-a', steps })

test('a linear tool path accepts trigger and upstream references', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'tool', tool: 'vote-tally@1.3.0', params: { ballots: '$trigger.input.ballots' }, next: 's3' },
    { id: 's3', kind: 'output', from: '$s2.out.ranked' },
  ]
  assert.deepEqual(checkPathDraft(draft(steps)), [])
})

test('tool references accept optional plugin versions and actions', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'tool', tool: 'research-notes@1.0.0/read', params: {}, next: 's3' },
    { id: 's3', kind: 'output', from: '$s2.out' },
  ]
  assert.deepEqual(checkPathDraft(draft(steps)), [])

  steps[1] = { id: 's2', kind: 'tool', tool: 'research-notes/read', params: {}, next: 's3' }
  assert.deepEqual(checkPathDraft(draft(steps)), [])
})

test('tool references reject malformed action suffixes', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'tool', tool: 'research-notes@1.0.0/read/extra', params: {}, next: 's3' },
    { id: 's3', kind: 'output', from: '$s2.out' },
  ]
  assert.ok(checkPathDraft(draft(steps)).some((error) => error.includes('name[@version]/action')))
})

test('mapping leaves must be references rather than inline constants', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'tool', tool: 'vote-tally@1.3.0', params: { ballots: [{ option: 'A', weight: 1 }] }, next: 's3' },
    { id: 's3', kind: 'output', from: '$s2.out.ranked' },
  ]
  const errors = checkPathDraft(draft(steps))
  assert.ok(errors.some((error) => error.includes('映射叶子必须')))
  assert.ok(errors.some((error) => error.includes('不能使用常量')))
})

test('self and cross-branch references are rejected', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'condition', on: '$trigger.input.ready', op: 'eq', value: true, yes: 's3', no: 's4' },
    { id: 's3', kind: 'tool', tool: 'vote-tally@1.3.0', params: { ballots: '$s4.out.ballots' }, next: 's5' },
    { id: 's4', kind: 'approval', message: '继续？', next: 's5' },
    { id: 's5', kind: 'output', from: '$s3.out.ranked' },
  ]
  const errors = checkPathDraft(draft(steps))
  assert.ok(errors.some((error) => error.includes('$s4.out 不能跨分支')))
})

test('self reference never counts as an available upstream', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'tool', tool: 'vote-tally@1.3.0', params: { ballots: '$s2.out.ballots' }, next: 's3' },
    { id: 's3', kind: 'output', from: '$$s2.out.ranked'.slice(1) },
  ]
  const errors = checkPathDraft(draft(steps))
  assert.ok(errors.some((error) => error.includes('不能自引用')))
})

test('reason accepts the backend maximum timeout and defaults are explicit in the editor', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'reason', task: '总结', input: { ranked: '$trigger.input.ballots' }, out_schema: { type: 'string' }, timeout_ms: 600000, next: 's3' },
    { id: 's3', kind: 'output', from: '$s2.out' },
  ]
  assert.deepEqual(checkPathDraft(draft(steps)), [])
})

test('python nodes require explicit schemas, code and allow only declared input mapping', () => {
  const steps: PathStep[] = [
    { id: 's1', kind: 'trigger', next: 's2' },
    { id: 's2', kind: 'python', input: { value: '$trigger.input.value' }, input_schema: { type: 'object' },
      output_schema: { type: 'object' }, code: 'print("{}")', imports_allow: ['json'], network: false, fs_write: false, next: 's3' },
    { id: 's3', kind: 'output', from: '$s2.out' },
  ]
  assert.deepEqual(checkPathDraft(draft(steps)), [])
  steps[1] = { ...steps[1], code: '' }
  assert.ok(checkPathDraft(draft(steps)).some((error) => error.includes('未填写 Python 源码')))
})
