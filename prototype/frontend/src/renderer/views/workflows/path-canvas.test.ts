import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PathDefinition } from './path-api.ts'
import { checkPathDraft } from './path-validation.ts'
import { freshPathDraft, graphToPathDraft, pathDraftOf, pathRunSteps, pathToGraph, stepToFields } from './path-canvas.ts'
import type { PathRun } from './path-api.ts'

test('fresh path renders as canvas nodes and round-trips without validation errors', () => {
  const draft = freshPathDraft('bot-a')
  assert.deepEqual(checkPathDraft(draft), [])
  const graph = pathToGraph(draft)
  assert.deepEqual(graph.nodes.map((node) => node.kind), ['trigger', 'output'])
  assert.equal(graph.edges.length, 1)
  const back = graphToPathDraft(graph, draft)
  assert.deepEqual(back.steps, draft.steps)
  assert.deepEqual(checkPathDraft(back), [])
})

test('path graph exposes python, reason, tool and condition nodes with explicit edges', () => {
  const path: PathDefinition = {
    id: 'p1', title: '校验', bind_bot: 'bot-a', revision: 1, updated_at: 0,
    steps: [
      { id: 'trigger', kind: 'trigger', next: 'fetch' },
      { id: 'fetch', kind: 'tool', tool: 'web-research@1.0.0/fetch', params: { url: '$trigger.input.url' }, out: 'out', next: 'check' },
      { id: 'check', kind: 'python', input: { page: '$fetch.out' }, input_schema: { type: 'object' }, output_schema: { type: 'object' },
        code: 'import json\nprint(json.dumps({"verdict": "yes"}))', imports_allow: ['json'], timeout_ms: 30000, memory_limit: 256,
        network: false, fs_write: false, out: 'out', next: 'route' },
      { id: 'route', kind: 'condition', on: '$check.out.verdict', op: 'eq', value: 'yes', yes: 'done', no: 'missing' },
      { id: 'done', kind: 'output', from: '$check.out.data' },
      { id: 'missing', kind: 'output', from: '$check.out.errors' },
    ],
  }
  const graph = pathToGraph(path)
  assert.deepEqual(graph.nodes.map((node) => node.kind), ['trigger', 'tool', 'python', 'condition', 'output', 'output'])
  assert.equal(graph.edges.filter((edge) => edge.from === 'route').length, 2)
  assert.equal(graph.nodes.find((node) => node.id === 'check')!.fields.code, path.steps[2]!.code)
  const back = graphToPathDraft(graph, pathDraftOf(path))
  assert.deepEqual(checkPathDraft(back), [])
  assert.deepEqual(back.steps.find((step) => step.id === 'route'), path.steps[3])
  assert.equal(back.steps.find((step) => step.id === 'check')!.code, path.steps[2]!.code)
})

test('removing an edge clears the explicit successor so validation reports it', () => {
  const draft = freshPathDraft('bot-a')
  const graph = pathToGraph(draft)
  const disconnected = { ...graph, edges: [] }
  const next = graphToPathDraft(disconnected, draft)
  assert.ok(checkPathDraft(next).some((error) => error.includes('没有后继')))
})

test('path run steps map to canvas node statuses and python output', () => {
  const run: PathRun = {
    id: 'r1', path_id: 'p1', title: '校验', bind_bot: 'bot-a', status: 'done', started_at: 1, updated_at: 2,
    error: null, warnings: [], request_id: 'req', versions: {},
    steps: [
      { step_id: 'check', kind: 'python', status: 'done', elapsed_ms: 12, summary: '{"verdict":"yes"}', nondeterministic: false, attempt: 1,
        error: null, code_sha256: 'a'.repeat(64), output: { verdict: 'yes' } },
    ],
  }
  const steps = pathRunSteps(run)
  assert.equal(steps[0]!.nodeId, 'check')
  assert.equal(steps[0]!.status, 'done')
  assert.equal(steps[0]!.elapsedMs, 12)
  assert.match(steps[0]!.output ?? '', /"verdict": "yes"/)
})

test('fields for a path step keep JSON structured when converted back', () => {
  const fields = stepToFields({ id: 'p', kind: 'python', input: { x: '$trigger.input.x' }, input_schema: { type: 'object' },
    output_schema: { type: 'object' }, code: 'print("{}")', imports_allow: ['json', 're'], timeout_ms: 5000, memory_limit: 64, network: false, fs_write: false })
  assert.equal(fields.imports, 'json, re')
  assert.equal(fields.memory_limit, 64)
})
