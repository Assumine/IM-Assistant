import type { BotRef } from '../../lib/bot-ref'
import type { RosterItem } from '../../store/app-model'
import { WorkflowsView, type WorkflowFocus } from './WorkflowsView'
import './workflow-extensions.css'

/** One Workflows entry. Workflows and paths share the same visual canvas. */
export function WorkflowHubView({ focus, onFocused, shown, onShown, roster, openChat }: {
  focus: WorkflowFocus | null
  onFocused: () => void
  shown: string | null
  onShown: (id: string | null) => void
  roster: RosterItem[]
  openChat: (ref: BotRef) => void
}) {
  return (
    <div className="workflow-hub">
      <div className="workflow-hub-body">
        <WorkflowsView focus={focus} onFocused={onFocused} shown={shown} onShown={onShown} roster={roster} openChat={openChat} />
      </div>
    </div>
  )
}
