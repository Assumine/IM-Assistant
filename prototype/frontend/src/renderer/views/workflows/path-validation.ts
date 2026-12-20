import type { PathDraft, PathStep, PathStepKind } from './path-api'

const STEP_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const TOOL_REF = /^[a-z][a-z0-9-]{0,62}(?:@(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2})?(?:\/[a-z][a-z0-9-]{0,62})?$/
const REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_-]{0,63})(?:\.([\w-]+(?:\.[\w-]+)*))?$/
const STEP_KINDS = new Set<PathStepKind>(['trigger', 'tool', 'reason', 'python', 'condition', 'approval', 'output'])

export const STEP_META: Record<PathStepKind, { title: string; description: string }> = {
  trigger: {
    title: '触发',
    description: '路径入口，可省略。可声明 input_schema 校验运行输入。',
  },
  tool: {
    title: '插件工具',
    description: '调用已为绑定 Bot 启用的插件版本或动作，格式 name[@version]/action，参数使用数据映射。',
  },
  reason: {
    title: '模型推理',
    description: '唯一会调用模型的节点。提取任务明确，输出必须符合 JSON Schema。',
  },
  python: {
    title: 'Python 校验',
    description: '确定性计算节点，禁网、禁写、无工具权限；输出必须符合 Schema。',
  },
  condition: {
    title: '条件分支',
    description: '根据一个数据引用比较结果选择 yes 或 no 后继。',
  },
  approval: {
    title: '人工审批',
    description: '暂停运行，等待用户批准或拒绝后继续。',
  },
  output: {
    title: '输出',
    description: '路径必须由输出节点结束；输出值来自一个上游字段。',
  },
}

export function emptyStep(kind: PathStepKind, steps: PathStep[]): PathStep {
  const used = new Set(steps.map((step) => step.id))
  let number = 1
  while (used.has(`s${number}`)) number += 1
  const id = `s${number}`
  switch (kind) {
    case 'trigger': return { id, kind }
    case 'tool': return { id, kind, tool: '', params: {}, out: 'out' }
    case 'reason': return { id, kind, task: '', input: {}, out_schema: { type: 'string' }, out: 'out', timeout_ms: 120000 }
    case 'python': return { id, kind, input: {}, input_schema: { type: 'object' }, output_schema: { type: 'object' }, code: '', imports_allow: ['json'], timeout_ms: 30000, memory_limit: 256, network: false, fs_write: false, out: 'out' }
    case 'condition': return { id, kind, on: '', op: 'empty', value: true, yes: '', no: '' }
    case 'approval': return { id, kind, message: '确认继续吗？' }
    case 'output': return { id, kind, from: '' }
  }
}

export function checkPathDraft(draft: PathDraft): string[] {
  const errors: string[] = []
  if (!draft.title.trim()) errors.push('填写路径标题')
  if (!draft.bind_bot.trim()) errors.push('选择绑定的 Bot')
  if (draft.steps.length < 1 || draft.steps.length > 64) errors.push('路径需要 1–64 个步骤')

  const nodes = new Map<string, PathStep>()
  for (const [index, step] of draft.steps.entries()) {
    if (!STEP_KINDS.has(step.kind)) errors.push(`第 ${index + 1} 步类型无效`)
    if (!STEP_ID.test(step.id)) errors.push(`第 ${index + 1} 步编号无效`)
    if (nodes.has(step.id)) errors.push(`步骤编号 ${step.id} 重复`)
    nodes.set(step.id, step)
    if (step.kind === 'trigger' && index !== 0) errors.push('触发节点只能位于第一步')
    if (step.id === 'trigger' && step.kind !== 'trigger') errors.push('编号 trigger 只能用于触发节点')
    if (step.kind === 'tool') {
      const tool = step.tool?.trim()
      if (!tool) errors.push(`${step.id} 未选择插件`)
      else if (!TOOL_REF.test(tool)) errors.push(`${step.id} 的插件引用应为 name[@version]/action`)
      if (!isRecord(step.params)) errors.push(`${step.id} 工具参数必须是 JSON 对象`)
      if (step.timeout_ms != null && (!Number.isInteger(step.timeout_ms) || step.timeout_ms < 1 || step.timeout_ms > 60000)) errors.push(`${step.id} 工具超时应为 1–60000 ms`)
      if (step.retry && (!Number.isInteger(step.retry.max) || step.retry.max < 0 || step.retry.max > 5)) errors.push(`${step.id} 重试次数应为 0–5`)
    }
    if (step.kind === 'reason') {
      if (!step.task?.trim()) errors.push(`${step.id} 未填写推理任务`)
      if (!isRecord(step.input)) errors.push(`${step.id} 推理输入必须是 JSON 对象`)
      if (!isRecord(step.out_schema)) errors.push(`${step.id} 输出 Schema 必须是 JSON 对象`)
      if (step.timeout_ms != null && (!Number.isInteger(step.timeout_ms) || step.timeout_ms < 1 || step.timeout_ms > 600000)) errors.push(`${step.id} 推理超时应为 1–600000 ms`)
    }
    if (step.kind === 'python') {
      if (!isRecord(step.input)) errors.push(`${step.id} Python 输入必须是 JSON 对象`)
      if (!isRecord(step.input_schema)) errors.push(`${step.id} 输入 Schema 必须是 JSON 对象`)
      if (!isRecord(step.output_schema)) errors.push(`${step.id} 输出 Schema 必须是 JSON 对象`)
      if (!step.code?.trim()) errors.push(`${step.id} 未填写 Python 源码`)
      if (step.timeout_ms != null && (!Number.isInteger(step.timeout_ms) || step.timeout_ms < 100 || step.timeout_ms > 60000)) errors.push(`${step.id} Python 超时应为 100–60000 ms`)
      if (step.memory_limit != null && (!Number.isInteger(step.memory_limit) || step.memory_limit < 16 || step.memory_limit > 512)) errors.push(`${step.id} Python 内存上限应为 16–512 MiB`)
      if (step.retry && (!Number.isInteger(step.retry.max) || step.retry.max < 0 || step.retry.max > 5)) errors.push(`${step.id} 重试次数应为 0–5`)
    }
    if (step.kind === 'approval' && !step.message?.trim()) errors.push(`${step.id} 未填写审批提示`)
    if (step.kind === 'condition') {
      if (!step.on?.trim()) errors.push(`${step.id} 未填写条件数据引用`)
      if (!step.op) errors.push(`${step.id} 未选择条件运算`)
      if (step.op === 'empty' && typeof step.value !== 'boolean') errors.push(`${step.id} 的 empty 比较值必须是布尔值`)
    }
    if (step.kind === 'output' && !step.from?.trim()) errors.push(`${step.id} 未填写输出来源`)
  }

  const parents = new Map<string, Set<string>>([...nodes.keys()].map((id) => [id, new Set<string>()]))
  const successors = new Map<string, string[]>()
  for (const [index, step] of draft.steps.entries()) {
    if (step.kind === 'output') {
      successors.set(step.id, [])
      continue
    }
    if (step.kind === 'condition') {
      const targets = [step.yes ?? '', step.no ?? '']
      if (!targets[0] || !targets[1]) errors.push(`${step.id} 的 yes/no 两个分支都必须连接`)
      if (targets[0] === targets[1]) errors.push(`${step.id} 的两个分支不能相同`)
      successors.set(step.id, targets.filter(Boolean))
    } else {
      const target = step.next ?? draft.steps[index + 1]?.id ?? ''
      if (!target) errors.push(`${step.id} 没有后继；路径必须以输出节点结束`)
      successors.set(step.id, target ? [target] : [])
    }
    for (const target of successors.get(step.id) ?? []) {
      const set = parents.get(target)
      if (!set) {
        errors.push(`${step.id} 指向不存在的步骤 ${target}`)
        continue
      }
      set.add(step.id)
    }
  }

  const start = draft.steps[0]?.id
  if (start) {
    const reachable = new Set<string>()
    const queue = [start]
    while (queue.length) {
      const id = queue.shift()!
      if (reachable.has(id)) continue
      reachable.add(id)
      queue.push(...(successors.get(id) ?? []))
    }
    for (const id of nodes.keys()) if (!reachable.has(id)) errors.push(`步骤 ${id} 不可达`)

    const order: string[] = []
    const visit = new Set<string>()
    const active = new Set<string>()
    const walk = (id: string): boolean => {
      if (active.has(id)) {
        errors.push('路径不允许循环')
        return false
      }
      if (visit.has(id)) return true
      active.add(id)
      for (const next of successors.get(id) ?? []) if (!walk(next)) return false
      active.delete(id)
      visit.add(id)
      order.push(id)
      return true
    }
    walk(start)

    const topological = order.reverse()
    const dominators = new Map<string, Set<string>>()
    for (const id of topological) {
      if (id === start) {
        dominators.set(id, new Set([id]))
        continue
      }
      const sources = [...(parents.get(id) ?? [])].filter((source) => dominators.has(source))
      if (!sources.length) {
        dominators.set(id, new Set([id]))
        continue
      }
      let shared = new Set(dominators.get(sources[0]!))
      for (const source of sources.slice(1)) shared = new Set([...shared].filter((value) => dominators.get(source)?.has(value)))
      shared.add(id)
      dominators.set(id, shared)
    }

    for (const step of draft.steps) {
      const refs: string[] = []
      if (step.kind === 'tool' || step.kind === 'reason' || step.kind === 'python') {
        const tree = step.kind === 'tool' ? step.params : step.input
        collectMappingReferences(tree, step.id, refs, errors)
      } else if (step.kind === 'condition' && step.on) {
        refs.push(step.on)
      } else if (step.kind === 'output' && step.from) {
        refs.push(step.from)
      }

      for (const reference of refs) {
        const match = REFERENCE.exec(reference)
        if (!match) {
          errors.push(`${step.id} 的引用 ${reference} 格式无效`)
          continue
        }
        const root = match[1]!
        const parts = match[2]?.split('.') ?? []
        if (root === 'trigger') {
          if (parts[0] !== 'input') errors.push(`${step.id} 只能引用 $trigger.input`)
        } else {
          if (parts[0] !== 'out') errors.push(`${step.id} 只能引用 $上游.out`)
          if (!nodes.has(root)) errors.push(`${step.id} 引用了不存在的步骤 ${root}`)
          else if (root === step.id) errors.push(`${step.id} 的引用 $${root}.out 不能自引用`)
          else if (!dominators.get(step.id)?.has(root)) errors.push(`${step.id} 的引用 $${root}.out 不能跨分支或引用未来步骤`)
        }
      }
    }
  }

  return [...new Set(errors)]
}

function collectMappingReferences(value: unknown, step: string, refs: string[], errors: string[]) {
  if (typeof value === 'string') {
    if (REFERENCE.test(value) && value.startsWith('$')) refs.push(value)
    else errors.push(`${step} 的映射叶子必须是 $trigger.input 或 $上游.out 引用`)
  } else if (Array.isArray(value)) {
    for (const item of value) collectMappingReferences(item, step, refs, errors)
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) collectMappingReferences(item, step, refs, errors)
  } else {
    errors.push(`${step} 的映射叶子必须是引用，不能使用常量`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
