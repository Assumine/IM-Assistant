import type { Bot } from '@shared/models'
import { BotAvatar } from '../../components/Avatar'
import { Icon } from '../../components/Icon'

export function rawBotId(value: Bot | string): string {
  const id = typeof value === 'string' ? value : value.id
  return id.startsWith('direct:') ? id.slice('direct:'.length) : id
}

export function findMemberByActor(actorId: string, members: Bot[]): Bot | null {
  if (!actorId || actorId === 'owner') return null
  return members.find((member) => member.id === actorId || rawBotId(member) === actorId) ?? null
}

export function actorName(actorId: string, members: Bot[]): string {
  if (actorId === 'owner') return '我'
  const member = findMemberByActor(actorId, members)
  if (member) return member.name
  return actorId ? actorId.slice(0, 8) : '未知成员'
}

export function ActorTag({ actorId, members, size = 18, showName = true, className = '' }: {
  actorId: string
  members: Bot[]
  size?: number
  showName?: boolean
  className?: string
}) {
  const member = actorId === 'owner' ? null : findMemberByActor(actorId, members)
  const name = actorName(actorId, members)
  const avatarSize = Math.max(14, size)
  return (
    <span className={`proposal-actor${className ? ` ${className}` : ''}`} title={name}>
      {actorId === 'owner' ? (
        <span className="proposal-owner-avatar" style={{ width: avatarSize, height: avatarSize }} aria-hidden>
          <Icon name="person.fill" size={Math.max(9, avatarSize - 7)} />
        </span>
      ) : member ? (
        <BotAvatar bot={member} size={avatarSize} animated={false} />
      ) : (
        <span className="proposal-unknown-avatar" style={{ width: avatarSize, height: avatarSize }} aria-hidden>{name.slice(0, 1)}</span>
      )}
      {showName ? <span className="proposal-actor-name">{name}</span> : null}
    </span>
  )
}
