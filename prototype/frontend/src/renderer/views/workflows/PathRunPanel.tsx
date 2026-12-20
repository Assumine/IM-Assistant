import { useEffect, useState } from 'react'
import { Button, IconButton, Spinner } from '../../components/Controls'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import { actOnPathRun, fetchPathRun, type PathRun, type PathRunStatus } from './path-api'

const STATUS_LABEL: Record<PathRunStatus, string> = {
  running: '运行中',
  approval: '等待审批',
  failed: '失败',
  done: '完成',
  stopped: '已停止',
  rejected: '已拒绝',
}

const STATUS_TONE: Record<PathRunStatus, 'text' | 'added' | 'danger' | 'attention' | 'secondary'> = {
  running: 'text',
  approval: 'attention',
  failed: 'danger',
  done: 'added',
  stopped: 'secondary',
  rejected: 'danger',
}

const textOf = (error: unknown) => error instanceof Error ? error.message : String(error)
const json = (value: unknown) => JSON.stringify(value, null, 2)
const when = (stamp: number) => new Date(stamp).toLocaleString()

export function PathRunPanel({ runId, onClose, onChanged }: {
  runId: string
  onClose: () => void
  onChanged: () => void
}) {
  const store = useStore()
  const [run, setRun] = useState<PathRun | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let current = true
    setRun(null)
    setError(null)
    void (async () => {
      try {
        const client = await store.ready()
        const { run: next } = await fetchPathRun(client, runId)
        if (current) setRun(next)
      } catch (reason) {
        if (current) setError(textOf(reason))
      }
    })()
    return () => { current = false }
  }, [runId, store])

  useEffect(() => {
    if (!run || run.status !== 'running') return
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const client = await store.ready()
          const { run: next } = await fetchPathRun(client, run.id)
          setRun(next)
          if (next.status !== 'running') onChanged()
        } catch (reason) {
          setError(textOf(reason))
        }
      })()
    }, 1200)
    return () => window.clearInterval(timer)
  }, [onChanged, run, store])

  async function act(action: 'retry' | 'stop' | 'decision', payload: Record<string, unknown> = {}) {
    if (!run) return
    setBusy(action)
    setError(null)
    try {
      const client = await store.ready()
      const { run: next } = await actOnPathRun(client, run.id, action, payload)
      setRun(next)
      onChanged()
    } catch (reason) {
      setError(textOf(reason))
    } finally {
      setBusy(null)
    }
  }

  if (!run) {
    return (
      <div className="path-run-loading">
        {error ? <Text role="alert" tone="danger">{error}</Text> : <><Spinner /><Text tone="secondary">正在读取运行记录…</Text></>}
        <Button kind="secondary" onClick={onClose}>返回路径</Button>
      </div>
    )
  }

  const approval = run.steps.find((step) => step.status === 'approval') ?? null
  const failed = run.status === 'failed'
  return (
    <VStack className="path-run" gap={12}>
      <HStack gap={8} wrap align="center">
        <IconButton title="返回路径" icon="chevron.left" onClick={onClose} />
        <VStack gap={1} grow>
          <HStack gap={7} wrap>
            <Text size="title3" weight="semibold">{run.title}</Text>
            <span className={`path-status tone-${STATUS_TONE[run.status]}`}>{STATUS_LABEL[run.status]}</span>
            <Text size="caption" tone="secondary">{run.id}</Text>
          </HStack>
          <Text size="caption" tone="secondary">请求 {run.request_id} · 开始 {when(run.started_at)} · 更新 {when(run.updated_at)}</Text>
        </VStack>
        {run.status === 'running' ? <Button kind="secondary" disabled={busy !== null} onClick={() => void act('stop')}>停止</Button> : null}
        {failed ? <Button disabled={busy !== null} onClick={() => void act('retry')}>从失败步骤继续</Button> : null}
      </HStack>

      {error ? <div className="path-alert" role="alert"><Text tone="danger">{error}</Text></div> : null}
      {run.error ? <div className="path-alert" role="alert"><Text tone="danger">{run.error}</Text></div> : null}
      {run.warnings.length ? <div className="path-alert" role="status">{run.warnings.map((warning) => <Text size="caption" key={warning}>{warning}</Text>)}</div> : null}

      {approval ? (
        <section className="path-approval" role="status">
          <VStack gap={3} grow>
            <Text weight="semibold">等待你的决定</Text>
            <Text size="caption" tone="secondary">{approval.message || approval.summary || approval.step_id}</Text>
          </VStack>
          <Button disabled={busy !== null} onClick={() => void act('decision', { step_id: approval.step_id, approved: true })}>批准</Button>
          <Button kind="secondary" disabled={busy !== null} onClick={() => void act('decision', { step_id: approval.step_id, approved: false })}>拒绝</Button>
        </section>
      ) : null}

      <section className="path-run-section">
        <Text weight="semibold">步骤</Text>
        <div className="path-run-steps">
          {run.steps.map((step, index) => (
            <article className={`path-run-step status-${step.status}`} key={`${step.step_id}:${index}`}>
              <span className="path-step-number">{index + 1}</span>
              <VStack gap={3} grow>
                <HStack gap={8} wrap align="center">
                  <Text weight="semibold">{step.step_id}</Text>
                  <span className="path-step-kind">{step.kind}</span>
                  <span className={`path-status tone-${step.status === 'failed' ? 'danger' : step.status === 'approval' ? 'attention' : step.status === 'done' ? 'added' : 'secondary'}`}>{step.status}</span>
                  {step.tool ? <Text size="caption" tone="secondary">{step.tool}{step.version ? `@${step.version}` : ''}{step.action ? `/${step.action}` : ''}</Text> : null}
                  {step.nondeterministic ? <Text size="caption" tone="attention">非确定性</Text> : null}
                  <Text size="caption" tone="secondary">第 {step.attempt} 次 · {step.elapsed_ms} ms</Text>
                </HStack>
                {step.summary ? <Text size="caption">{step.summary}</Text> : null}
                {step.error ? <Text size="caption" tone="danger" role="alert">{step.error}</Text> : null}
                <details className="path-step-record">
                  <summary>运行记录</summary>
                  <div className="path-step-record-grid">
                    <span>参数摘要</span><code>{step.params_hash ?? '未生成（参数映射失败）'}</code>
                    {step.code_sha256 ? <><span>代码摘要</span><code>{step.code_sha256}</code></> : null}
                    {step.input_sha256 ? <><span>输入摘要</span><code>{step.input_sha256}</code></> : null}
                    <span>输出摘要</span><code>{step.output_sha256 ?? step.output_hash ?? '暂无输出摘要'}</code>
                    {step.failure_class ? <><span>失败分类</span><code>{step.failure_class}</code></> : null}
                  </div>
                  {step.failures?.length ? (
                    <div className="path-step-failures">
                      {step.failures.map((failure) => (
                        <div key={`${step.step_id}:${failure.attempt}`}>
                          <Text size="caption" tone="danger">第 {failure.attempt} 次 · {failure.elapsed_ms} ms</Text>
                          <Text size="caption">{failure.error}</Text>
                        </div>
                      ))}
                    </div>
                  ) : <Text size="caption" tone="secondary">没有更早的失败记录</Text>}
                </details>
                {step.output !== undefined ? <details className="path-json"><summary>查看输出</summary><pre>{json(step.output)}</pre></details> : null}
              </VStack>
            </article>
          ))}
        </div>
      </section>

      <div className="path-run-io">
        <section className="path-run-section"><Text weight="semibold">输入</Text><pre>{run.input === undefined ? '运行结束后显示' : json(run.input)}</pre></section>
        <section className="path-run-section"><Text weight="semibold">结果</Text><pre>{run.result === undefined ? run.status === 'running' ? '运行中，结果完成后返回。' : '尚无结果' : json(run.result)}</pre></section>
      </div>
      {Object.keys(run.versions).length ? (
        <section className="path-run-section">
          <Text weight="semibold">本次插件版本</Text>
          {Object.entries(run.versions).map(([step, version]) => (
            <HStack gap={8} key={step} wrap><Text size="caption">{step}</Text><Text size="caption" tone="secondary">{version.name}@{version.version}{version.action ? `/${version.action}` : ''} · {version.sha256.slice(0, 12)}</Text></HStack>
          ))}
        </section>
      ) : null}
    </VStack>
  )
}

