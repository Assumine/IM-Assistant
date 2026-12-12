import { useRef } from 'react'
import type { Entry } from '@shared/models'
import type { VotingPermissionRequest, VotingSession } from '@shared/voting'
import { groupExchanges, type BotExchange, type ChatSlot } from './bot-exchange.ts'
import { settledAs } from './requests.ts'

export type ChatItem =
  | { id: string; kind: 'separator'; date: number }
  | { id: string; kind: 'entry'; entry: Entry; groupStart: boolean }
  | { id: string; kind: 'exchanges'; entry: Entry; exchanges: BotExchange[] }
  /** Approvals in a row that ended alike, as one line. */
  | { id: string; kind: 'requests'; entry: Entry; entries: Entry[] }
  | { id: string; kind: 'voting'; createdAt: number; session: VotingSession }
  | { id: string; kind: 'votingPermission'; createdAt: number; request: VotingPermissionRequest }

/**
 * Chat-visible entries plus time separators (gaps > 1 h) and author grouping. A bot's messages
 * arrive whole (Grok Bot's `send_message`); what it writes along the way is trace. Runs of bot
 * exchanges with one peer fold into one item, and approvals in a row that ended alike into one.
 */
export function buildChat(entries: Entry[]): ChatItem[] {
  const out: ChatItem[] = []
  let lastDate: number | null = null
  let lastAuthor: string | null = null
  const slots: ChatSlot[] = groupExchanges(entries)
  for (const { entry: e, exchanges } of slots) {
    const id = e.kind === 'user' && e.data.clientNonce ? `user-${e.data.clientNonce}` : e.id
    if (lastDate === null || e.createdAt - lastDate > 3_600_000) {
      out.push({ id: `sep-${id}`, kind: 'separator', date: e.createdAt })
      lastAuthor = null
    }
    if (exchanges) {
      out.push({ id, kind: 'exchanges', entry: e, exchanges })
      lastAuthor = null
      lastDate = e.createdAt
      continue
    }
    const ending = settledAs(e)
    const last = out.at(-1)
    if (ending && last && 'entry' in last && settledAs(last.entry) === ending) {
      out[out.length - 1] = last.kind === 'requests' ? { ...last, entries: [...last.entries, e] } : { id: last.id, kind: 'requests', entry: last.entry, entries: [last.entry, e] }
      lastDate = e.createdAt
      continue
    }
    // In a group each bot is its own author.
    const author = e.kind === 'user' ? 'user' : e.kind === 'agent' ? `agent:${e.data.author ?? ''}` : e.kind
    out.push({ id, kind: 'entry', entry: e, groupStart: author !== lastAuthor })
    lastAuthor = author === 'user' || e.kind === 'agent' ? author : null
    lastDate = e.createdAt
  }
  return out
}

/**
 * Rows that arrived after the list first showed, while it follows the newest: they pop in
 * (`.row-in`, Grok Bot's). Earlier pages and rows that came in while reading history don't.
 */
export function useArrivals(ids: string[], following: boolean): Set<string> {
  const seen = useRef<Set<string> | null>(null)
  const fresh = useRef(new Set<string>())
  if (seen.current === null) seen.current = new Set(ids)
  for (const id of ids) {
    if (seen.current.has(id)) continue
    seen.current.add(id)
    if (following) fresh.current.add(id)
  }
  return fresh.current
}

/** The entry a row represents, when it has one. */
export function entryIdOf(item: ChatItem): string | null {
  return item.kind === 'separator' || item.kind === 'voting' || item.kind === 'votingPermission' ? null : item.entry.id
}

const itemTime = (item: ChatItem) =>
  item.kind === 'separator' ? item.date
    : item.kind === 'voting' || item.kind === 'votingPermission' ? item.createdAt
      : item.entry.createdAt

/**
 * Vote sessions are server records rather than chat entries. Put each one into the same
 * readable timeline at the point it began, so reopening the group never loses a completed vote.
 */
export function mergeVotingItems(items: ChatItem[], sessions: VotingSession[]): ChatItem[] {
  if (!sessions.length) return items
  const votes = sessions.map((session): Extract<ChatItem, { kind: 'voting' }> => {
    const createdAt = session.created_at ? Date.parse(session.created_at) : Number.NaN
    return { id: `voting-${session.id}`, kind: 'voting', session, createdAt: Number.isFinite(createdAt) ? createdAt : Date.now() }
  }).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  const out = [...items]
  for (const vote of votes) {
    const sourceId = vote.session.source_message_id
    const source = sourceId ? out.findIndex((item) => entryIdOf(item) === sourceId) : -1
    if (source >= 0) {
      out.splice(source + 1, 0, vote)
      continue
    }
    const at = out.findIndex((item) => itemTime(item) > vote.createdAt)
    out.splice(at < 0 ? out.length : at, 0, vote)
  }
  return out
}

/** Pending group-vote authorization cards sit at the point their source message was handled. */
export function mergeVotingPermissionItems(items: ChatItem[], requests: VotingPermissionRequest[]): ChatItem[] {
  const pending = requests.filter((request) => request.status === 'pending')
  if (!pending.length) return items
  const permissions = pending.map((request): Extract<ChatItem, { kind: 'votingPermission' }> => {
    const createdAt = request.created_at ? Date.parse(request.created_at) : Number.NaN
    return {
      id: `voting-permission-${request.id}`,
      kind: 'votingPermission',
      request,
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    }
  }).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  const out = [...items]
  for (const permission of permissions) {
    const source = out.findIndex((item) => entryIdOf(item) === permission.request.source_message_id)
    if (source >= 0) out.splice(source + 1, 0, permission)
    else {
      const at = out.findIndex((item) => itemTime(item) > permission.createdAt)
      out.splice(at < 0 ? out.length : at, 0, permission)
    }
  }
  return out
}

/** A new row pops in from its bubble's side. */
export function rowIn(item: ChatItem): string {
  return item.kind === 'entry' && item.entry.kind === 'user' ? 'row-in mine' : 'row-in'
}

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const monthDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' })

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

/** A call's length after its title or time: " · 00:16"; empty while it has none. */
export const callLength = (seconds?: number) =>
  seconds === undefined ? '' : ` · ${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`

export const relativeTime = {
  time: (ms: number) => time.format(new Date(ms)),
  /** Chat separator: Today 3:27 AM · Yesterday 5:20 PM · Sep 16 9:02 AM */
  separator(ms: number, tr: (text: string) => string = (text) => text) {
    const date = new Date(ms)
    const now = new Date()
    const yesterday = new Date(now.getTime() - 86_400_000)
    const day = sameDay(date, now) ? tr('Today') : sameDay(date, yesterday) ? tr('Yesterday') : monthDay.format(date)
    return `${day} ${time.format(date)}`
  },
  /** Roster stamp: 3:45 AM · Yesterday · Wednesday · Sep 16 */
  day(ms: number, tr: (text: string) => string = (text) => text) {
    const date = new Date(ms)
    const now = new Date()
    if (sameDay(date, now)) return time.format(date)
    if (sameDay(date, new Date(now.getTime() - 86_400_000))) return tr('Yesterday')
    if (now.getTime() - ms < 6 * 86_400_000) return weekday.format(date)
    return monthDay.format(date)
  },
  /** Grok-style compact age: now · 5m · 3h · 2d · Sep 3 */
  short(ms: number) {
    const s = Math.max(0, (Date.now() - ms) / 1000)
    if (s < 60) return 'now'
    if (s < 3600) return `${Math.floor(s / 60)}m`
    if (s < 86_400) return `${Math.floor(s / 3600)}h`
    if (s < 86_400 * 7) return `${Math.floor(s / 86_400)}d`
    return monthDay.format(new Date(ms))
  },
}
