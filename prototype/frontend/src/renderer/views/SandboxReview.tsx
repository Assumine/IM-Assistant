import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button, CardForm, CardSection, Spinner } from '../components/Controls'
import { ModalHeader, Sheet, SheetPage } from '../components/Overlay'
import { HStack, VStack } from '../components/Stack'
import { Text } from '../components/Text'
import { sandboxRequests, subscribeSandboxRequests, type SandboxAction } from '../lib/sandbox'
import { useApp } from '../store/context'
import { Field } from './bots/parts'

export type Vote = {
  modelId: string; name?: string; verdict: 'allow' | 'review' | 'deny' | 'unavailable'
  reason: 'routine' | 'impact' | 'scope' | 'uncertain'
}
export type Preview = {
  id: string; botId: string; path: string; action: SandboxAction; digest: string
  reviews: Vote[]
  before: string | null; after: string | null; botName: string; modelName: string | null
  source: { kind: 'chat' | 'thread' | 'workflow'; title: string } | null
}

export const ACTION = { create: '新建', edit: '修改', overwrite: '覆盖', delete: '删除' }
const ORIGIN = { chat: '会话', thread: '任务', workflow: '工作流' }
const VERDICT = { allow: '通过', review: '转人工', deny: '拒绝', unavailable: '未获得有效意见' }
const REASON = { routine: '常规操作', impact: '影响较大', scope: '权限范围', uncertain: '需要核实' }
const describe = (error: unknown) => error instanceof Error ? error.message : String(error)

export function VoteRow({ vote }: { vote: Vote }) {
  return <HStack gap={10}>
    <Text size="caption" grow truncate title={vote.name}>{vote.name ?? vote.modelId}</Text>
    <Text size="caption" tone={vote.verdict === 'deny' ? 'danger' : vote.verdict === 'allow' ? 'added' : 'attention'}>
      {VERDICT[vote.verdict]}{vote.verdict !== 'unavailable' && ' · ' + REASON[vote.reason]}
    </Text>
  </HStack>
}

/** Settings and the originating turn use the same review surface and the same signed-off content. */
export function ReviewFields({ preview, busy, decide }: {
  preview: Preview; busy: boolean; decide: (change: Preview, approved: boolean) => void
}) {
  const { source } = preview
  return <VStack gap={10} grow shrink>
    <Text size="caption" tone="secondary" lines={2}>
      {[preview.modelName, source && ORIGIN[source.kind], source?.title].filter(Boolean).join(' · ')}
    </Text>
    <Text className="selectable" mono style={{ overflowWrap: 'anywhere' }}>{preview.path}</Text>
    {preview.reviews.map((vote) => <VoteRow key={vote.modelId} vote={vote} />)}
    {preview.before !== null && <Field label="当前内容">
      <textarea className="field-box" readOnly rows={5} aria-label="当前内容" value={preview.before} />
    </Field>}
    {preview.after !== null ? <Field label="变更后">
      <textarea className="field-box" readOnly rows={5} aria-label="变更后" value={preview.after} />
    </Field> : <Text tone="danger">批准后将删除这个文件。</Text>}
    <HStack gap={8} justify="flex-end" wrap>
      <Button kind="secondary" disabled={busy} onClick={() => decide(preview, false)}>拒绝</Button>
      <Button kind={preview.action === 'delete' ? 'destructive' : 'primary'} disabled={busy}
        onClick={() => decide(preview, true)}>批准{ACTION[preview.action]}</Button>
    </HStack>
  </VStack>
}

export function SandboxReview({ id, notice }: { id: string; notice?: string }) {
  const local = useApp().local
  const pending = useSyncExternalStore(subscribeSandboxRequests, sandboxRequests)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<Preview>()
  const [error, setError] = useState('')
  const active = pending.includes(id)
  useEffect(() => {
    if (!open || !local || !active) return
    let live = true
    void local.ready().then((client) => client.call<Preview>('sandboxPreview', { id })).then((item) => {
      if (item.id !== id) throw new Error('申请已变化，请重新查看')
      if (live) setPreview(item)
    }).catch((e) => { if (live) setError(describe(e)) })
    return () => { live = false }
  }, [id, local, open, active])

  async function decide(change: Preview, approved: boolean) {
    if (!local || busy || change.id !== id) return
    setError('')
    setBusy(true)
    try {
      const client = await local.ready()
      await client.call('sandboxDecide', { id, digest: change.digest, approved })
      setOpen(false)
    } catch (e) {
      setError(describe(e))
      setPreview(undefined)
    } finally {
      setBusy(false)
    }
  }

  if (!local || !active) return notice ? <Text size="footnote" tone="secondary">文件申请已结束</Text> : null
  return <>
    {notice && <Text size="footnote" tone="attention">{notice}</Text>}
    <Button kind="secondary" disabled={busy} onClick={() => { setError(''); setPreview(undefined); setOpen(true) }}>查看申请</Button>
    <Sheet open={open} width={520} maxHeight="90%" onClose={() => setOpen(false)}>
      <SheetPage>
        <ModalHeader icon="lock.shield" title="文件审批" subtitle={preview?.botName} closeTitle="关闭" />
        <CardForm>
          <CardSection title={preview ? ACTION[preview.action] + '文件' : '申请详情'}>
            {error ? <Text role="alert" tone="danger">{error}</Text> : preview?.id === id
              ? <ReviewFields preview={preview} busy={busy} decide={decide} /> : <Spinner />}
          </CardSection>
        </CardForm>
      </SheetPage>
    </Sheet>
  </>
}
