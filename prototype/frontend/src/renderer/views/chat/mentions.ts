// The composer's `@` list in a group: who it offers, and what picking one writes. The rules for who
// a message reaches are the host's: docs/features/groups-and-replies.md.
import type { Bot } from '../../../shared/models.ts'

/**
 * The `@partial` being typed at the end of the draft, lowercased, if any. A member's full name and
 * its space end it, so the next Return sends instead of offering a longer name that holds this one.
 */
function mentionQuery(draft: string, members: Bot[]): string | null {
  const at = draft.lastIndexOf('@')
  if (at < 0) return null
  const query = draft.slice(at + 1).toLowerCase()
  if (/^\s|\n/.test(query) || query.length > 24) return null
  return members.some((m) => query === `${m.name.toLowerCase()} `) ? null : query
}

/** The group's `members` whose name holds the `@partial` at the end of the draft. */
export function mentionSuggestions(draft: string, members: Bot[]): Bot[] {
  const query = mentionQuery(draft, members)
  return query === null ? [] : members.filter((m) => m.name.toLowerCase().includes(query))
}

/** The draft with the `@partial` at its end replaced by `member`'s name, ready for the message. */
export function withMention(draft: string, member: Bot): string {
  return `${draft.slice(0, draft.lastIndexOf('@'))}@${member.name} `
}

/**
 * What Return does with a member highlighted: pick it, except on a whole `@all` or `@everyone`,
 * which the list doesn't offer and which sends to the room.
 */
export function returnMentions(_picked: Bot, draft: string): boolean {
  return !/(^|\s)@(all|everyone)\s*$/i.test(draft)
}


/** Every group member named by an exact `@Name` token, in the order mentioned. */
export function mentionedMembers(draft: string, members: Bot[]): Bot[] {
  const ordered = [...members].sort((a, b) => b.name.length - a.name.length)
  if (!ordered.length) return []
  const names = ordered.map((member) => member.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const pattern = new RegExp(`@(${names})(?=$|[\\s,，.。:：;；!?！？@])`, 'giu')
  const byName = new Map(ordered.map((member) => [member.name.toLocaleLowerCase(), member]))
  const found: Array<{ member: Bot; at: number }> = []
  const seen = new Set<string>()
  for (const match of draft.matchAll(pattern)) {
    const member = byName.get((match[1] ?? '').toLocaleLowerCase())
    if (!member || seen.has(member.id)) continue
    seen.add(member.id)
    found.push({ member, at: match.index ?? 0 })
  }
  return found.sort((a, b) => a.at - b.at).map((row) => row.member)
}

/** `@all` or `@everyone` sends to the whole room and clears a retained recipient choice. */
export function mentionsEveryone(draft: string): boolean {
  return /(^|[\s,，.。:：;；!?！？])@(all|everyone)(?=$|[\s,，.。:：;；!?！？])/iu.test(draft)
}
