import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { needsYou, type Bot, type Entry } from '@shared/models'
import { BotAvatar } from '../../components/Avatar'
import { Reveal } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { ThinkingOrb } from '../../components/ThinkingOrb'
import { prefs, usePref } from '../../lib/prefs'
import { useTr } from '../../lib/use-language'
import { useStore } from '../../store/context'
import { useFollowEnd } from './follow-end'
import { Nested, TraceRow } from './TraceView'
import { nestedSteps } from './trace-turns'

/** The bot's current activity and elapsed time; with thinking details on (Settings), a chevron unfolds the turn's steps.
 * The status itself reveals the members taking the turn as compact pills. */
export function WorkingIndicator({ bot, steps }: { bot: Bot; steps: Entry[] }) {
  const tr = useTr()
  const store = useStore()
  const [details] = usePref(prefs.thinkingDetails)
  const waiting = needsYou(bot)
  const [expanded, setExpanded] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  const [membersPinned, setMembersPinned] = useState(false)
  const [membersPlacement, setMembersPlacement] = useState<{ top: number; left: number } | null>(null)
  const closeTimer = useRef<number | null>(null)
  const open = details && expanded

  const members = (bot.workingMembers ?? []).flatMap((activity) => {
    const member = store.bots.get(activity.botId)
    return member ? [{ member, state: activity.state, startedAt: activity.startedAt }] : []
  })
  const items = members.length ? members : [{ member: bot, state: 'processing', startedAt: bot.startedAt ?? null }]
  const memberStarts = items.flatMap((item) => item.startedAt === null ? [] : [item.startedAt])
  const startedAt = bot.startedAt ?? (memberStarts.length ? Math.min(...memberStarts) : null)

  const cancelClose = () => {
    if (closeTimer.current === null) return
    window.clearTimeout(closeTimer.current)
    closeTimer.current = null
  }

  const placeMembers = (target: HTMLElement) => {
    const rect = target.getBoundingClientRect()
    const width = Math.min(420, window.innerWidth - 16)
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    setMembersPlacement({ top: rect.top - 6, left })
  }

  const showMembers = (target: HTMLElement) => {
    cancelClose()
    placeMembers(target)
    setMembersOpen(true)
  }

  const scheduleClose = () => {
    if (membersPinned) return
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      setMembersOpen(false)
      closeTimer.current = null
    }, 160)
  }

  const toggleMembers = (target: HTMLElement) => {
    // Hover can open the popover before a click lands. The first click pins that open state; the next closes it.
    const next = !membersPinned
    if (next) showMembers(target)
    else {
      cancelClose()
      setMembersOpen(false)
    }
    setMembersPinned(next)
  }

  useEffect(() => cancelClose, [])

  const status = (
    <HStack
      as="span"
      gap={8}
      className="working-status"
      role="button"
      tabIndex={0}
      aria-haspopup="dialog"
      aria-expanded={membersOpen}
      onMouseEnter={(event) => showMembers(event.currentTarget)}
      onMouseLeave={scheduleClose}
      onClick={(event) => {
        event.stopPropagation()
        toggleMembers(event.currentTarget)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        toggleMembers(event.currentTarget)
      }}
    >
      <ThinkingOrb state={waiting ? 'listening' : 'working'} size={16} color={waiting ? 'var(--warning)' : 'var(--secondary)'} />
      <Text size="subheadline" tone={waiting ? 'attention' : 'secondary'} truncate grow>{waiting ? tr(bot.activity || 'Working…') : `${items.length} 个 Bot 处理中`}</Text>
      <span className="working-status-time">{startedAt !== null && Number.isFinite(startedAt) ? <Timer since={startedAt} /> : null}</span>
    </HStack>
  )

  return (
    <VStack align="flex-start" className="agent-inset">
      <div className={open ? 'working expanded' : 'working'}>
        <div className="working-toggle">
          {status}
          {details ? (
            <button
              className={open ? 'working-details-toggle open' : 'working-details-toggle'}
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={open}
              title={tr(open ? 'Hide steps' : 'Show steps')}
            >
              <Icon name="chevron.right" size={10} weight="semibold" />
            </button>
          ) : null}
        </div>
        <Reveal show={open}>
          <WorkingSteps steps={steps} />
        </Reveal>
      </div>
      {membersOpen && membersPlacement ? createPortal(
        <div
          className="working-members-popover"
          role="dialog"
          aria-label={`${items.length} 个 Bot 处理中`}
          style={{ top: membersPlacement.top, left: membersPlacement.left }}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          {items.map(({ member, state, startedAt }) => (
            <span key={member.id} className={`working-member ${state}`}>
              <span className="working-member-avatar" aria-hidden><BotAvatar bot={member} size={20} animated={false} /></span>
              <Text size="caption" weight="medium" tone="text" truncate className="working-member-name">{member.name}</Text>
              <span className="working-member-separator" aria-hidden />
              <span className="working-member-time">
                {startedAt !== null ? <Timer since={startedAt} /> : <Text size="footnote" tone="tertiary">—</Text>}
              </span>
              <button
                type="button"
                className="press working-member-stop"
                aria-label={tr('Stop {name}').replace('{name}', member.name)}
                title={tr('Stop {name}').replace('{name}', member.name)}
                onClick={(event) => {
                  event.stopPropagation()
                  store.stop(bot.id, undefined, member.id)
                }}
              >
                <Icon name="stop.fill" size={10} weight="bold" />
              </button>
            </span>
          ))}
        </div>,
        document.body,
      ) : null}
    </VStack>
  )
}

/** The turn's thinking, narration, tool calls and plan in a bounded box that follows new steps until the reader scrolls
 * up. A turn can have none yet: Claude's thinking text arrives as its thinking ends. */
function WorkingSteps({ steps }: { steps: Entry[] }) {
  const tr = useTr()
  const follow = useFollowEnd()
  return (
    <div ref={follow.ref} className="working-steps" onScroll={follow.onScroll}>
      <VStack gap={10}>
        {steps.length === 0 ? <Text tone="tertiary">{tr('Nothing yet.')}</Text> : null}
        {nestedSteps(steps).map(({ entry, depth }) => (
          <Nested key={entry.id} depth={depth}>
            <TraceRow entry={entry} unfolded />
          </Nested>
        ))}
      </VStack>
    </div>
  )
}

/** `Text(date, style: .timer)`: 0:42, 12:05, 1:02:33. `until` holds it at a time that has passed. */
export function Timer({ since, until }: { since: number; until?: number }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (until !== undefined) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [until])
  const s = Math.max(0, Math.floor(((until ?? now) - since) / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return <Text size="footnote" tone="tertiary" tabular>{h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`}</Text>
}
