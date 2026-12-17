import { useEffect, useState } from 'react'
import { Icon } from '../../components/Icon'
import type { BotRef } from '../../lib/bot-ref'
import type { RosterItem } from '../../store/app-model'
import { WorkflowsView, type WorkflowFocus } from './WorkflowsView'
import { PathStudioView } from './PathStudioView'
import { PluginCenterView } from './PluginCenterView'
import './workflow-extensions.css'

type WorkflowMode = 'canvas' | 'paths' | 'plugins'

const MODES: { id: WorkflowMode; title: string; icon: string }[] = [
  { id: 'canvas', title: '画布', icon: 'flowchart' },
  { id: 'paths', title: '路径与运行', icon: 'list.bullet.rectangle' },
  { id: 'plugins', title: '插件', icon: 'shippingbox' },
]

/** One Workflows entry: the original canvas and research flow stay intact beside versioned paths and plugins. */
export function WorkflowHubView({ focus, onFocused, shown, onShown, roster, openChat }: {
  focus: WorkflowFocus | null
  onFocused: () => void
  shown: string | null
  onShown: (id: string | null) => void
  roster: RosterItem[]
  openChat: (ref: BotRef) => void
}) {
  const [mode, setMode] = useState<WorkflowMode>('canvas')
  useEffect(() => {
    if (focus) setMode('canvas')
  }, [focus])

  return (
    <div className="workflow-hub">
      <header className="workflow-hub-bar drag">
        <div className="workflow-hub-tabs no-drag" role="tablist" aria-label="工作流功能">
          {MODES.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={mode === item.id}
              className={mode === item.id ? 'selected' : ''} onClick={() => setMode(item.id)}>
              <Icon name={item.icon} size={14} weight="medium" />
              <span>{item.title}</span>
            </button>
          ))}
        </div>
      </header>
      <div className="workflow-hub-body">
        {mode === 'canvas' ? (
          <WorkflowsView focus={focus} onFocused={onFocused} shown={shown} onShown={onShown} roster={roster} openChat={openChat} />
        ) : mode === 'paths' ? <PathStudioView /> : <PluginCenterView />}
      </div>
    </div>
  )
}
