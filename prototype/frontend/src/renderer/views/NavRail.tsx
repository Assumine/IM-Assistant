import { createContext, useSyncExternalStore } from 'react'
import { Icon } from '../components/Icon'
import { NotificationDot } from '../components/NotificationDot'
import type { Dot } from '@shared/dot'
import { useTr } from '../lib/use-language'
import { sandboxRequests, subscribeSandboxRequests } from '../lib/sandbox'
import { UpdateBadge } from './UpdateButton'
import type { ExtensionFocus } from './marketplace/market-models'
import './nav-rail.css'

/** What the chat window shows: one entry of the rail each. */
/** Opens Extensions on a computer, from deep in a view (the model panel's add agent, a bot's Add login profile…),
 * optionally on one tab and agent. */
export const OpenExtensions = createContext<((computerId: string, focus?: ExtensionFocus) => void) | null>(null)

export type AppPage = 'bots' | 'threads' | 'workflows' | 'plugins' | 'computers' | 'network' | 'extensions' | 'usage' | 'settings'

const ENTRIES: { id: AppPage; title: string; icon: string }[] = [
  { id: 'bots', title: 'Bots', icon: 'bot' },
  { id: 'threads', title: 'Threads', icon: 'checklist' },
  { id: 'workflows', title: 'Workflows', icon: 'flowchart' },
  { id: 'plugins', title: 'Plugins', icon: 'shippingbox' },
  { id: 'computers', title: 'Computers', icon: 'desktopcomputer' },
  { id: 'network', title: 'Network', icon: 'codync.network' },
  { id: 'extensions', title: 'Extensions', icon: 'square.grid.2x2' },
  { id: 'usage', title: 'Usage', icon: 'gauge.with.dots.needle.33percent' },
]

/** A page's rail icon, also shown beside its list's title. */
export const pageIcon = (page: AppPage) => ENTRIES.find((entry) => entry.id === page)?.icon ?? 'gearshape'

/**
 * The window's pages down its leading edge, icons only: Bots, Threads, Workflows (`workflows`: while a computer
 * offers them), Plugins, Computers, Network, Extensions and Usage,
 * then an available update, the account notice, Settings and the account's avatar, which opens the account's menu. `dots`
 * marks an entry with the highest notification dot of what is in it (Bots, Threads, Extensions), no count;
 * `approvals` counts the devices waiting to be let in (on Computers).
 */
export function NavRail({ page, go, dots, approvals, workflows }: { page: AppPage; go: (page: AppPage) => void; dots: Partial<Record<AppPage, Dot | null>>; approvals: number; workflows: boolean }) {
  const tr = useTr()
  const pending = useSyncExternalStore(subscribeSandboxRequests, sandboxRequests)
  return (
    <nav className="nav-rail drag">
      {ENTRIES.filter((entry) => entry.id !== 'extensions' && entry.id !== 'usage' && (workflows || entry.id !== 'workflows')).map(({ id, title, icon }) => (
        <button key={id} data-page={id} className={`nav-rail-entry no-drag ${id === page ? 'selected' : ''}`} title={tr(title)} aria-label={tr(title)} aria-current={id === page ? 'page' : undefined} onClick={() => go(id)}>
          <Icon name={icon} size={16} weight="medium" />
          {dots[id] ? <span className="nav-rail-dot"><NotificationDot dot={dots[id]} /></span> : null}
          {id === 'computers' && approvals ? <span className="nav-rail-count" aria-hidden>{approvals}</span> : null}
        </button>
      ))}
      <span className="nav-rail-space" />
      <UpdateBadge size={32} />
      <button data-page="settings" className={`nav-rail-entry no-drag ${page === 'settings' ? 'selected' : ''}`} title={tr('Settings')} aria-label={tr('Settings')} aria-current={page === 'settings' ? 'page' : undefined} onClick={() => go('settings')}>
        <Icon name="gearshape" size={16} weight="medium" />
        {pending.length ? <span className="nav-rail-count" title="沙盒待审批">{pending.length}</span> : null}
      </button>
    </nav>
  )
}
