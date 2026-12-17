import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Bot } from '@shared/models'
import { formatDateTime, issueDiscussionParticipants, parseProposalTime, type ProposalIssue, type ProposalSnapshot } from '@shared/proposal'
import { Icon } from '../../components/Icon'
import { ActorTag, actorName } from './ProposalActor'

interface PopoverPosition {
  left: number
  top?: number
  bottom?: number
  width: number
  maxHeight: number
}

export function IssueDiscussionTrigger({ proposal, issue, members, onOpenIssue }: {
  proposal: ProposalSnapshot
  issue: ProposalIssue
  members: Bot[]
  onOpenIssue: (issueId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<PopoverPosition | null>(null)
  const triggerRef = useRef<HTMLSpanElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const closeTimer = useRef<number | null>(null)

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const show = useCallback(() => {
    cancelClose()
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(330, window.innerWidth - 24)
    const left = Math.min(Math.max(12, rect.right - width), window.innerWidth - width - 12)
    const spaceBelow = window.innerHeight - rect.bottom - 12
    const spaceAbove = rect.top - 12
    const below = spaceBelow >= 190 || spaceBelow >= spaceAbove
    const maxHeight = Math.max(160, Math.min(340, below ? spaceBelow : spaceAbove))
    setPosition(below
      ? { left, top: rect.bottom + 6, width, maxHeight }
      : { left, bottom: window.innerHeight - rect.top + 6, width, maxHeight })
    setOpen(true)
  }, [cancelClose])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setOpen(false)
    }, 120)
  }, [cancelClose])

  useEffect(() => () => cancelClose(), [cancelClose])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onResize = () => setOpen(false)
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && popoverRef.current?.contains(event.target)) return
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])

  const active = proposal.active_issue_id === issue.id && ['discussion', 'review'].includes(proposal.phase)
  const hasThread = issue.messages.length > 0 || active
  if (!hasThread) return null
  const participants = issueDiscussionParticipants(proposal, issue)
  const participantAuthors = [...new Set([...participants.challengerIds, participants.writerId].filter(Boolean))]
  const authors = (participantAuthors.length ? participantAuthors : [...new Set(issue.messages.map((message) => message.author_id))]).slice(0, 3)
  const orderedMessages = issue.messages
    .map((message, index) => ({ message, index, time: parseProposalTime(message.at) }))
    .sort((left, right) => {
      if (left.time !== null && right.time !== null && left.time !== right.time) return left.time - right.time
      if (left.time !== null && right.time === null) return -1
      if (left.time === null && right.time !== null) return 1
      return left.index - right.index
    })
    .map((row) => row.message)

  return (
    <span
      ref={triggerRef}
      className="proposal-discussion-trigger"
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') show() }}
      onPointerLeave={(event) => { if (event.pointerType === 'mouse') scheduleClose() }}
    >
      <button
        type="button"
        className="proposal-discussion-trigger-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`查看 ${issue.messages.length} 条讨论消息`}
        onClick={(event) => {
          if (event.detail === 0 || window.matchMedia('(hover: none)').matches) {
            if (open) setOpen(false)
            else show()
          }
        }}
        onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false) }}
      >
        {authors.length ? (
          <span className="proposal-discussion-avatars" aria-hidden>
            {authors.map((author) => <ActorTag key={author} actorId={author} members={members} size={16} showName={false} />)}
          </span>
        ) : null}
        <Icon name="bubble.left.fill" size={12} color="var(--attention)" />
        <span className="proposal-discussion-count">{issue.messages.length}</span>
        <span>讨论</span>
      </button>
      {open && position ? createPortal(
        <div
          ref={popoverRef}
          className="proposal-discussion-popover"
          role="dialog"
          aria-label={`议题讨论：${issue.title}`}
          style={{
            left: position.left,
            width: position.width,
            maxHeight: position.maxHeight,
            ...(position.top !== undefined ? { top: position.top } : { bottom: position.bottom }),
          }}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
        >
          <div className="proposal-discussion-popover-head">
            <div className="proposal-discussion-title">
              <strong>{issue.title}</strong>
              <span className="proposal-field-hint">
                {issue.messages.length ? `${issue.messages.length} 条讨论消息` : '讨论进行中'}
                {active ? ' · 当前窗口' : ''}
              </span>
            </div>
            <button type="button" className="proposal-discussion-close" aria-label="关闭讨论窗口" onClick={() => setOpen(false)}>
              <Icon name="xmark" size={11} />
            </button>
          </div>
          <div className="proposal-discussion-messages">
            {orderedMessages.length ? orderedMessages.map((message, index) => {
              const side = message.author_id === 'owner' ? 'right' : 'left'
              return (
                <div key={`${String(message.at ?? index)}-${index}`} className={`proposal-thread-message ${side}`}>
                  {side === 'left' ? <ActorTag actorId={message.author_id} members={members} size={18} showName={false} /> : null}
                  <div className="proposal-thread-copy">
                    <span className="proposal-thread-author">
                      {actorName(message.author_id, members)}{message.at ? ` · ${formatDateTime(message.at)}` : ''}
                    </span>
                    <div className="proposal-thread-bubble">{message.text}</div>
                  </div>
                  {side === 'right' ? <ActorTag actorId={message.author_id} members={members} size={18} showName={false} /> : null}
                </div>
              )
            }) : <div className="proposal-thread-empty">等待质疑方先说明，再由主写回应。</div>}
          </div>
          <div className="proposal-discussion-popover-footer">
            <span className="proposal-field-hint">滚动页面时自动收起</span>
            <button
              type="button"
              className="proposal-link-button"
              onClick={() => { setOpen(false); onOpenIssue(issue.id) }}
            >
              打开完整议题
            </button>
          </div>
        </div>,
        document.body,
      ) : null}
    </span>
  )
}
