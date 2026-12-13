import { useEffect, useState, useSyncExternalStore } from 'react'
import { researchAction, researchLabels, sameResearchState, type ResearchDetails, type ResearchPhase } from '@shared/research'
import { Button, CardForm, CardSection, Spinner } from '../../components/Controls'
import { Dialog, ModalHeader, Sheet, SheetPage } from '../../components/Overlay'
import { HStack, VStack } from '../../components/Stack'
import { Icon } from '../../components/Icon'
import { Text, type Tone } from '../../components/Text'
import { useStore } from '../../store/context'
import { decideWorkflowStep, fetchWorkflowRun, retryResearchReview, retryWorkflowStep, stopWorkflowRun } from './api'
import type { RunDetail, WorkflowStep } from './workflow'
import './research-run.css'

const describe = (e: unknown) => e instanceof Error ? e.message : String(e)
const phaseTone = (phase: ResearchPhase): Tone =>
  phase === 'completed' ? 'added' : phase === 'failed' ? 'danger'
    : phase === 'approval' || phase === 'review_failed' || phase === 'needs_revision' ? 'attention' : 'secondary'
const stepLabels: Record<string, string> = {
  running: '执行中', done: '完成', approval: '待批准', failed: '失败', stopped: '已停止', skipped: '未走此分支',
}
const kinds: Record<string, string> = {
  trigger: '接收材料', condition: '判断条件', agent: '执行', prompt: '整理输入', output: '输出', approval: '人工审批',
}

function Content({ text }: { text: string }) {
  return <Text as="div" size="callout" className="selectable" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</Text>
}

function Step({ step, run }: { step: WorkflowStep; run: RunDetail }) {
  const fields = run.graph.nodes.find((n) => n.id === step.nodeId)?.fields
  const title = fields?.question || fields?.task || step.title || kinds[step.kind]
  const branch = step.branch === 'yes' ? '条件成立' : step.branch === 'no' ? '条件不成立' : ''
  const label = stepLabels[step.status] ?? step.status
  const tone = step.status === 'done' ? 'added' : step.status === 'failed' ? 'danger' : step.status === 'approval' ? 'attention' : 'secondary'
  const output = step.output && step.output !== step.input ? step.output : ''
  const line = <HStack gap={8} align="center" grow>
    <Text size="callout" truncate grow title={String(title)}>{String(title)}</Text>
    <Text size="caption" tone={tone}>{[branch, step.attempt > 1 && '第 ' + step.attempt + ' 次', label].filter(Boolean).join(' · ')}</Text>
  </HStack>
  if (step.status === 'skipped' || !(step.input || output || step.error)) return line
  return <details className="research-step">
    <summary><Icon name="chevron.right" size={10} color="var(--tertiary)" />{line}</summary>
    <VStack gap={5}>
      {step.input && <><Text size="caption" tone="secondary">输入</Text><Content text={step.input} /></>}
      {output && <><Text size="caption" tone="secondary">输出</Text><Content text={output} /></>}
      {step.error && <Text tone="danger" className="selectable">{step.error}</Text>}
    </VStack>
  </details>
}

function ResearchBody({ run, info, busy, perform }: {
  run: RunDetail; info: ResearchDetails; busy: boolean
  perform: (action: 'approve' | 'deny' | 'retry' | 'review' | 'stop') => void
}) {
  const action = researchAction(run)
  const step = run.steps.at(-1)
  const question = run.graph.nodes.find((n) => n.id === step?.nodeId)?.fields?.question
  const review = info.review
  const [stopping, setStopping] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  return <>
    <CardSection title={<Text className="selectable" style={{ overflowWrap: 'anywhere' }}>{info.goal}</Text>} accessory={<Text size="caption" tone={phaseTone(info.phase)}>{researchLabels[info.phase]}</Text>}>
      <VStack gap={6}>
        <Text size="caption" tone="secondary">验收要求</Text>
        <Content text={info.acceptance} />
      </VStack>
      {action === 'decide' && step && <VStack gap={8}>
        <Text weight="semibold">{typeof question === 'string' && question ? question : '批准继续执行？'}</Text>
        {step.input && <Content text={step.input} />}
        <HStack gap={8} wrap justify="flex-end">
          <Button kind="secondary" disabled={busy} onClick={() => setRejecting(true)}>拒绝</Button>
          <Button disabled={busy} onClick={() => perform('approve')}>批准并继续</Button>
        </HStack>
        <Dialog open={rejecting} title="拒绝本次审批？" message="本轮研究将结束，已执行的步骤保留。"
          actions={[{ title: '确认拒绝', destructive: true, action: () => perform('deny') }]} onClose={() => setRejecting(false)} />
      </VStack>}
      {info.phase === 'failed' && <VStack gap={8}>
        <Text tone="danger" className="selectable">{step?.error || run.error || '执行失败'}</Text>
        {action === 'retry' && <HStack justify="flex-end">
          <Button disabled={busy} onClick={() => perform('retry')}>重试失败步骤</Button>
        </HStack>}
      </VStack>}
      {review && <VStack gap={7}>
        <Text size="caption" tone="secondary">{info.phase === 'review_failed' ? '复核未完成' : '复核意见'}</Text>
        <Content text={review.summary} />
        {review.approved && review.evidence.length > 0 && <>
          <Text size="caption" tone="secondary">原文依据</Text>
          {review.evidence.map((text, i) => <Content key={i} text={text} />)}
        </>}
        {action === 'review' && <HStack gap={8} justify="space-between" wrap>
          <Text size="caption" tone="secondary">复用已保存的执行结果</Text>
          <Button disabled={busy} onClick={() => perform('review')}>仅重试复核</Button>
        </HStack>}
      </VStack>}
      {action === 'stop' && <HStack justify="space-between" gap={8}>
        <Text grow size="caption" tone="secondary" truncate>{info.phase === 'executing' ? step?.title : '执行结果已保存'}</Text>
        <Button kind="secondary" disabled={busy} onClick={() => setStopping(true)}>停止研究</Button>
        <Dialog open={stopping} title="停止本轮研究？" message="保留已有记录，后续结果不再交付。"
          actions={[{ title: '确认停止', destructive: true, action: () => perform('stop') }]} onClose={() => setStopping(false)} />
      </HStack>}
    </CardSection>
    <CardSection title="计划">
      {info.plan.map((text, i) => <Content key={i} text={(i + 1) + '. ' + text} />)}
    </CardSection>
    <CardSection title="执行记录" accessory={<Text size="caption" tone="secondary">{info.trial ? '试跑' : '复用'} · v{info.revision}</Text>}>
      {run.steps.map((step) => <Step key={step.id} step={step} run={run} />)}
    </CardSection>
  </>
}

/** The receipt and the canvas point to the same saved run. Read full details only while the sheet is open. */
export function ResearchRunButton({ runId, compact = false }: { runId: string; compact?: boolean }) {
  const store = useStore()
  const progress = useSyncExternalStore(store.subscribe, () => {
    for (const bot of store.bots.values()) {
      const task = bot.work.find((item) => item.research?.runId === runId)
      if (task) return task.research
    }
  })
  const [open, setOpen] = useState(false)
  const [run, setRun] = useState<RunDetail>()
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ state: ResearchDetails; message: string }>()
  const [readError, setReadError] = useState('')
  const info = run?.id === runId ? run.research : null
  useEffect(() => {
    if (!open) return
    let current = true
    void store.ready().then((client) => fetchWorkflowRun(client, runId)).then(({ run: next }) => {
      if (!current) return
      if (next.id !== runId || next.research?.runId !== runId) throw new Error('找不到这次研究的执行记录')
      setRun(next)
      setReadError('')
    }).catch((e) => { if (current) setReadError(describe(e)) })
    return () => { current = false }
  }, [store, runId, open, refresh, progress?.phase, progress?.stepId, progress?.reviewAttempt])

  async function perform(action: 'approve' | 'deny' | 'retry' | 'review' | 'stop') {
    if (!run || !info || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const client = await store.ready()
      if (action === 'review' && info.reviewAttempt) await retryResearchReview(client, runId, info.reviewAttempt)
      else if (action === 'retry') await retryWorkflowStep(client, info.stepId)
      else if (action === 'stop') await stopWorkflowRun(client, runId)
      else if (action === 'approve' || action === 'deny') await decideWorkflowStep(client, info.stepId, action === 'approve')
    } catch (e) {
      setError({ state: info, message: describe(e) })
    } finally {
      setRun(undefined)
      setRefresh((n) => n + 1)
      setBusy(false)
    }
  }

  const phase = progress?.phase
  const label = phase === 'approval' ? '查看审批' : phase === 'review_failed' ? '复核中断' : phase === 'failed' ? '查看失败步骤' : '研究详情'
  return <>
    <HStack gap={8} align="center" wrap>
      {!compact && phase && phase !== 'review_failed' && phase !== 'failed' &&
        <Text size="caption" tone={phaseTone(phase)}>{researchLabels[phase]}</Text>}
      <Button kind="secondary" label={label} title={label}
        onClick={() => { setError(undefined); setReadError(''); setRun(undefined); setOpen(true) }}>
        <Icon name={phase === 'approval' ? 'hand.raised' : 'list.bullet'} size={13} />
        {compact ? null : label}
      </Button>
    </HStack>
    <Sheet open={open} width={564} maxHeight="90%" onClose={() => setOpen(false)}>
      <SheetPage>
        <ModalHeader icon="list.bullet" title="研究详情" subtitle={run && info ? '第 ' + run.number + ' 次运行' : undefined} closeTitle="关闭" />
        <CardForm>
          {error && info && sameResearchState(error.state, info) && <Text role="alert" tone="danger">{error.message}</Text>}
          {readError ? <VStack gap={10}>
            <Text role="alert" tone="danger">{readError}</Text>
            <Button kind="secondary" onClick={() => { setReadError(''); setRefresh((n) => n + 1) }}>重新读取</Button>
          </VStack> : info && run ? <ResearchBody run={run} info={info} busy={busy} perform={perform} /> : <Spinner />}
        </CardForm>
      </SheetPage>
    </Sheet>
  </>
}
