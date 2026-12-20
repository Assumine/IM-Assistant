import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, CardSection, IconButton, Pill, Spinner } from '../../components/Controls'
import { Dialog } from '../../components/Overlay'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import { deletePath, fetchPaths, preflightPath, savePath, startPathRun, type PathDefinition, type PathDraft, type PathPreflight, type PathRun, type PathRunSummary, type PathStep, type PathStepKind, type PathsSnapshot } from './path-api'
import { PathRunPanel } from './PathRunPanel'
import { STEP_META, checkPathDraft, emptyStep } from './path-validation'
import { fetchPluginCatalog, type PluginCatalog } from './plugin-api'
import './workflow-extensions.css'

interface RuntimeBot { id: string; name: string; kind?: string; group_id?: string | null }
interface RuntimeState { bots: RuntimeBot[] }

const KINDS = Object.keys(STEP_META) as PathStepKind[]
const NEW_INPUT = '{}'
const textOf = (error: unknown) => error instanceof Error ? error.message : String(error)
const formatJson = (value: unknown) => JSON.stringify(value ?? null, null, 2)
const timeOf = (stamp: number) => new Date(stamp).toLocaleString()
const RUN_LABEL: Record<PathRunSummary['status'], string> = {
  running: '运行中', approval: '待审批', failed: '失败', done: '完成', stopped: '已停止', rejected: '已拒绝',
}

function freshPath(bot: string): PathDraft {
  const trigger = emptyStep('trigger', [])
  const output: PathStep = { id: 's2', kind: 'output', from: '$trigger.input' }
  return { title: '新路径', bind_bot: bot, steps: [{ ...trigger, next: output.id }, output] }
}

function pathDraft(path: PathDefinition): PathDraft {
  return { id: path.id, title: path.title, bind_bot: path.bind_bot, steps: path.steps.map((step) => structuredClone(step)), revision: path.revision }
}

function parse(value: string): { value?: unknown; error: string | null } {
  try {
    return { value: JSON.parse(value), error: null }
  } catch (error) {
    return { error: textOf(error) }
  }
}

export function PathStudioView() {
  const store = useStore()
  const [snapshot, setSnapshot] = useState<PathsSnapshot | null>(null)
  const [bots, setBots] = useState<RuntimeBot[]>([])
  const [catalog, setCatalog] = useState<PluginCatalog | null>(null)
  const [draft, setDraft] = useState<PathDraft | null>(null)
  const [dirty, setDirty] = useState(false)
  const [mode, setMode] = useState<'form' | 'json' | 'run'>('form')
  const [jsonText, setJsonText] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [runInput, setRunInput] = useState(NEW_INPUT)
  const [preflight, setPreflight] = useState<PathPreflight | null>(null)
  const [selectedRun, setSelectedRun] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const pendingStart = useRef<{ fingerprint: string; requestId: string } | null>(null)

  useEffect(() => {
    let current = true
    void (async () => {
      try {
        const client = await store.ready()
        const [next, state, pluginCatalog] = await Promise.all([
          fetchPaths(client),
          client.call<RuntimeState>('prototypeState'),
          fetchPluginCatalog(client),
        ])
        if (!current) return
        setSnapshot(next)
        setBots(state.bots)
        setCatalog(pluginCatalog)
        const first = next.paths[0]
        setDraft(first ? pathDraft(first) : freshPath(state.bots[0]?.id ?? ''))
        setJsonText(first ? formatJson(pathDraft(first)) : formatJson(freshPath(state.bots[0]?.id ?? '')))
      } catch (reason) {
        if (current) setError(textOf(reason))
      }
    })()
    return () => { current = false }
  }, [store])

  const errors = useMemo(() => draft ? checkPathDraft(draft) : ['路径尚未加载'], [draft])

  function change(next: PathDraft) {
    setDraft(next)
    setDirty(true)
    setNotice(null)
    setPreflight(null)
  }

  function replaceDraft(next: PathDraft, nextDirty: boolean) {
    setDraft(next)
    setDirty(nextDirty)
    setJsonText(formatJson(next))
    setPreflight(null)
  }

  function selectPath(path: PathDefinition) {
    replaceDraft(pathDraft(path), false)
    setSelectedRun(null)
    setMode('form')
    setError(null)
    setNotice(null)
  }

  function create() {
    const next = freshPath(bots[0]?.id ?? '')
    replaceDraft(next, true)
    setSelectedRun(null)
    setMode('form')
    setNotice('已新建草稿；即使尚未部署插件也可以先保存结构。')
    setError(null)
  }

  async function refresh() {
    try {
      const next = await fetchPaths(await store.ready())
      setSnapshot(next)
    } catch (reason) {
      setError(textOf(reason))
    }
  }

  function normalizedDraft(): PathDraft | null {
    if (!draft) return null
    if (mode !== 'json') return draft
    const parsed = parse(jsonText)
    if (parsed.error || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      setError(`高级 JSON 无法应用：${parsed.error ?? '根节点必须是对象'}`)
      return null
    }
    const next = parsed.value as PathDraft
    setDraft(next)
    return next
  }

  function switchMode(next: 'form' | 'json' | 'run') {
    if (next === mode) return
    if (mode === 'json') {
      const normalized = normalizedDraft()
      if (!normalized) return
      setJsonText(formatJson(normalized))
    } else if (next === 'json' && draft) {
      setJsonText(formatJson(draft))
    }
    setMode(next)
    setError(null)
  }

  async function persist(): Promise<PathDefinition | null> {
    const candidate = normalizedDraft()
    if (!candidate) return null
    const issues = checkPathDraft(candidate)
    if (issues.length) {
      setError(`提交前检查未通过：${issues[0]}${issues.length > 1 ? `，另有 ${issues.length - 1} 项` : ''}`)
      setMode('form')
      return null
    }
    if (!dirty && candidate.id && candidate.revision != null) {
      return snapshot?.paths.find((path) => path.id === candidate.id) ?? null
    }
    setBusy('save')
    try {
      const { path } = await savePath(await store.ready(), candidate)
      replaceDraft(pathDraft(path), false)
      setSnapshot((current) => current ? { ...current, paths: [path, ...current.paths.filter((item) => item.id !== path.id)] } : { paths: [path], runs: [] })
      setNotice(`已保存修订 v${path.revision}`)
      setError(null)
      return path
    } catch (reason) {
      setError(textOf(reason))
      return null
    } finally {
      setBusy(null)
    }
  }

  async function preflightRun() {
    const path = await persist()
    if (!path) return
    const input = parse(runInput)
    if (input.error) {
      setError(`运行输入不是有效 JSON：${input.error}`)
      return
    }
    setBusy('preflight')
    setPreflight(null)
    try {
      const result = await preflightPath(await store.ready(), path.id, path.revision, input.value)
      setPreflight(result)
      setNotice(result.warnings.length ? `检查通过，有 ${result.warnings.length} 条提示` : '检查通过，可以开始运行')
      setError(null)
    } catch (reason) {
      setError(textOf(reason))
    } finally {
      setBusy(null)
    }
  }

  async function startRun() {
    const path = await persist()
    if (!path) return
    const input = parse(runInput)
    if (input.error) {
      setError(`运行输入不是有效 JSON：${input.error}`)
      return
    }
    setBusy('run')
    const fingerprint = JSON.stringify({ path: path.id, revision: path.revision, input: input.value })
    const reused = pendingStart.current?.fingerprint === fingerprint ? pendingStart.current : null
    const requestId = reused?.requestId ?? crypto.randomUUID()
    pendingStart.current = { fingerprint, requestId }
    try {
      const checked = preflight ?? await preflightPath(await store.ready(), path.id, path.revision, input.value)
      setPreflight(checked)
      const { run } = await startPathRun(await store.ready(), path.id, path.revision, input.value, requestId)
      pendingStart.current = null
      setSelectedRun(run.id)
      setSnapshot((current) => current ? { ...current, runs: [summaryOf(run), ...current.runs.filter((item) => item.id !== run.id)] } : current)
      setNotice(`运行 ${run.id} 已开始`)
      setError(null)
    } catch (reason) {
      setError(`${textOf(reason)}${reused ? '（已沿用同一请求编号重试）' : '（再次运行且参数未变时会沿用同一请求编号）'}`)
    } finally {
      setBusy(null)
    }
  }

  async function remove() {
    if (!draft?.id) return
    setConfirmDelete(false)
    setBusy('delete')
    try {
      await deletePath(await store.ready(), draft.id)
      const next = snapshot ? { ...snapshot, paths: snapshot.paths.filter((path) => path.id !== draft.id) } : null
      setSnapshot(next)
      const fallback = next?.paths[0]
      replaceDraft(fallback ? pathDraft(fallback) : freshPath(bots[0]?.id ?? ''), !fallback)
      setSelectedRun(null)
      setNotice('路径已删除')
    } catch (reason) {
      setError(textOf(reason))
    } finally {
      setBusy(null)
    }
  }

  if (!snapshot || !draft) {
    return (
      <div className="path-studio path-studio-loading">
        {error ? <Text role="alert" tone="danger">{error}</Text> : <><Spinner /><Text tone="secondary">正在读取路径…</Text></>}
      </div>
    )
  }

  const paths = snapshot.paths
  const runs = snapshot.runs.filter((run) => !draft.id || run.path_id === draft.id)

  return (
    <div className="path-studio">
      <aside className="path-list-pane">
        <HStack gap={8} className="workflow-extension-heading path-list-heading">
          <VStack gap={1} grow><Text size="title3" weight="semibold">路径</Text><Text size="caption" tone="secondary">单 Bot、可审计、可重试</Text></VStack>
          <IconButton title="新建路径" icon="plus" onClick={create} />
        </HStack>
        <div className="path-list-scroll">
          <div className="path-list-group">已保存路径</div>
          {paths.length === 0 ? <Text className="path-list-empty" size="caption" tone="secondary">还没有路径。可以先建立不含插件的结构。</Text> : paths.map((path) => (
            <button key={path.id} type="button" className={`path-list-row${draft.id === path.id ? ' selected' : ''}`} onClick={() => selectPath(path)}>
              <VStack gap={1} grow><Text truncate weight="medium">{path.title}</Text><Text size="caption" tone="secondary">v{path.revision} · {path.steps.length} 步 · {timeOf(path.updated_at)}</Text></VStack>
            </button>
          ))}
          <div className="path-list-group">最近运行</div>
          {runs.length === 0 ? <Text className="path-list-empty" size="caption" tone="secondary">暂无运行记录</Text> : runs.slice(0, 30).map((run) => (
            <button key={run.id} type="button" className={`path-list-row${selectedRun === run.id ? ' selected' : ''}`} onClick={() => { setSelectedRun(run.id); setMode('run') }}>
              <VStack gap={1} grow><HStack gap={6}><Text truncate weight="medium">{run.title}</Text><span className={`path-status tone-${run.status === 'failed' || run.status === 'rejected' ? 'danger' : run.status === 'done' ? 'added' : run.status === 'approval' ? 'attention' : 'secondary'}`}>{RUN_LABEL[run.status]}</span></HStack><Text size="caption" tone="secondary">{timeOf(run.started_at)} · {run.id.slice(0, 10)}</Text></VStack>
            </button>
          ))}
        </div>
      </aside>

      <main className="path-main">
        {selectedRun ? (
          <div className="path-run-wrap">
            <PathRunPanel runId={selectedRun} onClose={() => setSelectedRun(null)} onChanged={() => void refresh()} />
          </div>
        ) : (
          <div className="path-editor-scroll">
            <div className="path-editor-header">
              <HStack gap={8} wrap align="center">
                <VStack gap={1} grow>
                  <Text size="title3" weight="semibold">{draft.id ? '编辑路径' : '新建路径'}</Text>
                  <Text size="caption" tone="secondary">所有引用只支持 $trigger.input 和确定会先执行的上游 $id.out。</Text>
                </VStack>
                <div className="workflow-extension-tabs" role="tablist" aria-label="路径编辑模式">
                  <button type="button" role="tab" aria-selected={mode === 'form'} className={mode === 'form' ? 'selected' : ''} onClick={() => switchMode('form')}>节点表单</button>
                  <button type="button" role="tab" aria-selected={mode === 'json'} className={mode === 'json' ? 'selected' : ''} onClick={() => switchMode('json')}>高级 JSON</button>
                  <button type="button" role="tab" aria-selected={mode === 'run'} className={mode === 'run' ? 'selected' : ''} onClick={() => switchMode('run')}>检查与运行</button>
                </div>
              </HStack>
              <HStack gap={8} wrap justify="flex-end">
                {draft.id ? <Button kind="secondary" disabled={busy !== null} onClick={() => setConfirmDelete(true)}>删除</Button> : null}
                <Button kind="secondary" disabled={busy !== null} onClick={() => { setMode('form'); setNotice(`本地检查：${errors.length ? `${errors.length} 项待处理` : '通过'}`); setError(errors[0] ?? null) }}>提交前检查</Button>
                <Button disabled={busy !== null} onClick={() => void persist()}>{busy === 'save' ? '保存中…' : `保存修订${draft.revision != null ? ` v${draft.revision + 1}` : ''}`}</Button>
              </HStack>
            </div>

            {error ? <div className="path-alert" role="alert"><Text tone="danger">{error}</Text></div> : null}
            {notice ? <div className="path-alert" role="status"><Text>{notice}</Text></div> : null}
            {errors.length ? <details className="path-errors" open={errors.length < 5}><summary>{errors.length} 项提交前检查</summary>{errors.map((item) => <Text key={item} size="caption" tone="attention">{item}</Text>)}</details> : null}

            {mode === 'form' ? (
              <PathForm draft={draft} bots={bots} catalog={catalog} onChange={change} />
            ) : mode === 'json' ? (
              <CardSection title="路径 JSON" footer="保存或切换回表单时会校验结构。">
                <textarea className="path-json-editor" value={jsonText} spellCheck={false} onChange={(event) => { setJsonText(event.target.value); setDirty(true); setNotice(null); setPreflight(null) }} />
              </CardSection>
            ) : (
              <RunSetup draft={draft} input={runInput} preflight={preflight}
                busy={busy} onInput={(value) => { setRunInput(value); setPreflight(null) }}
                onPreflight={() => void preflightRun()} onRun={() => void startRun()} />
            )}
          </div>
        )}
      </main>

      <Dialog open={confirmDelete} title={`删除路径“${draft.title}”？`} message="运行记录会保留，但之后不能再启动这条路径。" cancel="取消"
        actions={[{ title: '删除路径', destructive: true, action: () => void remove() }]} onClose={() => setConfirmDelete(false)} />
    </div>
  )
}

function PathForm({ draft, bots, catalog, onChange }: { draft: PathDraft; bots: RuntimeBot[]; catalog: PluginCatalog | null; onChange: (path: PathDraft) => void }) {
  const [addKind, setAddKind] = useState<PathStepKind>('tool')
  const patch = (fields: Partial<PathDraft>) => onChange({ ...draft, ...fields })
  const patchStep = (index: number, step: PathStep) => patch({ steps: draft.steps.map((item, at) => at === index ? step : item) })

  function add() {
    const step = emptyStep(addKind, draft.steps)
    const last = draft.steps.length - 1
    const steps = [...draft.steps]
    if (last >= 0 && steps[last]!.kind !== 'condition' && steps[last]!.kind !== 'output' && !steps[last]!.next) steps[last] = { ...steps[last]!, next: step.id }
    if (step.kind !== 'condition' && step.kind !== 'output' && draft.steps[last]?.kind !== 'output') {
      // The new node is followed by the previous terminal node when one exists.
      const terminal = steps[last]?.kind === 'output' ? steps.pop() : null
      steps.push(step)
      if (terminal) {
        steps[steps.length - 1] = { ...step, next: terminal.id }
        steps.push(terminal)
      }
    } else {
      steps.push(step)
    }
    patch({ steps })
  }

  function move(index: number, by: -1 | 1) {
    const at = index + by
    if (at < 0 || at >= draft.steps.length) return
    const steps = [...draft.steps]
    ;[steps[index], steps[at]] = [steps[at]!, steps[index]!]
    patch({ steps })
  }

  function remove(index: number) {
    patch({ steps: draft.steps.filter((_, at) => at !== index) })
  }

  return (
    <VStack gap={10}>
      <CardSection title="基本信息">
        <label className="path-field"><span>标题</span><input className="path-input" value={draft.title} onChange={(event) => patch({ title: event.target.value })} /></label>
        <label className="path-field"><span>绑定 Bot</span><select className="path-input" value={draft.bind_bot} onChange={(event) => patch({ bind_bot: event.target.value })}><option value="">选择 Bot</option>{bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name} · {bot.id}</option>)}</select></label>
      </CardSection>

      <div className="path-steps-heading">
        <VStack gap={1} grow><Text weight="semibold">节点</Text><Text size="caption" tone="secondary">默认按列表顺序执行；condition 使用 yes/no，其余节点可指定唯一 next。</Text></VStack>
        <select className="path-input path-add-kind" value={addKind} onChange={(event) => setAddKind(event.target.value as PathStepKind)}>{KINDS.map((kind) => <option key={kind} value={kind}>{STEP_META[kind].title}</option>)}</select>
        <Button kind="secondary" onClick={add}>添加节点</Button>
      </div>

      <div className="path-step-list">
        {draft.steps.map((step, index) => (
          <StepEditor key={`${step.id}:${index}`} step={step} index={index} steps={draft.steps} catalog={catalog} bindBot={draft.bind_bot}
            onChange={(next) => patchStep(index, next)} onMove={(by) => move(index, by)} onDelete={() => remove(index)} />
        ))}
      </div>
    </VStack>
  )
}

function StepEditor({ step, index, steps, catalog, bindBot, onChange, onMove, onDelete }: {
  step: PathStep
  index: number
  steps: PathStep[]
  catalog: PluginCatalog | null
  bindBot: string
  onChange: (step: PathStep) => void
  onMove: (by: -1 | 1) => void
  onDelete: () => void
}) {
  const set = (fields: Partial<PathStep>) => onChange({ ...step, ...fields })
  const targets = steps.filter((item) => item.id !== step.id)
  const toolOptions = useMemo(() => {
    if (!catalog) return [] as { ref: string; label: string }[]
    const grants = new Map(catalog.grants.filter((grant) => grant.bot_id === bindBot && grant.enabled).map((grant) => [grant.name, grant]))
    const options: { ref: string; label: string }[] = []
    for (const plugin of catalog.plugins) {
      const grant = grants.get(plugin.name)
      if (!grant) continue
      const version = plugin.versions.find((item) => item.version === grant.version && item.installed && item.compatible)
      if (!version) continue
      const definitions = Object.keys(version.actions ?? {})
      if (definitions.length) {
        for (const action of definitions) {
          options.push({ ref: `${plugin.name}@${version.version}/${action}`, label: `${plugin.name}@${version.version}/${action}` })
        }
      } else {
        options.push({ ref: `${plugin.name}@${version.version}`, label: `${plugin.name}@${version.version}` })
      }
    }
    return options
  }, [bindBot, catalog])

  function type(kind: PathStepKind) {
    const next = emptyStep(kind, steps.filter((item) => item.id !== step.id))
    const carryNext = kind !== 'condition' && kind !== 'output' ? step.next : undefined
    onChange({ ...next, id: step.id, ...(carryNext ? { next: carryNext } : {}) })
  }

  return (
    <article className={`path-step kind-${step.kind}`}>
      <div className="path-step-head">
        <span className="path-step-number">{index + 1}</span>
        <select className="path-input path-kind" value={step.kind} onChange={(event) => type(event.target.value as PathStepKind)}>{KINDS.map((kind) => <option key={kind} value={kind}>{STEP_META[kind].title}</option>)}</select>
        <input className="path-input path-step-id" aria-label="步骤编号" value={step.id} onChange={(event) => set({ id: event.target.value })} />
        <Text className="path-step-description" size="caption" tone="secondary" grow>{STEP_META[step.kind].description}</Text>
        <IconButton title="上移" icon="chevron.up" disabled={index === 0} onClick={() => onMove(-1)} />
        <IconButton title="下移" icon="chevron.down" disabled={index === steps.length - 1} onClick={() => onMove(1)} />
        <IconButton title="删除节点" icon="trash" onClick={onDelete} />
      </div>

      {step.kind === 'trigger' ? (
        <JsonField label="输入 Schema（可选）" value={step.input_schema} onChange={(input_schema) => set({ input_schema: input_schema as Record<string, unknown> })} />
      ) : null}
      {step.kind === 'tool' ? (
        <>
          <label className="path-field"><span>插件动作</span>
            <input className="path-input" list={`path-tool-options-${step.id}`} placeholder="选择已启用插件动作，或输入 name@version/action"
              value={step.tool ?? ''} onChange={(event) => set({ tool: event.target.value })} />
            <datalist id={`path-tool-options-${step.id}`}>
              {toolOptions.map((item) => <option key={item.ref} value={item.ref}>{item.label}</option>)}
            </datalist>
          </label>
          <JsonField label="参数映射" value={step.params ?? {}} onChange={(params) => set({ params: params as Record<string, unknown> })} />
          <label className="path-field"><span>输出名（可选）</span><input className="path-input" placeholder="result" value={step.out ?? ''} onChange={(event) => set({ out: event.target.value || undefined })} /></label>
          <div className="path-field-row"><NumberField label="超时 ms" value={step.timeout_ms} onChange={(timeout_ms) => set({ timeout_ms })} /><NumberField label="重试次数" value={step.retry?.max} onChange={(max) => set({ retry: { max: max ?? 0, backoff: step.retry?.backoff ?? 'exp' } })} /><label className="path-field"><span>重试退避</span><select className="path-input" value={step.retry?.backoff ?? 'exp'} onChange={(event) => set({ retry: { max: step.retry?.max ?? 0, backoff: event.target.value as 'exp' | 'fixed' } })}><option value="exp">指数 exp</option><option value="fixed">固定 fixed</option></select></label></div>
        </>
      ) : null}
      {step.kind === 'reason' ? (
        <>
          <label className="path-field"><span>推理任务</span><textarea className="path-input" rows={3} value={step.task ?? ''} onChange={(event) => set({ task: event.target.value })} /></label>
          <JsonField label="推理输入" value={step.input ?? {}} onChange={(input) => set({ input: input as Record<string, unknown> })} />
          <JsonField label="输出 Schema" value={step.out_schema ?? { type: 'string' }} onChange={(out_schema) => set({ out_schema: out_schema as Record<string, unknown> })} />
          <NumberField label="超时 ms" value={step.timeout_ms} onChange={(timeout_ms) => set({ timeout_ms })} />
        </>
      ) : null}
      {step.kind === 'python' ? (
        <>
          <JsonField label="输入映射" value={step.input ?? {}} onChange={(input) => set({ input: input as Record<string, unknown> })} />
          <JsonField label="输入 Schema" value={step.input_schema ?? { type: 'object' }} onChange={(input_schema) => set({ input_schema: input_schema as Record<string, unknown> })} />
          <JsonField label="输出 Schema" value={step.output_schema ?? { type: 'object' }} onChange={(output_schema) => set({ output_schema: output_schema as Record<string, unknown> })} />
          <label className="path-field"><span>Python 源码</span><textarea className="path-input path-code-input" rows={6} value={step.code ?? ''} onChange={(event) => set({ code: event.target.value })} /></label>
          <label className="path-field"><span>允许导入</span><input className="path-input" placeholder="json,re,statistics" value={(step.imports_allow ?? []).join(',')} onChange={(event) => set({ imports_allow: event.target.value.split(',').map((value) => value.trim()).filter(Boolean) })} /></label>
          <div className="path-field-row"><NumberField label="超时 ms" value={step.timeout_ms} onChange={(timeout_ms) => set({ timeout_ms })} /><NumberField label="内存 MiB" value={step.memory_limit} onChange={(memory_limit) => set({ memory_limit })} /></div>
          <div className="path-field-row"><label className="path-field"><span>网络</span><input className="path-input" value="禁用" disabled /></label><label className="path-field"><span>文件写入</span><input className="path-input" value="禁用" disabled /></label></div>
        </>
      ) : null}
      {step.kind === 'condition' ? (
        <>
          <label className="path-field"><span>数据引用</span><input className="path-input" placeholder="$s2.out" value={step.on ?? ''} onChange={(event) => set({ on: event.target.value })} /></label>
          <div className="path-field-row"><label className="path-field"><span>运算</span><select className="path-input" value={step.op ?? 'empty'} onChange={(event) => set({ op: event.target.value as PathStep['op'] })}>{['empty','eq','ne','gt','gte','lt','lte','contains'].map((op) => <option key={op} value={op}>{op}</option>)}</select></label><JsonField label="比较值" value={Object.hasOwn(step, 'value') ? step.value : true} onChange={(value) => set({ value })} /></div>
          <div className="path-field-row"><TargetField label="yes" value={step.yes} options={targets} onChange={(yes) => set({ yes })} /><TargetField label="no" value={step.no} options={targets} onChange={(no) => set({ no })} /></div>
        </>
      ) : null}
      {step.kind === 'approval' ? <label className="path-field"><span>审批提示</span><textarea className="path-input" rows={2} value={step.message ?? ''} onChange={(event) => set({ message: event.target.value })} /></label> : null}
      {step.kind === 'output' ? <label className="path-field"><span>输出来源</span><input className="path-input" placeholder="$s3.out" value={step.from ?? ''} onChange={(event) => set({ from: event.target.value })} /></label> : null}
      {step.kind !== 'condition' && step.kind !== 'output' ? <TargetField label="下一步" value={step.next} options={targets} allowEmpty onChange={(next) => set({ next: next || undefined })} /> : null}

    </article>
  )
}

function RunSetup({ draft, input, preflight, busy, onInput, onPreflight, onRun }: {
  draft: PathDraft
  input: string
  preflight: PathPreflight | null
  busy: string | null
  onInput: (value: string) => void
  onPreflight: () => void
  onRun: () => void
}) {
  return (
    <VStack gap={10}>
      <CardSection title="运行输入" footer="任意 JSON。未保存的修改会在检查前自动保存。">
        <textarea className="path-json-editor path-run-input" value={input} spellCheck={false} onChange={(event) => onInput(event.target.value)} />
      </CardSection>
      {preflight ? (
        <CardSection title="检查结果" accessory={<Pill outlined>{preflight.ok ? '通过' : '未通过'}</Pill>}>
          {preflight.warnings.length ? preflight.warnings.map((warning) => <Text key={warning} size="caption" tone="attention">{warning}</Text>) : <Text size="caption" tone="secondary">没有额外提示。</Text>}
          {Object.entries(preflight.versions).map(([step, version]) => <HStack key={step} gap={6} wrap><Text size="caption">{step}</Text><Text size="caption" tone="secondary">{version.name}@{version.version}{version.action ? `/${version.action}` : ''} · {version.sha256.slice(0, 12)}</Text></HStack>)}
        </CardSection>
      ) : null}
      <HStack gap={8} justify="flex-end">
        <Button kind="secondary" disabled={busy !== null} onClick={onPreflight}>{busy === 'preflight' ? '检查中…' : '检查路径'}</Button>
        <Button disabled={busy !== null} onClick={onRun}>{busy === 'run' ? '启动中…' : `运行 ${draft.title}`}</Button>
      </HStack>
    </VStack>
  )
}

function JsonField({ label, value, onChange }: { label: string; value: unknown; onChange: (value: unknown) => void }) {
  const serialized = formatJson(value)
  const [text, setText] = useState(serialized)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setText(serialized), [serialized])
  return (
    <label className={`path-field json-field${error ? ' invalid' : ''}`}>
      <span>{label}</span>
      <textarea className="path-input path-json-inline" rows={4} spellCheck={false} value={text} onChange={(event) => {
        const next = event.target.value
        setText(next)
        const parsed = parse(next)
        setError(parsed.error)
        if (!parsed.error) onChange(parsed.value)
      }} />
      {error ? <Text size="caption" tone="danger">{error}</Text> : null}
    </label>
  )
}

function NumberField({ label, value, onChange }: { label: string; value?: number; onChange: (value: number | undefined) => void }) {
  return <label className="path-field"><span>{label}</span><input className="path-input" type="number" min={0} value={value ?? ''} onChange={(event) => onChange(event.target.value === '' ? undefined : Number(event.target.value))} /></label>
}

function TargetField({ label, value, options, allowEmpty, onChange }: { label: string; value?: string; options: PathStep[]; allowEmpty?: boolean; onChange: (value: string) => void }) {
  return <label className="path-field"><span>{label}</span><select className="path-input" value={value ?? ''} onChange={(event) => onChange(event.target.value)}>{allowEmpty ? <option value="">按顺序自动连接</option> : <option value="">选择步骤</option>}{options.map((step) => <option key={step.id} value={step.id}>{step.id} · {STEP_META[step.kind].title}</option>)}</select></label>
}

function summaryOf(run: PathRun): PathRunSummary {
  return {
    id: run.id, path_id: run.path_id, title: run.title, bind_bot: run.bind_bot, status: run.status,
    started_at: run.started_at, updated_at: run.updated_at, error: run.error, warnings: run.warnings, request_id: run.request_id,
  }
}
