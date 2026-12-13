import { voteEnded, type VotingSession } from '../../shared/voting.ts'

export type VoteSnapshot = { id: string; session?: VotingSession; error?: string }
type Listener = (snapshot: VoteSnapshot) => void
type Watch = {
  snapshot: VoteSnapshot
  listeners: Set<Listener>
  retry?: ReturnType<typeof setTimeout>
}

/** One outstanding read per visible vote, shared between its chat card and its sheet. */
export class VotingFeed {
  private watches = new Map<string, Watch>()
  private read: (id: string, after?: number) => Promise<VotingSession | null>

  constructor(read: (id: string, after?: number) => Promise<VotingSession | null>) {
    this.read = read
  }

  subscribe(id: string, receive: Listener) {
    const current = this.watches.get(id)
    const watch: Watch = current ?? { snapshot: { id }, listeners: new Set() }
    this.watches.set(id, watch)
    watch.listeners.add(receive)
    receive(watch.snapshot)
    if (!current) void this.follow(watch)
    return () => {
      watch.listeners.delete(receive)
      if (watch.listeners.size || this.watches.get(id) !== watch) return
      clearTimeout(watch.retry)
      this.watches.delete(id)
    }
  }

  publish(session: VotingSession) {
    const watch = this.watches.get(session.id)
    const before = watch?.snapshot.session
    if (!watch || (before && (voteEnded(before.status) || before.revision > session.revision))) return
    if (voteEnded(session.status)) clearTimeout(watch.retry)
    watch.snapshot = { id: session.id, session }
    for (const fn of watch.listeners) fn(watch.snapshot)
  }

  private active(watch: Watch) {
    return this.watches.get(watch.snapshot.id) === watch && (!watch.snapshot.session || !voteEnded(watch.snapshot.session.status))
  }

  private async follow(watch: Watch) {
    const { id } = watch.snapshot
    while (this.active(watch)) {
      try {
        const after = watch.snapshot.error ? undefined : watch.snapshot.session?.revision
        const next = await this.read(id, after)
        if (this.watches.get(id) !== watch) return
        if (!next && after !== undefined) continue // Unchanged after a bounded server wait.
        if (!next || next.id !== id || (after !== undefined && next.revision === after)) {
          throw new Error('无效的投票进度版本')
        }
        this.publish(next)
      } catch {
        if (!this.active(watch)) return
        watch.snapshot = { ...watch.snapshot, error: '投票进度同步中断，正在重新连接' }
        for (const fn of watch.listeners) fn(watch.snapshot)
        watch.retry = setTimeout(() => void this.follow(watch), 2000)
        return
      }
    }
  }
}

// A small invalidation stamp rides on the existing workspace sync. It carries no ballot data.
let index = ''
const listeners = new Set<() => void>()
export const votingIndex = () => index
export function subscribeVotingIndex(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export function publishVotingIndex(revision: string) {
  if (revision === index) return
  index = revision
  for (const fn of listeners) fn()
}
