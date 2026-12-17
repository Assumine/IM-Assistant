import { useState } from 'react'
import type { Bot } from '@shared/models'
import type { PcTaskInfo, WorkTask } from '@shared/work'
import { Button } from '../../components/Controls'
import { Dialog } from '../../components/Overlay'
import { Icon } from '../../components/Icon'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import './pc-task.css'

const ACTION: Record<PcTaskInfo['action'], { label: string; icon: string }> = {
  inspect: { label: '查看文件', icon: 'doc.text.magnifyingglass' },
  summarize: { label: '提取摘要', icon: 'text.append' },
  draft: { label: '新建草稿', icon: 'square.and.pencil' },
  browser_snapshot: { label: '读取网页', icon: 'globe' },
  browser_click: { label: '点击网页控件', icon: 'cursorarrow' },
  browser_fill: { label: '填写网页字段', icon: 'square.and.pencil' },
}

const STATUS: Record<PcTaskInfo['status'], { label: string; detail: string; tone: 'secondary' | 'attention' | 'added' | 'danger' | 'text' }> = {
  pending_approval: { label: '等待审批', detail: '执行前需要你批准', tone: 'attention' },
  waiting_device: { label: '等待设备', detail: '等待指定 PC 领取任务', tone: 'secondary' },
  working: { label: '正在执行', detail: 'PC 已领取，等待执行回执', tone: 'text' },
  completed: { label: '已完成', detail: '执行机已返回结果', tone: 'added' },
  failed: { label: '失败', detail: '执行机未能完成任务', tone: 'danger' },
  stopped: { label: '已停止', detail: '任务不会再继续执行', tone: 'secondary' },
  denied: { label: '已拒绝', detail: '这次操作没有执行', tone: 'danger' },
  verification_required: { label: '需要核验', detail: '执行已开始，结果需要人工确认', tone: 'attention' },
}

const textOf = (error: unknown) => error instanceof Error ? error.message : String(error)

/** The bounded PC task attached to a conversation thread: approval, cancellation, state and an on-demand draft body. */
export function PcTaskCard({ task }: { task: WorkTask }) {
  const store = useStore()
  const pc = task.pc
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmStop, setConfirmStop] = useState(false)
  const [content, setContent] = useState<string | null>(null)
  const [contentOpen, setContentOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!pc) return null
  const action = ACTION[pc.action]
  const status = STATUS[pc.status]
  const browser = pc.action.startsWith('browser_')
  const canApprove = pc.status === 'pending_approval'
  const canStop = pc.status === 'waiting_device' || (pc.status === 'working' && !pc.cancelRequested)
  const canReadContent = (pc.action === 'draft' || pc.action === 'browser_fill') && pc.status !== 'denied' && pc.status !== 'stopped'
  const beforeWrite = pc.status === 'pending_approval' || pc.status === 'waiting_device' || pc.status === 'working' || pc.status === 'verification_required'
  const statusDetail = pc.cancelRequested ? '已请求停止，等待 PC 回传实际执行结果'
    : browser && pc.status === 'pending_approval' ? '网页操控必须经你批准后才能执行' : status.detail
  const contentLabel = pc.action === 'browser_fill' ? '填写内容' : beforeWrite ? '待写入内容' : '草稿内容'
  const contentButton = pc.action === 'browser_fill' ? '查看填写内容' : beforeWrite ? '查看待写入内容' : '查看草稿内容'

  async function decide(approved: boolean) {
    setBusy(approved ? 'approve' : 'reject')
    setError(null)
    try {
      await store.decidePcTask(task.id, approved)
    } catch (reason) {
      setError(textOf(reason))
    } finally {
      setBusy(null)
    }
  }

  async function stop() {
    setConfirmStop(false)
    setBusy('stop')
    setError(null)
    try {
      await store.stopPcTask(task.id)
    } catch (reason) {
      setError(textOf(reason))
    } finally {
      setBusy(null)
    }
  }

  async function revealDraft() {
    setBusy('content')
    setError(null)
    try {
      const next = await store.pcTaskContent(task.id)
      setContent(next)
      setContentOpen(true)
    } catch (reason) {
      setError(textOf(reason))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <section className="pc-task-card" data-pc-task-status={pc.status} aria-label="PC 任务">
        <div className="pc-task-head">
          <span className="pc-task-icon"><Icon name={action.icon} size={16} /></span>
          <VStack gap={2} grow>
            <HStack gap={7} wrap align="center">
              <Text weight="semibold">{action.label}</Text>
              <span className={`pc-task-status tone-${status.tone}`}>{status.label}</span>
            </HStack>
            <Text size="caption" tone="secondary">{statusDetail}</Text>
          </VStack>

        </div>
        <div className="pc-task-meta" data-pc-task-kind={browser ? 'browser' : 'file'}>
          <HStack gap={6} as="span" wrap><Icon name={browser ? 'globe' : 'doc'} size={12} /><Text size="caption" tone="tertiary" className="pc-task-meta-label">{browser ? '授权域名' : '文件'}</Text><Text size="caption" className="selectable pc-task-value">{pc.path}</Text></HStack>
          <HStack gap={6} as="span" wrap><Icon name="desktopcomputer" size={12} /><Text size="caption" tone="tertiary" className="pc-task-meta-label">设备</Text><Text size="caption" className="pc-task-value">{pc.deviceName}</Text></HStack>
          {browser ? <HStack gap={6} as="span" wrap className="pc-task-target"><Icon name="cursorarrow" size={12} /><Text size="caption" tone="tertiary" className="pc-task-meta-label">目标</Text><Text size="caption" className="pc-task-value">{pc.target ?? '当前可见页面'}</Text></HStack> : null}
        </div>
        {task.result ? <Text size="caption" className="pc-task-result selectable">{task.result}</Text> : null}
        {error ? <Text size="caption" role="alert" tone="danger">{error}</Text> : null}
        {contentOpen ? (
          <VStack gap={5} className="pc-task-draft">
            <HStack gap={6}><Text size="caption" weight="semibold">{contentLabel}</Text><Button kind="secondary" onClick={() => setContentOpen(false)}>收起</Button></HStack>
            {content === null ? <Text size="caption" tone="secondary">任务详情没有返回正文。</Text> : <pre className="selectable">{content}</pre>}
          </VStack>
        ) : null}
        <HStack gap={7} wrap justify="flex-end" className="pc-task-actions">
          {canReadContent && !contentOpen ? <Button kind="secondary" disabled={busy !== null || store.isOffline} onClick={() => void revealDraft()}>{busy === 'content' ? '读取中…' : contentButton}</Button> : null}
          {canStop ? <Button kind="secondary" disabled={busy !== null || store.isOffline} onClick={() => setConfirmStop(true)}>{busy === 'stop' ? '停止中…' : '停止任务'}</Button> : null}
          {canApprove ? <Button kind="secondary" disabled={busy !== null || store.isOffline} onClick={() => void decide(false)}>{busy === 'reject' ? '正在拒绝…' : '拒绝'}</Button> : null}
          {canApprove ? <Button disabled={busy !== null || store.isOffline} onClick={() => void decide(true)}>{busy === 'approve' ? '正在批准…' : '批准执行'}</Button> : null}
        </HStack>
      </section>
      <Dialog open={confirmStop} title="停止这个 PC 任务？" message={pc.status === 'working' ? '执行已经开始。停止请求会发给执行机，最终结果以 PC 回执为准。' : '任务尚未开始，停止后不会在 PC 上执行。'}
        cancel="取消" actions={[{ title: '停止任务', destructive: true, action: () => void stop() }]} onClose={() => setConfirmStop(false)} />
    </>
  )
}

/** Current-session PC tasks in a group's Details, so Needs you leads to the inline approval controls. */
export function GroupPcTasks({ group }: { group: Bot }) {
  const tasks = group.work.filter((task) => task.pc).sort((left, right) => {
    const rank = (task: WorkTask) => task.status === 'needsYou' ? 0 : task.status === 'working' ? 1 : task.status === 'waiting' ? 2 : 3
    return rank(left) - rank(right) || right.createdAt - left.createdAt
  })
  if (!tasks.length) return null
  return (
    <section className="group-pc-tasks">
      <HStack gap={6} align="baseline">
        <Text className="details-section-title">PC 任务</Text>
        <Text size="callout" tone="secondary" tabular>{tasks.length}</Text>
      </HStack>
      <VStack gap={0}>
        {tasks.map((task) => <PcTaskCard key={task.id} task={task} />)}
      </VStack>
    </section>
  )
}