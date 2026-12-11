import { splitPanel } from './DetailsPanel'
import { IconButton } from '../../components/Controls'
import { analytics } from '../../store/analytics'

/**
 * The window bar's end for a conversation with a panel beside it, a bot's chat and a thread alike: while the panel is
 * open its own buttons (Create template and Split panel for a bot's panel, `share` given; Maximize while it sits beside
 * the conversation, `setFilled` given), then the panel's toggle, which also closes it.
 */
export function PanelBarButtons({ open, filled, setFilled, toggle }: {
  open: boolean
  filled: boolean
  setFilled?: (filled: boolean) => void
  toggle: () => void
}) {
  const maximize = setFilled ? () => {
    analytics.track({ event: 'panel_maximized', on: !filled })
    setFilled(!filled)
  } : undefined
  return (
    <>
      {open && maximize ? <IconButton title="Maximize panel" icon={filled ? 'arrow.down.right.and.arrow.up.left' : 'arrow.up.left.and.arrow.down.right'} size={28} onClick={maximize} /> : null}
      {open ? <IconButton title="Split panel" icon="rectangle.split.1x2" size={28} onClick={splitPanel} /> : null}
      <IconButton title="Conversation details" icon="sidebar.right" size={28} onClick={toggle} />
    </>
  )
}
