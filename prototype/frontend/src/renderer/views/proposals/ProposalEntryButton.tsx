import { Icon } from '../../components/Icon'

export function ProposalEntryButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`proposal-entry-button${open ? ' on' : ''}`}
      aria-pressed={open}
      aria-label="打开方案协作面板"
      title="方案协作"
      onClick={onClick}
    >
      <Icon name="doc.text" size={14} />
      <span>方案</span>
    </button>
  )
}
