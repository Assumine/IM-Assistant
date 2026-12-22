// Path definitions share the visual canvas. Steps become nodes; next/yes/no become edges.
import type { PathDefinition, PathDraft, PathRun, PathRunStep, PathRunSummary, PathStep, PathStepKind } from './path-api.ts'
import { edgeId, type Branch, type Fields, type Graph, type Node, type NodeKind, type Point, type RunSummary, type WorkflowStep } from './workflow.ts'

export const PATH_KINDS: PathStepKind[] = ['trigger', 'tool', 'reason', 'python', 'condition', 'approval', 'output']

export const isPathStepKind = (kind: string): kind is PathStepKind => (PATH_KINDS as string[]).includes(kind)

export const PYTHON_DEFAULT_CODE = `import json

# input 是上游映射后的数据；输出必须是 JSON 对象
print(json.dumps({
    "verdict": "yes",
    "data": {},
    "errors": [],
    "metrics": {},
    "evidence": [],
}, ensure_ascii=False))`

export function nextPathNodeId(graph: Graph): string {
  const used = new Set(graph.nodes.map((node) => node.id))
  let number = 1
  while (used.has(`n${number}`)) number += 1
  return `n${number}`
}

export function freshPathDraft(bot: string): PathDraft {
  const output: PathStep = { id: 's2', kind: 'output', from: '$trigger.input' }
  const trigger: PathStep = { id: 'trigger', kind: 'trigger', next: output.id }
  return { title: '新路径', bind_bot: bot, steps: [trigger, output] }
}

export function pathDraftOf(path: PathDefinition): PathDraft {
  return { id: path.id, title: path.title, bind_bot: path.bind_bot, steps: path.steps.map((step) => structuredClone(step)), revision: path.revision }
}

export function defaultPathNodeFields(kind: string): Fields {
  switch (kind) {
    case 'trigger': return { inputSchema: '' }
    case 'tool': return { tool: '', params: '{}', out: 'out', timeout_ms: 30000, retryMax: 0, retryBackoff: 'exp' }
    case 'reason': return { task: '', input: '{}', outSchema: '{"type":"string"}', out: 'out', timeout_ms: 120000 }
    case 'python': return {
      input: '{}', inputSchema: '{"type":"object"}', outputSchema: '{"type":"object"}',
      code: PYTHON_DEFAULT_CODE, imports: 'json', timeout_ms: 30000, memory_limit: 256, out: 'out',
    }
    case 'condition': return { on: '', op: 'empty', value: 'true' }
    case 'approval': return { message: '' }
    case 'output': return { from: '' }
    default: return {}
  }
}

const json = (value: unknown, fallback = '') => value === undefined ? fallback : JSON.stringify(value, null, 2)

export function stepToFields(step: PathStep): Fields {
  const fields: Fields = {}
  switch (step.kind) {
    case 'trigger':
      fields.inputSchema = step.input_schema ? json(step.input_schema) : ''
      break
    case 'tool':
      fields.tool = step.tool ?? ''
      fields.params = json(step.params ?? {}, '{}')
      fields.out = step.out ?? ''
      fields.timeout_ms = step.timeout_ms ?? 30000
      fields.retryMax = step.retry?.max ?? 0
      fields.retryBackoff = step.retry?.backoff ?? 'exp'
      break
    case 'reason':
      fields.task = step.task ?? ''
      fields.input = json(step.input ?? {}, '{}')
      fields.outSchema = json(step.out_schema ?? { type: 'string' }, '{"type":"string"}')
      fields.out = step.out ?? ''
      fields.timeout_ms = step.timeout_ms ?? 120000
      break
    case 'python':
      fields.input = json(step.input ?? {}, '{}')
      fields.inputSchema = json(step.input_schema ?? { type: 'object' }, '{"type":"object"}')
      fields.outputSchema = json(step.output_schema ?? { type: 'object' }, '{"type":"object"}')
      fields.code = step.code ?? ''
      fields.imports = (step.imports_allow ?? ['json']).join(', ')
      fields.timeout_ms = step.timeout_ms ?? 30000
      fields.memory_limit = step.memory_limit ?? 256
      fields.out = step.out ?? ''
      break
    case 'condition':
      fields.on = step.on ?? ''
      fields.op = step.op ?? 'empty'
      fields.value = JSON.stringify(Object.hasOwn(step, 'value') ? step.value : true)
      break
    case 'approval':
      fields.message = step.message ?? ''
      break
    case 'output':
      fields.from = step.from ?? ''
      break
  }
  return fields
}

function stringField(fields: Fields, key: string): string {
  const value = fields[key]
  return typeof value === 'string' ? value : ''
}

function numberField(fields: Fields, key: string): number | undefined {
  const value = fields[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function parseJson(text: string, fallback: unknown): unknown {
  if (!text.trim()) return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

function objectField(fields: Fields, key: string, fallback: Record<string, unknown>): Record<string, unknown> {
  const value = parseJson(stringField(fields, key), fallback)
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fallback
}

export function fieldsToStep(node: Node, fields: Fields, graph: Graph, base?: PathStep): PathStep {
  const kind = node.kind as PathStepKind
  const outgoing = graph.edges.filter((edge) => edge.from === node.id)
  const step: PathStep = { ...(base ?? {}), id: node.id, kind }
  delete step.next
  delete step.yes
  delete step.no
  if (kind === 'condition') {
    const yes = outgoing.find((edge) => edge.branch === 'yes')?.to
    const no = outgoing.find((edge) => edge.branch === 'no')?.to
    if (yes) step.yes = yes
    if (no) step.no = no
  } else if (kind !== 'output') {
    step.next = outgoing[0]?.to ?? ''
  }
  switch (kind) {
    case 'trigger': {
      const text = stringField(fields, 'inputSchema').trim()
      if (text) step.input_schema = parseJson(text, {}) as Record<string, unknown>
      else delete step.input_schema
      break
    }
    case 'tool':
      step.tool = stringField(fields, 'tool').trim()
      step.params = objectField(fields, 'params', {})
      step.timeout_ms = numberField(fields, 'timeout_ms') ?? 30000
      if (numberField(fields, 'retryMax')) step.retry = { max: numberField(fields, 'retryMax')!, backoff: (stringField(fields, 'retryBackoff') === 'fixed' ? 'fixed' : 'exp') }
      else delete step.retry
      if (stringField(fields, 'out').trim()) step.out = stringField(fields, 'out').trim()
      else delete step.out
      break
    case 'reason':
      step.task = stringField(fields, 'task')
      step.input = objectField(fields, 'input', {})
      step.out_schema = objectField(fields, 'outSchema', { type: 'string' })
      step.timeout_ms = numberField(fields, 'timeout_ms') ?? 120000
      if (stringField(fields, 'out').trim()) step.out = stringField(fields, 'out').trim()
      else delete step.out
      break
    case 'python':
      step.input = objectField(fields, 'input', {})
      step.input_schema = objectField(fields, 'inputSchema', { type: 'object' })
      step.output_schema = objectField(fields, 'outputSchema', { type: 'object' })
      step.code = stringField(fields, 'code')
      step.imports_allow = stringField(fields, 'imports').split(',').map((value) => value.trim()).filter(Boolean)
      step.timeout_ms = numberField(fields, 'timeout_ms') ?? 30000
      step.memory_limit = numberField(fields, 'memory_limit') ?? 256
      step.network = false
      step.fs_write = false
      if (stringField(fields, 'out').trim()) step.out = stringField(fields, 'out').trim()
      else delete step.out
      break
    case 'condition':
      step.on = stringField(fields, 'on')
      step.op = (stringField(fields, 'op') || 'empty') as PathStep['op']
      step.value = parseJson(stringField(fields, 'value'), true)
      break
    case 'approval':
      step.message = stringField(fields, 'message')
      if (stringField(fields, 'out').trim()) step.out = stringField(fields, 'out').trim()
      break
    case 'output':
      step.from = stringField(fields, 'from')
      break
  }
  return step
}

function layoutPositions(edges: Array<{ from: string; to: string; branch?: Branch | null }>, ids: string[]): Map<string, Point> {
  const positions = new Map<string, Point>()
  const parents = new Map<string, string[]>()
  for (const id of ids) parents.set(id, [])
  for (const edge of edges) if (parents.has(edge.to) && parents.has(edge.from)) parents.get(edge.to)!.push(edge.from)
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const resolve = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!
    if (visiting.has(id)) return 0
    visiting.add(id)
    const sources = parents.get(id) ?? []
    const value = sources.length ? Math.max(...sources.map(resolve)) + 1 : 0
    visiting.delete(id)
    depth.set(id, value)
    return value
  }
  const layers = new Map<number, string[]>()
  for (const id of ids) {
    const layer = resolve(id)
    const list = layers.get(layer) ?? []
    list.push(id)
    layers.set(layer, list)
  }
  for (const [layer, list] of layers) {
    const offset = Math.max(0, (2 - list.length)) * 170
    list.forEach((id, index) => positions.set(id, { x: 80 + layer * 470, y: 100 + offset + index * 360 }))
  }
  return positions
}

export function pathToGraph(path: PathDraft | PathDefinition, layout?: Map<string, Point>): Graph {
  const steps = path.steps
  const edges: Graph['edges'] = []
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'condition') {
      if (step.yes) edges.push({ id: edgeId(step.id, step.yes, 'yes'), from: step.id, to: step.yes, type: 'text', branch: 'yes' })
      if (step.no) edges.push({ id: edgeId(step.id, step.no, 'no'), from: step.id, to: step.no, type: 'text', branch: 'no' })
      continue
    }
    if (step.kind === 'output') continue
    const to = step.next ?? steps[index + 1]?.id
    if (to && steps.some((item) => item.id === to)) edges.push({ id: edgeId(step.id, to), from: step.id, to, type: 'text', branch: null })
  }
  const ids = steps.map((step) => step.id)
  const auto = layoutPositions(edges, ids)
  const nodes: Node[] = steps.map((step) => {
    const kind = step.kind as NodeKind
    return {
      id: step.id,
      kind,
      at: layout?.get(step.id) ?? auto.get(step.id) ?? { x: 80, y: 80 },
      size: null,
      locked: false,
      fields: stepToFields(step),
      schedule: null,
    }
  })
  return { nodes, edges, strokes: [] }
}

export function graphToPathDraft(graph: Graph, previous: PathDraft): PathDraft {
  const ids = new Set(graph.nodes.map((node) => node.id))
  const order = previous.steps.map((step) => step.id).filter((id) => ids.has(id))
  const pathNodes = graph.nodes.filter((node) => isPathStepKind(node.kind))
  for (const node of pathNodes) if (!order.includes(node.id)) order.push(node.id)
  const byId = new Map(pathNodes.map((node) => [node.id, node]))
  const bases = new Map(previous.steps.map((step) => [step.id, step]))
  const steps = order.map((id) => {
    const node = byId.get(id)!
    return fieldsToStep(node, node.fields, graph, bases.get(id))
  })
  return { ...previous, steps }
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((key) => [key, stable((value as Record<string, unknown>)[key])]))
  }
  return value
}

export function samePathContent(a: PathDraft | null, b: PathDraft | null): boolean {
  if (!a || !b) return a === b
  return JSON.stringify(stable({ title: a.title, bind_bot: a.bind_bot, steps: a.steps })) === JSON.stringify(stable({ title: b.title, bind_bot: b.bind_bot, steps: b.steps }))
}

function pathStepStatus(status: string): WorkflowStep['status'] {
  if (status === 'running' || status === 'approval' || status === 'done' || status === 'failed' || status === 'stopped' || status === 'skipped') return status
  if (status === 'rejected') return 'failed'
  return 'failed'
}

function pathStepOutput(step: PathRunStep): string | null {
  if (step.output === undefined) return step.summary || null
  if (typeof step.output === 'string') return step.output
  try { return JSON.stringify(step.output, null, 2) } catch { return step.summary || null }
}

export function pathRunSteps(run: PathRun): WorkflowStep[] {
  return run.steps.map((step) => ({
    id: step.step_id,
    nodeId: step.step_id,
    attempt: step.attempt ?? 1,
    requestId: run.request_id ?? '',
    kind: step.kind,
    status: pathStepStatus(step.status),
    input: '',
    output: pathStepOutput(step),
    branch: null,
    passes: 0,
    truncated: false,
    error: step.error,
    startedAt: null,
    endedAt: null,
    title: step.step_id,
    summary: step.summary,
    elapsedMs: step.elapsed_ms,
    failureClass: step.failure_class ?? null,
    nondeterministic: step.nondeterministic,
    codeSha256: step.code_sha256 ?? null,
    tool: step.tool,
    version: step.version,
    action: step.action,
    message: step.message,
  }))
}

export function pathRunSummary(run: PathRunSummary, number: number): RunSummary {
  return {
    id: run.id,
    workflowId: 'path:' + run.path_id,
    revision: 0,
    number,
    source: 'path',
    status: run.status === 'rejected' ? 'failed' : run.status,
    startedAt: run.started_at,
    endedAt: run.status === 'running' || run.status === 'approval' ? null : run.updated_at,
    error: run.error,
    kind: 'path',
    title: run.title,
  }
}
