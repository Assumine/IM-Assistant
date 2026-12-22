import { useRef, useState } from 'react'
import { Button, IconButton, Switch } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { AnchoredMenu } from '../../components/Overlay'
import { HStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useTr } from '../../lib/use-language'
import { ResearchRunButton } from './ResearchRun'
import { WorkflowTip } from './WorkflowTip'
import { WorkflowTitleMenu } from './WorkflowTitleMenu'
import { progressOf, runWhen, type Graph, type RunSummary, type WorkflowStep, type WorkflowVersion } from './workflow'

export interface WorkflowPathHud {
  bindBot: string
  bots: { id: string; name: string }[]
  dirty: boolean
  saving: boolean
  onBindBot: (id: string) => void
  onSave: () => void
}

export function WorkflowHud({ title, researchRunId, researchState, enabled, graph, steps, live, starting, runs, followLive, viewing, versions, previewId, previewLabel, pinned, notice, scripted, canUndo, canRedo, path, historyOpen, onUndo, onRedo, onRename, onDuplicate, onDelete, onPin, onEnabled, onRun, onStop, onLatest, onLoadVersions, onPreview, onShowCurrent, onRestore, onScript, onToggleHistory }: {
  researchRunId?: string
  researchState?: string
  title: string
  enabled: boolean
  graph: Graph | null
  steps: WorkflowStep[]
  live: boolean
  starting: boolean
  runs: RunSummary[]
  followLive: boolean
  viewing: RunSummary | null
  versions: WorkflowVersion[]
  previewId: string | null
  previewLabel: string | null
  pinned: boolean
  notice: string | null
  scripted: boolean
  canUndo: boolean
  canRedo: boolean
  path?: WorkflowPathHud
  historyOpen?: boolean
  onUndo: () => void
  onRedo: () => void
  onRename: () => void
  onDuplicate: () => void
  onDelete: () => void
  onPin: () => void
  onEnabled: (enabled: boolean) => void
  onRun: () => void
  onStop: () => void
  onLatest: () => void
  onLoadVersions: () => void
  onPreview: (version: WorkflowVersion) => void
  onShowCurrent: () => void
  onRestore: () => void
  onScript?: () => void
  onToggleHistory: () => void
}) {
  const tr = useTr()
  const progress = graph ? progressOf(graph, steps) : null
  const historyCount = runs.length
  return (
    <div className="workflow-hud">
      <HStack gap={8}>
        {title && !path ? <IconButton title="Undo" icon="arrow.uturn.backward" disabled={!canUndo} onClick={onUndo} /> : null}
        {title && !path ? <IconButton title="Redo" icon="arrow.uturn.forward" disabled={!canRedo} onClick={onRedo} /> : null}
        {title ? (
          <span className="workflow-title-wrap">
            {path ? (
              <PathTitleMenu title={title} onRename={onRename} onDelete={onDelete} />
            ) : (
              <WorkflowTitleMenu
                title={title}
                versions={versions}
                previewId={previewId}
                pinned={pinned}
                onRename={onRename}
                onDuplicate={onDuplicate}
                onDelete={onDelete}
                onPin={onPin}
                onLoadVersions={onLoadVersions}
                onPreview={onPreview}
                onShowCurrent={onShowCurrent}
              />
            )}
          </span>
        ) : null}
        {path ? (
          <>
            <label className="workflow-path-bind">
              <Text size="caption" tone="secondary">绑定</Text>
              <select value={path.bindBot} onChange={(event) => path.onBindBot(event.target.value)} aria-label="绑定 Bot">
                {path.bots.length === 0 ? <option value={path.bindBot}>{path.bindBot || '选择 Bot'}</option> : null}
                {path.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </select>
            </label>
            {path.dirty || path.saving ? (
              <Button className="workflow-path-save" disabled={path.saving} onClick={path.onSave}>
                {path.saving ? '保存中…' : '保存路径'}
              </Button>
            ) : null}
          </>
        ) : null}
        {title && !path && !previewLabel ? <Switch className="workflow-enabled" on={enabled} label="Enabled" onChange={onEnabled} /> : null}
        {title && !path && !previewLabel && onScript ? (
          <WorkflowTip label="Script" below>
            <IconButton className="workflow-script-button" title="Script" systemTip={false} icon="chevron.left.forwardslash.chevron.right" size={34} iconSize={22} onClick={onScript} />
          </WorkflowTip>
        ) : null}
        {researchRunId && <ResearchRunButton key={researchRunId} runId={researchRunId} compact />}
        {researchState ? (
          <Text className="workflow-hud-label" size="caption" tone="secondary" tabular truncate title={researchState}>{researchState}</Text>
        ) : progress && progress.total > 0 && !previewLabel && (live || (viewing && !followLive)) ? (
          <Text size="caption" tone="secondary" tabular>{progress.done}/{progress.total}</Text>
        ) : null}
        <HStack grow />
        {viewing && !followLive ? (
          <span className="workflow-viewing">
            <Icon name="clock" size={14} />
            <span>{runLabel(viewing, tr)}</span>
            <span className="workflow-viewing-time">{viewing.kind === 'path' ? runWhenLabel(viewing.startedAt, tr) : `v${viewing.revision} · ${runWhenLabel(viewing.startedAt, tr)}`}</span>
            <WorkflowTip label="Latest results" below>
              <IconButton title="Latest results" systemTip={false} icon="xmark" size={22} onClick={onLatest} />
            </WorkflowTip>
          </span>
        ) : null}
        {title ? (
          <WorkflowTip label="History" below>
            <button type="button" className={`workflow-history${historyOpen ? ' selected' : ''}`} aria-label={tr('History')} aria-expanded={!!historyOpen} onClick={onToggleHistory}>
              <Icon name="clock" size={14} />
              <span className="workflow-hud-label">{tr('History')}</span>
              <span className="workflow-history-count">{historyCount}</span>
            </button>
          </WorkflowTip>
        ) : null}
        {title && !previewLabel && (!viewing || live) ? (
          <WorkflowTip label={live ? 'Stop' : 'Run workflow'} below>
            <Button className="workflow-run-now" label={live ? 'Stop' : 'Run workflow'} onClick={live ? onStop : onRun}
              disabled={starting || (!live && !enabled)}>
              {live ? tr('Stop') : <><Icon name="play.fill" size={12} /><span className="workflow-hud-label">{path ? '运行路径' : tr('Run workflow')}</span></>}
            </Button>
          </WorkflowTip>
        ) : null}
      </HStack>
      {notice ? (
        <HStack gap={8} className="workflow-banner">
          <Text size="caption" tone="secondary">{tr(notice)}</Text>
        </HStack>
      ) : null}
      {scripted && !previewLabel ? (
        <HStack gap={8} className="workflow-banner">
          <Text size="caption" grow>{tr('This workflow decides its steps when it runs.')}</Text>
        </HStack>
      ) : null}
      {previewLabel ? (
        <HStack gap={8} className="workflow-banner">
          <Text size="caption" grow>{previewLabel}</Text>
          <Button kind="secondary" onClick={onShowCurrent}>Current canvas</Button>
          <Button onClick={onRestore}>Make current</Button>
        </HStack>
      ) : null}
    </div>
  )
}

function PathTitleMenu({ title, onRename, onDelete }: { title: string; onRename: () => void; onDelete: () => void }) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button ref={button} type="button" className="workflow-title" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Text weight="medium" truncate>{title}</Text>
        <Icon name="chevron.down" size={11} weight="semibold" color="var(--secondary)" />
      </button>
      <AnchoredMenu open={open} onClose={() => setOpen(false)} anchor={button} items={() => [
        { title: '重命名路径', icon: 'pencil', action: () => { setOpen(false); onRename() } },
        { title: '删除路径', icon: 'trash', destructive: true, action: () => { setOpen(false); onDelete() } },
      ]} />
    </>
  )
}

function runLabel(run: RunSummary, tr: (text: string) => string) {
  if (run.kind === 'path') return `运行 ${run.id.slice(0, 8)}`
  return tr('Run {number}').replaceAll('{number}', String(run.number))
}

function runWhenLabel(startedAt: number, tr: (text: string) => string) {
  const started = new Date(startedAt)
  const time = started.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return started.toDateString() === new Date().toDateString() ? tr('Today {time}').replaceAll('{time}', time) : runWhen(startedAt)
}
