import { IconButton, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useTr } from '../../lib/use-language'
import { runClock, runWhen, type RunSummary } from './workflow'

export function WorkflowHistoryPanel({ open, title, runs, loading, followLive, viewingId, hasMore, onSelect, onLatest, onLoadMore, onClose }: {
  open: boolean
  title: string
  runs: RunSummary[]
  loading: boolean
  followLive: boolean
  viewingId: string | null
  hasMore?: boolean
  onSelect: (run: RunSummary) => void
  onLatest: () => void
  onLoadMore?: () => void
  onClose: () => void
}) {
  const tr = useTr()
  if (!open) return null
  return (
    <aside className="workflow-history-panel" aria-label="执行历史">
      <header className="workflow-history-head">
        <HStack gap={8} grow>
          <Icon name="clock" size={14} />
          <VStack gap={0} grow>
            <Text size="callout" weight="semibold" truncate>执行历史</Text>
            <Text size="caption" tone="secondary" truncate>{title} · {runs.length} 条</Text>
          </VStack>
        </HStack>
        <IconButton title={tr('Close')} icon="xmark" size={26} onClick={onClose} />
      </header>
      <div className="workflow-history-list">
        <button type="button" className={`workflow-history-row latest${followLive ? ' selected' : ''}`} onClick={onLatest}>
          <span className="workflow-history-dot running"><Icon name="play.fill" size={9} /></span>
          <span className="workflow-history-main">
            <Text size="caption" weight="medium">最新结果</Text>
            <Text size="caption" tone="secondary">回到当前画布与最新运行状态</Text>
          </span>
          {followLive ? <Icon name="checkmark" size={12} /> : null}
        </button>
        {loading ? (
          <div className="workflow-history-empty"><Spinner /><Text size="caption" tone="secondary">正在读取全部执行历史…</Text></div>
        ) : runs.length === 0 ? (
          <div className="workflow-history-empty"><Text size="caption" tone="secondary">暂无执行历史</Text></div>
        ) : runs.map((run) => (
          <button key={run.id} type="button" className={`workflow-history-row${viewingId === run.id ? ' selected' : ''}`} onClick={() => onSelect(run)}>
            <span className={`workflow-history-dot ${statusTone(run.status)}`}>
              <Icon name={statusIcon(run.status)} size={9} />
            </span>
            <span className="workflow-history-main">
              <span className="workflow-history-title">
                <Text size="caption" weight="medium">{run.kind === 'path' ? `运行 ${run.id.slice(0, 8)}` : tr('Run {number}').replaceAll('{number}', String(run.number))}</Text>
                <span className={`workflow-history-status tone-${statusTone(run.status)}`}>{statusLabel(run.status)}</span>
              </span>
              <Text size="caption" tone="secondary">
                {run.kind === 'path' ? '路径' : `v${run.revision}`} · {runWhen(run.startedAt)} · {runDuration(run)}
              </Text>
              {run.error ? <Text size="caption" tone="danger" lines={2} truncate>{run.error}</Text> : null}
            </span>
          </button>
        ))}
        {hasMore && onLoadMore ? (
          <button type="button" className="workflow-history-more" onClick={onLoadMore}>加载更早的运行</button>
        ) : null}
      </div>
    </aside>
  )
}

function runDuration(run: RunSummary) {
  return runClock(run.startedAt, run.endedAt)
}

function statusTone(status: string): 'text' | 'added' | 'danger' | 'attention' | 'secondary' {
  if (status === 'done') return 'added'
  if (status === 'failed') return 'danger'
  if (status === 'approval') return 'attention'
  if (status === 'running' || status === 'stopping') return 'text'
  return 'secondary'
}

function statusLabel(status: string) {
  if (status === 'running') return '运行中'
  if (status === 'approval') return '待审批'
  if (status === 'stopping') return '停止中'
  if (status === 'done') return '完成'
  if (status === 'failed') return '失败'
  if (status === 'stopped') return '已停止'
  return status
}

function statusIcon(status: string) {
  if (status === 'done') return 'checkmark'
  if (status === 'failed') return 'xmark'
  if (status === 'approval') return 'exclamationmark'
  if (status === 'running' || status === 'stopping') return 'play.fill'
  return 'minus'
}
