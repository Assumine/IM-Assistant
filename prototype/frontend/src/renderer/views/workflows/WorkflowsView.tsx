import { useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Screen } from '@shared/analytics'
import { Button, IconButton } from '../../components/Controls'
import { Dialog } from '../../components/Overlay'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useModel } from '../../lib/observable'
import { prefs, usePref } from '../../lib/prefs'
import { WindowBarSlots } from '../WindowBar'
import { useTr } from '../../lib/use-language'
import { SandboxReview } from '../SandboxReview'
import { useScreenViewed } from '../../store/analytics'
import { useStore } from '../../store/context'
import { createWorkflow, deleteWorkflow, fetchWorkflow, fetchWorkflowRun, renameWorkflow, restoreWorkflowVersion, retryWorkflowStep, runWorkflowStep, saveWorkflowGraph, saveWorkflowScript, setWorkflowEnabled, startWorkflowRun, stopWorkflowRun, stopWorkflowStep, decideWorkflowStep, workflowRuns, workflowVersion, workflowVersions } from './api'
import { UndoStack } from './history'
import { isWorkflowPinned, pinWorkflow } from './pins'
import { GraphSaver, type FlushResult } from './save'
import { WorkflowCanvas } from './WorkflowCanvas'
import { WorkflowHud } from './WorkflowHud'
import { WorkflowChat } from './WorkflowChat'
import { ChatSidePanel, useSidePanelWidth } from '../chat/ChatSidePanel'
import type { BotRef } from '../../lib/bot-ref'
import type { RosterItem } from '../../store/app-model'
import { cloneGraphNewIds, copyTitle, emptyGraph, latestStepByNode, matchesCanvas, mergeRunPage, researchLabel, workflowOptions, type Graph, type RunDetail, type RunPage, type RunSummary, type WorkflowDetail, type WorkflowStep, type WorkflowVersion } from './workflow'
import './workflows.css'

/** What the canvas keeps beside the chat. */
const CANVAS_MIN = 320

type Phase = 'begin' | 'change' | 'end' | 'text'

/** What the page's list asks the canvas for: a workflow to show, or a new one. A new object each time, so asking again counts. */
export type WorkflowFocus = { id: string } | { create: true }

/**
 * One computer's workflow on the canvas. `focus`: what the list asked for, done once (`onFocused` lets it go);
 * `shown`: the workflow shown here last, to show again; `onShown`: the workflow shown, for the list.
 * `roster` and `openChat`: the bots the chat beside the canvas can be with, and where a bot's chat opens.
 */
export function WorkflowsView({ focus, onFocused, shown: lastShown, onShown, roster, openChat }: {
  focus: WorkflowFocus | null
  onFocused: () => void
  shown: string | null
  onShown: (id: string | null) => void
  roster: RosterItem[]
  openChat: (ref: BotRef) => void
}) {
  const store = useStore()
  const tr = useTr()
  useModel(store)
  const [selected, setSelected] = useState<string | null>(() =>
    focus && 'id' in focus ? focus.id : store.workflows.some((w) => w.id === lastShown) ? lastShown : null)
  const [undoable, setUndoable] = useState({ undo: false, redo: false })
  const [graph, setGraph] = useState<Graph>(emptyGraph())
  const [ready, setReady] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [{ runs, hasMore }, setRunPage] = useState<RunPage>({ runs: [], hasMore: false })
  const updateRun = (run: RunSummary) => setRunPage((page) => ({ ...page, runs: upsertRun(page.runs, run) }))
  const selection = useRef(selected)
  selection.current = selected
  const loadingOlder = useRef(false)
  const restoring = useRef(false)
  const viewRequest = useRef(0)
  const [liveRun, setLiveRun] = useState<RunDetail | null>(null)
  const [viewed, setViewed] = useState<RunDetail | null>(null)
  const [versions, setVersions] = useState<WorkflowVersion[]>([])
  const [versionGraph, setVersionGraph] = useState<Graph | null>(null)
  const [versionLabelText, setVersionLabelText] = useState<string | null>(null)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [solo, setSolo] = useState<WorkflowStep[]>([])
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [researchOpen, setResearchOpen] = useState(false)
  const [material, setMaterial] = useState('')
  const [acceptance, setAcceptance] = useState('')
  const pendingStart = useRef<{ key: string; requestId: string } | null>(null)
  const launching = useRef<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [scriptOpen, setScriptOpen] = useState(false)
  const [scriptText, setScriptText] = useState('')
  const scriptDirty = useRef(false)
  const [source, setSource] = useState<'graph' | 'script'>('graph')
  const [now, setNow] = useState(() => Date.now())
  const [chrome, setChrome] = useState(true)
  const graphRef = useRef(graph)
  const dirtyRef = useRef(false)
  const hold = useRef(false)
  const history = useRef(new UndoStack<Graph>())
  const saver = useRef<GraphSaver | null>(null)
  const saveTimer = useRef<number | null>(null)
  const textTimer = useRef<number | null>(null)
  const textOpen = useRef(false)
  const inflight = useRef<Promise<FlushResult> | null>(null)
  const previewRef = useRef<WorkflowVersion | null>(null)
  const runIdRef = useRef<string | null>(null)
  const followRef = useRef(true)
  graphRef.current = graph
  const bar = useContext(WindowBarSlots)
  const [chatOpen, setChatOpen] = usePref(prefs.workflowChatOpen)
  const [chatWidth, setChatWidth] = usePref(prefs.detailsPanelWidth)
  const page = useRef<HTMLDivElement>(null)
  const chatPanel = useSidePanelWidth(page, CANVAS_MIN, chatWidth)
  const chatting = chatOpen && !!selected && store.buildsWorkflowsInThreads

  const summary = store.workflows.find((item) => item.id === selected) ?? null
  const options = workflowOptions(store.hello?.workflowFeatures, summary?.researchOwner)
  const historical = viewed !== null && versionGraph === null
  const shown = versionGraph ?? (viewed && historical ? viewed.graph : graph)
  const active = liveRun && matchesCanvas(liveRun, selected, summary?.revision) ? liveRun : null
  const displayedRun = viewed ?? active
  const steps = versionGraph ? [] : historical ? viewed.steps : [...(active?.steps ?? []), ...solo]
  const review = summary?.runChange?.review
  const phase = displayedRun?.research?.phase ?? (review?.runId === displayedRun?.id ? review?.phase : undefined)
  const reviewing = phase === 'review_pending' || phase === 'reviewing'
  const researchRun = displayedRun ?? runs.find((run) => matchesCanvas(run, selected, summary?.revision))
  const live = reviewing || (!!displayedRun && (displayedRun.status === 'running' || displayedRun.status === 'approval'
    || displayedRun.status === 'stopping'))
  const screen: Screen = !selected ? 'workflows' : versionGraph || historical ? 'workflowRun' : 'workflowEditor'
  useScreenViewed(screen, selected)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    void store.loadWorkflowSummaries()
  }, [store])

  useEffect(() => {
    if (!focus) return
    onFocused()
    if ('create' in focus) void create()
    else open(focus.id)
  }, [focus])

  useEffect(() => onShown(selected), [selected])

  useEffect(() => {
    if (hold.current || selected || !store.workflows.length) return
    setSelected(store.workflows[0]!.id)
  }, [store.workflows, selected])

  useEffect(() => {
    if (!store.workflowDeleted) return
    hold.current = true
    setSelected(null)
    setNotice(store.workflowDeleted)
    store.clearWorkflowDeleted()
  }, [store.workflowDeleted, store])

  const sync = (id: string | null, dirty: boolean) => {
    store.setWorkflowSession(id ? { id, dirty, runId: runIdRef.current, followLive: followRef.current } : null)
  }
  const noteHistory = () => setUndoable({ undo: history.current.canUndo, redo: history.current.canRedo })

  const adopt = (workflow: WorkflowDetail) => {
    const next = structuredClone(workflow.graph)
    graphRef.current = next
    setGraph(next)
    setReady(true)
    dirtyRef.current = false
    history.current.clear()
    noteHistory()
    setVersionGraph(null)
    setVersionLabelText(null)
    setPreviewId(null)
    previewRef.current = null
    saver.current = new GraphSaver(workflow.revision, async (base, nextGraph) => saveWorkflowGraph(await store.ready(), workflow.id, base, nextGraph))
    setSource(workflow.source ?? 'graph')
    if (!scriptDirty.current) setScriptText(workflow.script ?? '')
    sync(workflow.id, false)
    store.upsertWorkflow(workflow)
    store.rememberWorkflowDetail(workflow)
  }

  useEffect(() => {
    setVersions([])
    showCurrent()
    setRunPage({ runs: [], hasMore: false })
    setLiveRun(null)
    runIdRef.current = null
    if (!selected) {
      setReady(false)
      sync(null, false)
      return
    }
    let cancel = false
    setReady(false)
    setViewed(null)
    setSolo([])
    setResearchOpen(false)
    setStarting(false)
    setMaterial('')
    setAcceptance('')
    pendingStart.current = null
    followRef.current = true
    void (async () => {
      try {
        const client = await store.ready()
        const { workflow } = await fetchWorkflow(client, selected, false)
        if (cancel) return
        adopt(workflow)
        const page = await workflowRuns(client, selected, 20)
        if (cancel) return
        setRunPage(page)
        const review = workflow.runChange?.review
        const open = page.runs.find((run) => matchesCanvas(run, selected, workflow.revision) && (run.status === 'running' || run.status === 'approval' || run.status === 'stopping'
          || (review?.runId === run.id && (review.phase === 'review_pending' || review.phase === 'reviewing'))))
        if (open) {
          const { run } = await fetchWorkflowRun(client, open.id)
          if (cancel) return
          runIdRef.current = run.id
          setLiveRun(run)
          sync(selected, dirtyRef.current)
        } else {
          runIdRef.current = null
          setLiveRun(null)
        }
      } catch (error) {
        if (!cancel && !store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => { cancel = true }
  }, [selected])

  useEffect(() => {
    const detail = store.workflowDetail
    if (!detail || detail.id !== selected || dirtyRef.current) return
    adopt(detail)
  }, [store.workflowDetailToken])

  useEffect(() => {
    const run = store.workflowRun
    if (!run || run.workflowId !== selected) return
    // The run opened from history is a snapshot. Keep that snapshot current, or Stop
    // leaves it on "Waiting 0s" after the host has already finished.
    setViewed((current) => (current?.id === run.id ? run : current))
    if (runIdRef.current && run.id !== runIdRef.current) return
    updateRun(run)
    if (!followRef.current) return
    runIdRef.current = run.id
    setLiveRun(run)
    sync(selected, dirtyRef.current)
  }, [store.workflowRun])

  useEffect(() => {
    const step = store.workflowSoloStep
    if (step) setSolo((current) => current.map((item) => (item.id === step.id ? step : item)))
  }, [store.workflowSoloStep])

  useEffect(() => () => store.setWorkflowSession(null), [store])

  const applyFlush = (result: FlushResult): 'ok' | 'failed' | 'conflict' => {
    if (result.status === 'conflict') {
      adopt(result.workflow)
      setNotice('This workflow was edited somewhere else')
      return 'conflict'
    }
    if (result.status === 'failed') {
      setNotice(result.error instanceof Error ? result.error.message : String(result.error))
      return 'failed'
    }
    if (result.status === 'saved') {
      dirtyRef.current = false
      sync(selected, false)
      if (result.workflow) {
        store.upsertWorkflow(result.workflow)
        if (!scriptDirty.current) setScriptText(result.workflow.script ?? '')
      }
    }
    return 'ok'
  }

  const settle = async (): Promise<'ok' | 'failed' | 'conflict'> => {
    const current = saver.current
    if (!current) return 'ok'
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    if (inflight.current) return applyFlush(await inflight.current)
    const pending = current.flush(graphRef.current)
    inflight.current = pending
    const result = await pending.finally(() => { if (inflight.current === pending) inflight.current = null })
    return applyFlush(result)
  }

  const schedule = () => {
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => void settle(), 400)
  }

  const edit = (next: Graph, phase: Phase) => {
    if (versionGraph || viewed) return
    if (phase === 'begin' || (phase === 'text' && !textOpen.current)) {
      history.current.push(structuredClone(graphRef.current))
      noteHistory()
    }
    if (phase === 'text') {
      textOpen.current = true
      if (textTimer.current) window.clearTimeout(textTimer.current)
      textTimer.current = window.setTimeout(() => { textOpen.current = false }, 400)
    }
    graphRef.current = next
    setGraph(next)
    dirtyRef.current = true
    saver.current?.mark(next)
    sync(selected, true)
    if (phase === 'end' || phase === 'text') schedule()
  }

  const restoreGraph = (next: Graph) => {
    graphRef.current = next
    setGraph(next)
    dirtyRef.current = true
    saver.current?.mark(next)
    sync(selected, true)
    schedule()
  }

  const undo = () => {
    if (versionGraph || viewed) return
    const previous = history.current.undo(structuredClone(graphRef.current))
    if (previous) restoreGraph(previous)
    noteHistory()
  }
  const redo = () => {
    if (versionGraph || viewed) return
    const next = history.current.redo(structuredClone(graphRef.current))
    if (next) restoreGraph(next)
    noteHistory()
  }

  const create = async () => {
    try {
      const { workflow } = await createWorkflow(await store.ready(), 'Workflow', emptyGraph())
      hold.current = false
      store.upsertWorkflow(workflow)
      setNotice(null)
      setSelected(workflow.id)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  const run = async (fromNodeId?: string, submitResearch = false) => {
    if (!selected || !ready || versionGraph || launching.current === selected) return
    if (summary && !summary.enabled) {
      setNotice('请先启用工作流')
      return
    }
    if (summary?.researchOwner && !submitResearch) {
      setResearchOpen(true)
      return
    }
    launching.current = selected
    setStarting(true)
    try {
      if (await settle() !== 'ok' || selection.current !== selected || !saver.current) return
      const revision = saver.current.revision
      const client = await store.ready()
      if (selection.current !== selected) return
      const key = JSON.stringify([selected, revision, fromNodeId, summary?.researchOwner, summary?.title])
      if (pendingStart.current?.key !== key) pendingStart.current = { key, requestId: crypto.randomUUID() }
      const { requestId } = pendingStart.current
      const { run: started } = summary?.researchOwner
        ? await client.call<{ run: RunDetail }>('startResearchRun', {
            id: selected, owner: summary.researchOwner, revision,
            title: summary.title, input: material.trim(), acceptance: acceptance.trim(),
            requestId,
          })
        : await startWorkflowRun(client, selected, requestId, revision, fromNodeId)
      if (selection.current !== selected || pendingStart.current?.requestId !== requestId) return
      if (!started?.id || !matchesCanvas(started, selected, revision)) throw new Error('没有收到所选版本的运行记录')
      pendingStart.current = null
      setNotice(null)
      runIdRef.current = started.id
      followRef.current = true
      setViewed(null)
      setLiveRun(started)
      updateRun(started)
      sync(selected, dirtyRef.current)
    } catch (error) {
      if (selection.current === selected && !store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      if (launching.current === selected) {
        launching.current = null
        setStarting(false)
      }
    }
  }

  const open = (id: string) => {
    const previous = selected
    void (async () => {
      if (previous && previous !== id && (await settle()) === 'failed') return
      hold.current = false
      setNotice(null)
      setSelected(id)
    })()
  }
  const pinned = selected ? isWorkflowPinned(store.computer.id, selected) : false
  const stepMap = latestStepByNode(steps)
  const calls = steps.filter((step) => step.nodeId.startsWith('call-') && !shown.nodes.some((node) => node.id === step.nodeId))

  return (
    <div className="workflows-page" ref={page}>
    <div className="workflows">
      {bar.end && selected && store.buildsWorkflowsInThreads ? createPortal(<IconButton title={chatting ? 'Hide chat' : 'Show chat'} icon="sidebar.right" size={28} onClick={() => setChatOpen(!chatOpen)} />, bar.end) : null}
      {chrome || !selected ? (
      <WorkflowHud
        title={summary?.title ?? ''}
        researchRunId={ready && !previewId && researchRun?.source === 'research' ? researchRun.id : undefined}
        researchState={ready && !previewId && !historical && (!live || reviewing) ? researchLabel(summary, graph) : undefined}
        enabled={summary?.enabled ?? true}
        graph={ready ? shown : null}
        steps={[...stepMap.values()]}
        live={live}
        starting={starting}
        runs={runs}
        hasMore={hasMore}
        followLive={viewed === null}
        viewing={viewed}
        versions={versions}
        previewId={previewId}
        previewLabel={versionLabelText}
        pinned={pinned}
        notice={notice}
        scripted={source === 'script'}
        canUndo={!versionGraph && !historical && undoable.undo}
        canRedo={!versionGraph && !historical && undoable.redo}
        onUndo={undo}
        onRedo={redo}
        onRename={() => { setName(summary?.title ?? ''); setRenaming(true) }}
        onDuplicate={() => void duplicate()}
        onDelete={() => setConfirmDelete(true)}
        onPin={() => selected && pinWorkflow(store.computer.id, selected, !pinned)}
        onEnabled={(enabled) => void toggle(enabled)}
        onRun={() => void run()}
        onStop={() => void stop()}
        onLatest={() => { showCurrent(); followRef.current = true; runIdRef.current = null; setViewed(null); sync(selected, dirtyRef.current) }}
        onRunOpen={(id) => void showRun(id)}
        onOlder={() => void older()}
        onLoadVersions={() => void loadVersions()}
        onPreview={(version) => void preview(version)}
        onShowCurrent={showCurrent}
        onRestore={() => void restore()}
        onScript={options.script ? () => void openScript() : undefined}
        onShowHistory={() => void refreshRuns()}
      />
      ) : null}
      {selected && ready ? (
        <WorkflowCanvas
          workflowId={selected}
          graph={shown}
          readOnly={versionGraph !== null || historical}
          scripted={source === 'script'}
          ready={ready}
          steps={stepMap}
          now={now}
          onEdit={edit}
          onUndo={undo}
          onRedo={redo}
          onRun={() => void run()}
          onRunFrom={(nodeId) => void run(nodeId)}
          onRunStep={options.singleStep ? (nodeId) => void step(nodeId) : undefined}
          onRetry={(stepId) => void retry(stepId)}
          onDecide={(stepId, approved) => void decide(stepId, approved)}
          onStopStep={(stepId) => void haltStep(stepId)}
          onChrome={setChrome}
        />
      ) : selected ? <div className="workflow-viewport" /> : (
        <div className="workflow-empty">
          <VStack gap={8} align="center">
            {notice ? <Text tone="secondary">{notice}</Text> : null}
            {store.workflows.length === 0 ? <Text weight="semibold">{tr('No workflows yet')}</Text> : null}
            {store.workflows.length === 0 ? <Button onClick={() => void create()}>New workflow</Button> : null}
          </VStack>
        </div>
      )}
      {calls.length > 0 ? (
        <div className="workflow-calls">
          {calls.map((step) => (
            <VStack key={step.id} gap={4}>
              <Text weight="semibold">{step.title || step.kind}</Text>
              {step.status === 'approval' && step.sandboxRequest ? (
                <SandboxReview id={step.sandboxRequest} />
              ) : step.status === 'approval' ? (
                <HStack gap={8}>
                  <Button onClick={() => void decide(step.id, true)}>Approve</Button>
                  <Button onClick={() => void decide(step.id, false)}>Reject</Button>
                </HStack>
              ) : (
                <Text tone={runTone(step.status)}>{step.status}</Text>
              )}
            </VStack>
          ))}
        </div>
      ) : null}
      <Dialog open={researchOpen} title="运行研究路径" message={summary?.title}
        actions={[{ title: '开始研究', disabled: !material.trim() || !acceptance.trim(), action: () => void run(undefined, true) }]}
        onClose={() => setResearchOpen(false)}>
        <VStack gap={8}>
          <textarea data-autofocus className="workflow-input" rows={5} value={material} aria-label="本轮材料"
            placeholder="本轮要研究的内容和原始材料" onChange={(e) => { setMaterial(e.target.value); pendingStart.current = null }} />
          <input className="workflow-input" value={acceptance} aria-label="验收标准" placeholder="需要核对哪些事实？"
            onChange={(e) => { setAcceptance(e.target.value); pendingStart.current = null }} />
        </VStack>
      </Dialog>
      <Dialog open={renaming} title="Rename" actions={[{ title: 'Rename', action: () => void rename() }]} onClose={() => setRenaming(false)}>
        <input className="workflow-input" data-autofocus aria-label={tr('Name')} value={name} onChange={(event) => setName(event.target.value)} />
      </Dialog>
      <Dialog open={confirmDelete} title="Delete workflow" actions={[{ title: 'Delete workflow', destructive: true, action: () => void remove() }]} onClose={() => setConfirmDelete(false)} />
      <Dialog open={scriptOpen} cardClassName="workflow-script-dialog" title={tr('Script')} actions={[{ title: 'Save', action: () => void saveScript() }]} onClose={() => setScriptOpen(false)}>
        <textarea className="workflow-input workflow-script" aria-label={tr('Script')} value={scriptText} onChange={(event) => { scriptDirty.current = true; setScriptText(event.target.value) }} />
      </Dialog>
    </div>
      <ChatSidePanel open={chatting} filled={!chatPanel.beside} width={chatPanel.width} max={chatPanel.max} onResize={(w) => setChatWidth(chatPanel.fit(w))}>
        {selected ? <WorkflowChat key={selected} workflowId={selected} roster={roster} openChat={openChat} /> : null}
      </ChatSidePanel>
    </div>
  )

  async function openScript() {
    if (!selected) return
    if ((await settle()) !== 'ok' || !selected) return
    const id = selected
    try {
      const { workflow } = await fetchWorkflow(await store.ready(), id, false)
      if (selected !== id) return
      adopt(workflow)
      setScriptText(workflow.script ?? '')
      scriptDirty.current = false
      setScriptOpen(true)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function saveScript() {
    if (!selected || !saver.current) return
    const id = selected
    const text = scriptText
    if ((await settle()) !== 'ok' || !saver.current || selected !== id) return
    try {
      const result = await saveWorkflowScript(await store.ready(), id, saver.current.revision, text)
      if (selected !== id) return
      if (!result.ok) {
        adopt(result.workflow)
        setNotice('This workflow was edited somewhere else')
      } else {
        adopt(result.workflow)
      }
      setScriptOpen(false)
      scriptDirty.current = false
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function toggle(enabled: boolean) {
    if (!selected) return
    try {
      const { workflow } = await setWorkflowEnabled(await store.ready(), selected, enabled)
      store.upsertWorkflow(workflow)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function rename() {
    if (!selected) return
    setRenaming(false)
    const title = name.trim() || 'Workflow'
    try {
      const { workflow } = await renameWorkflow(await store.ready(), selected, title)
      store.upsertWorkflow(workflow)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function duplicate() {
    if (!selected || !summary) return
    try {
      const script = source === 'script' ? scriptText : undefined
      const { workflow } = await createWorkflow(await store.ready(), copyTitle(summary.title), cloneGraphNewIds(graphRef.current), script)
      store.upsertWorkflow(workflow)
      open(workflow.id)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function remove() {
    if (!selected) return
    setConfirmDelete(false)
    const id = selected
    try {
      await deleteWorkflow(await store.ready(), id)
      store.removeWorkflow(id)
      hold.current = true
      setSelected(null)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function showRun(id: string) {
    const request = ++viewRequest.current
    try {
      const { run: detail } = await fetchWorkflowRun(await store.ready(), id)
      if (selection.current !== selected || request !== viewRequest.current) return
      showCurrent()
      const open = detail.status === 'running' || detail.status === 'approval' || detail.status === 'stopping'
      if (open && matchesCanvas(detail, selected, saver.current?.revision)) {
        followRef.current = true
        runIdRef.current = detail.id
        setViewed(null)
        setLiveRun(detail)
        updateRun(detail)
      } else {
        followRef.current = false
        runIdRef.current = detail.id
        setViewed(detail)
      }
      sync(selected, dirtyRef.current)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function older() {
    const last = runs.at(-1)
    if (!selected || !last || !hasMore || loadingOlder.current) return
    loadingOlder.current = true
    try {
      const page = await workflowRuns(await store.ready(), selected, 20, { startedAt: last.startedAt, id: last.id })
      if (selection.current === selected) setRunPage((current) => mergeRunPage(current, page, true))
    } catch (error) {
      if (selection.current === selected && !store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      loadingOlder.current = false
    }
  }

  async function loadVersions() {
    if (!selected || await settle() !== 'ok' || selection.current !== selected) return
    try {
      const { versions: next } = await workflowVersions(await store.ready(), selected)
      if (selection.current === selected) setVersions(next)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function preview(version: WorkflowVersion) {
    if (!selected || restoring.current) return
    const request = ++viewRequest.current
    if (await settle() !== 'ok' || selection.current !== selected) return
    let snapshot
    try {
      ;({ graph: snapshot } = await workflowVersion(await store.ready(), selected, version.id))
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
      return
    }
    if (selection.current !== selected || request !== viewRequest.current || dirtyRef.current) return
    previewRef.current = version
    setPreviewId(version.id)
    followRef.current = true
    runIdRef.current = active?.id ?? null
    setViewed(null)
    sync(selected, false)
    setVersionGraph(snapshot)
    setVersionLabelText(tr('Version {revision} · Saved {time}').replaceAll('{revision}', String(version.revision)).replaceAll('{time}', new Date(version.createdAt).toLocaleString()))
  }

  function showCurrent() {
    viewRequest.current++
    previewRef.current = null
    setPreviewId(null)
    setVersionGraph(null)
    setVersionLabelText(null)
  }

  async function restore() {
    const version = previewRef.current
    const current = saver.current
    if (!selected || !version || !current || restoring.current || dirtyRef.current) return
    restoring.current = true
    try {
      const result = await restoreWorkflowVersion(await store.ready(), selected, version.id, current.revision)
      if (selection.current !== selected || dirtyRef.current) return
      adopt(result.workflow)
      setVersions([])
      setSolo([])
      setNotice(result.ok ? null : 'This workflow was edited somewhere else')
    } catch (error) {
      if (selection.current === selected && !store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      restoring.current = false
    }
  }

  async function step(nodeId: string) {
    if (!selected || await settle() !== 'ok') return
    const { step: result } = await runWorkflowStep(await store.ready(), selected, nodeId, crypto.randomUUID())
    setSolo((current) => [...current, result])
  }

  async function retry(stepId: string) {
    const run = viewed ?? liveRun
    try {
      const { step: result } = await retryWorkflowStep(await store.ready(), stepId)
      if (run?.steps.some((item) => item.id === stepId)) await adoptRun(run.id)
      else setSolo((current) => [...current, result])
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function decide(stepId: string, approved: boolean) {
    const run = viewed ?? liveRun
    try {
      await decideWorkflowStep(await store.ready(), stepId, approved)
      if (run) await adoptRun(run.id)
    } catch (error) {
      if (!store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function haltStep(stepId: string) {
    await stopWorkflowStep(await store.ready(), stepId)
    const id = viewed?.id ?? liveRun?.id
    if (id) await adoptRun(id)
  }

  async function stop() {
    const id = displayedRun?.id
    if (!id) return
    await stopWorkflowRun(await store.ready(), id)
    await adoptRun(id)
  }

  async function adoptRun(id: string) {
    const { run } = await fetchWorkflowRun(await store.ready(), id)
    setLiveRun((current) => (current?.id === id ? run : current))
    setViewed((current) => (current?.id === id ? run : current))
    updateRun(run)
    const open = run.status === 'running' || run.status === 'approval' || run.status === 'stopping'
    if (!open) setSolo((current) => current.filter((step) => !run.steps.some((item) => item.nodeId === step.nodeId)))
  }

  async function refreshRuns() {
    if (!selected) return
    try {
      const page = await workflowRuns(await store.ready(), selected, 20)
      if (selection.current === selected) setRunPage((current) => mergeRunPage(current, page))
    } catch (error) {
      if (selection.current === selected && !store.reportWorkflowFailure(error)) setNotice(error instanceof Error ? error.message : String(error))
    }
  }
}

function runTone(status: string): 'text' | 'added' | 'danger' | 'attention' | 'secondary' {
  if (status === 'done') return 'added'
  if (status === 'failed') return 'danger'
  if (status === 'approval') return 'attention'
  if (status === 'running' || status === 'stopping') return 'text'
  return 'secondary'
}

function upsertRun(current: RunSummary[], run: RunSummary): RunSummary[] {
  const next = current.filter((item) => item.id !== run.id)
  next.push({ id: run.id, workflowId: run.workflowId, revision: run.revision, number: run.number, source: run.source,
    status: run.status, startedAt: run.startedAt, endedAt: run.endedAt, error: run.error })
  return next.sort((a, b) => b.startedAt - a.startedAt || b.number - a.number)
}
