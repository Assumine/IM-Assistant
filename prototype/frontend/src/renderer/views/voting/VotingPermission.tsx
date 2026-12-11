import { useCallback, useEffect, useState } from 'react'
import { BotAvatar } from '../../components/Avatar'
import { Button, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import type { Bot } from '@shared/models'
import type { VotingPermissionRequest, VotingPermissions } from '@shared/voting'

const emptyPermissions = (): VotingPermissions => ({ granted_bot_ids: [], requests: [] })

function botFor(group: Bot, botId: string, bots: Map<string, Bot>) {
  return group.members.flatMap((id) => {
    const bot = bots.get(id)
    return bot && (bot.id === botId || bot.id.endsWith(botId) || bot.id.endsWith(`:${botId}`)) ? [bot] : []
  })[0]
}

function BotName({ group, botId }: { group: Bot; botId: string }) {
  const store = useStore()
  const bot = botFor(group, botId, store.bots)
  return bot ? (
    <HStack gap={6} align="center">
      <BotAvatar bot={bot} size={22} animated={false} />
      <Text size="callout" weight="semibold" tone="text" truncate>{bot.name}</Text>
    </HStack>
  ) : <Text size="callout" weight="semibold" tone="text">{botId}</Text>
}

/** One Bot request inside the group transcript. Approval is scoped to this group. */
export function InlineVotingPermissionRow({ request, group, onDecided }: { request: VotingPermissionRequest; group: Bot; onDecided?: () => void }) {
  const store = useStore()
  const [state, setState] = useState<'pending' | 'approved' | 'rejected'>(request.status)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const decide = async (approved: boolean) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await store.decideVotingPermission(group.id, request.id, approved)
      setState(approved ? 'approved' : 'rejected')
      onDecided?.()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="chat-row voting-permission-row">
      <article className="voting-permission-card" aria-label={`${request.topic}的群投票授权`}>
        <HStack gap={9} align="flex-start">
          <span className="voting-permission-mark"><Icon name="lock.shield" size={15} /></span>
          <VStack gap={5} grow>
            <HStack gap={6} wrap>
              <BotName group={group} botId={request.bot_id} />
              <Text size="footnote" tone="secondary">请求在本群发起投票</Text>
              <span className="voting-permission-scope">仅限当前群</span>
            </HStack>
            <Text size="callout" tone="text">{request.topic}</Text>
            <Text size="footnote" tone="tertiary">批准后只授权这个 Bot 在当前群发起投票。其他群和其他 Bot 仍会分别申请。</Text>
            {state === 'pending' ? (
              <HStack gap={7} className="voting-permission-actions">
                <Button kind="secondary" disabled={busy} onClick={() => void decide(false)}>{busy ? '正在处理…' : '拒绝'}</Button>
                <Button disabled={busy} onClick={() => void decide(true)}>{busy ? '正在处理…' : '允许并发起'}</Button>
              </HStack>
            ) : (
              <HStack gap={6} align="center">
                <Icon name={state === 'approved' ? 'checkmark.circle.fill' : 'xmark.circle'} size={12}
                  color={state === 'approved' ? 'var(--added)' : 'var(--tertiary)'} />
                <Text size="footnote" tone="secondary">{state === 'approved' ? '已允许，服务端正在发起投票' : '已拒绝，不会开始投票'}</Text>
              </HStack>
            )}
            {error ? <Text size="footnote" tone="danger" className="fade-in">{error}</Text> : null}
          </VStack>
        </HStack>
      </article>
    </div>
  )
}

/** Current-group grants and pending requests. Each Bot needs its own grant in each group. */
export function VotingAccessPanel({ group }: { group: Bot }) {
  const store = useStore()
  const [permissions, setPermissions] = useState<VotingPermissions>(emptyPermissions)
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    try {
      setPermissions(await store.votingPermissions(group.id))
    } catch {
      setPermissions(emptyPermissions())
    }
  }, [group.id, store])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 2500)
    return () => window.clearInterval(timer)
  }, [refresh])

  const decide = async (request: VotingPermissionRequest, approved: boolean) => {
    if (busyId) return
    setBusyId(request.id)
    setError('')
    try {
      setPermissions(await store.decideVotingPermission(group.id, request.id, approved))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusyId('')
    }
  }

  const revoke = async (botId: string) => {
    if (busyId) return
    setBusyId(botId)
    setError('')
    try {
      setPermissions(await store.revokeVotingPermission(group.id, botId))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusyId('')
    }
  }

  const pending = permissions.requests.filter((request) => request.status === 'pending')
  return (
    <section className="voting-access-panel" aria-label="本群投票发起权限">
      <HStack gap={6} align="center">
        <Icon name="lock.shield" size={12} color="var(--tertiary)" />
        <Text size="footnote" weight="semibold" tone="secondary">发起权限</Text>
        <span className="voting-spacer" />
        <span className="voting-permission-scope">仅限当前群</span>
      </HStack>
      <Text size="caption" tone="tertiary">Bot 可按当前群分别获得发起投票的授权。</Text>
      {permissions.granted_bot_ids.length ? permissions.granted_bot_ids.map((botId) => (
        <HStack key={botId} gap={7} align="center" className="voting-access-row">
          <BotName group={group} botId={botId} />
          <span className="voting-spacer" />
          <Icon name="checkmark.circle.fill" size={11} color="var(--added)" title="已授权" />
          <Button kind="secondary" className="voting-access-revoke" disabled={busyId === botId} onClick={() => void revoke(botId)}>
            {busyId === botId ? <Spinner size={10} /> : '撤销'}
          </Button>
        </HStack>
      )) : <Text size="footnote" tone="tertiary">本群还没有 Bot 获得发起权限。</Text>}
      {pending.length ? pending.map((request) => (
        <div key={request.id} className="voting-access-request">
          <HStack gap={6} align="center">
            <BotName group={group} botId={request.bot_id} />
            <span className="voting-spacer" />
            <Text size="caption" tone="attention">待批准</Text>
          </HStack>
          <Text size="footnote" tone="secondary" lines={2}>{request.topic}</Text>
          <HStack gap={5}>
            <Button kind="secondary" disabled={busyId === request.id} onClick={() => void decide(request, false)}>拒绝</Button>
            <Button disabled={busyId === request.id} onClick={() => void decide(request, true)}>允许并发起</Button>
          </HStack>
        </div>
      )) : null}
      {error ? <Text size="footnote" tone="danger">{error}</Text> : null}
    </section>
  )
}
