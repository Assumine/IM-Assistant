import { useEffect, useState, useSyncExternalStore } from 'react'
import { subscribeVotingIndex, votingIndex, type VoteSnapshot } from '../../lib/voting-feed'
import { useStore } from '../../store/context'

function visibility(fn: () => void) {
  document.addEventListener('visibilitychange', fn)
  return () => document.removeEventListener('visibilitychange', fn)
}
const isVisible = () => !document.hidden

export function useVotingIndex() {
  return useSyncExternalStore(subscribeVotingIndex, votingIndex)
}

export function useVotingSession(id: string | null) {
  const store = useStore()
  const visible = useSyncExternalStore(visibility, isVisible)
  const [state, setState] = useState<VoteSnapshot>()
  useEffect(() => {
    if (!id || !visible) return
    return store.votingFeed.subscribe(id, (next) => setState((previous) => {
      // Keep the last committed view while a hidden tab catches up.
      if (previous?.id === id && previous.session && !next.session) {
        return next.error ? { ...previous, error: next.error } : previous
      }
      return next
    }))
  }, [id, store, visible])
  const current = state?.id === id ? state : null
  return {
    session: current?.session ?? null,
    loading: !!id && !current?.session && !current?.error,
    error: current?.error ?? '',
  }
}
