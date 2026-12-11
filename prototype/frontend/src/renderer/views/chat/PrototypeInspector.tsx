import { useEffect, useState } from 'react'
import type { Bot } from '@shared/models'
import { Button } from '../../components/Controls'
import { Dialog } from '../../components/Overlay'
import { HStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import { getLatestPrototypeState } from '../../demo/local-host'
import './prototype-inspector.css'

interface Device {
  id: string
  name: string
  online: boolean
  capability: 'read' | 'write' | 'sandbox'
}

interface ModelSummary {
  id: string
  name: string
}

interface LocalBot {
  id: string
  name: string
  model_id: string | null
  device_id: string | null
  approval_mode: 'ask' | 'auto' | 'full'
  kind: 'permanent' | 'temporary'
  group_id: string | null
  manage_team?: boolean
  capabilities?: string[]
}

interface State {
  bots: LocalBot[]
  devices: Device[]
  models: ModelSummary[]
}

const APPROVAL = {
  ask: '每次请求批准',
  auto: '规则内自动审批',
  full: '授权范围内直接执行',
} as const

const CAPABILITY = {
  read: '只读',
  write: '可写',
  sandbox: '沙盒',
} as const

const TOOL_CAPABILITIES = {
  'threads.manage': 'Threads',
  'workflows.manage': '工作流',
  'sandbox.exec': '服务端沙盒',
  'bots.manage': '管理 Bot',
  'capabilities.manage': '分配能力',
  'models.read': '读取模型',
} as const

const directId = (botId: string) => botId.startsWith('direct:') ? botId.slice(7) : null

export function PrototypeInspector({ bot }: { bot: Bot }) {
  const store = useStore()
  const [state, setState] = useState<State | null>(() => getLatestPrototypeState() as State | null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [modelId, setModelId] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [approval, setApproval] = useState<LocalBot['approval_mode']>('ask')
  const localBot = state?.bots.find((item) => item.id === directId(bot.id)) ?? null

  async function hostCall<T>(method: string, body: Record<string, unknown> = {}) {
    const client = await store.ready()
    return client.call<T>(method, body)
  }

  async function refresh() {
    try {
      const next = await hostCall<State>('prototypeState')
      setState(next)
      setError(null)
      const own = directId(bot.id)
      const current = next.bots.find((item) => item.id === own)
      if (current) {
        setModelId((value) => current.model_id || value || next.models[0]?.id || '')
        setDeviceId((value) => value || current.device_id || '')
        setApproval((value) => value || current.approval_mode)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  useEffect(() => {
    setModelId('')
    setDeviceId('')
    setApproval('ask')
    void refresh()
  }, [bot.id])
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 1800)
    return () => window.clearInterval(timer)
  }, [bot.id])

  async function run(label: string, operation: () => Promise<void>) {
    setBusy(label)
    setNotice(null)
    try {
      await operation()
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }

  async function promoteBot() {
    if (!localBot) return
    await run('promote-bot', async () => {
      await hostCall('promoteBot', { botId: localBot.id })
      setNotice('Bot 已转为永久')
    })
  }

  async function clearMemory() {
    if (!localBot) return
    setConfirmClear(false)
    await run('clear-memory', async () => {
      await hostCall('clearBotMemory', { botId: localBot.id, confirmed: true })
      setNotice('Bot 记忆与聊天历史已清除')
    })
  }

  async function saveBot() {
    if (!localBot) return
    await run('save-bot', async () => {
      await hostCall('updateBot', {
        id: bot.id,
        ...(modelId ? { model_id: modelId } : {}),
        device_id: deviceId || null,
        approval_mode: approval,
      })
      setNotice('Bot 配置已保存')
    })
  }

  if (!state) return <section className="prototype-inspector"><Text tone="secondary">{error ?? '正在读取协作状态…'}</Text></section>

  return (
    <section className="prototype-inspector" aria-label="Bot 本地配置">
      {error ? <div className="prototype-message danger">{error}</div> : null}
      {notice ? <div className="prototype-message success">{notice}</div> : null}

      <div className="prototype-card">
        <Text weight="medium">Bot 配置</Text>
          <label className="prototype-field">
            <span>模型</span>
            <select value={modelId} onChange={(event) => setModelId(event.target.value)}>
              <option value="">未配置模型</option>
              {state.models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
            </select>
          </label>
          <label className="prototype-field">
            <span>执行设备</span>
            <select value={deviceId} onChange={(event) => setDeviceId(event.target.value)}>
              <option value="">服务端沙盒</option>
              {state.devices.map((device) => <option key={device.id} value={device.id}>{device.name} · {CAPABILITY[device.capability]}{device.online ? '' : ' · 离线'}</option>)}
            </select>
          </label>
          <label className="prototype-field">
            <span>审批模式</span>
            <select value={approval} onChange={(event) => setApproval(event.target.value as LocalBot['approval_mode'])}>
              {Object.entries(APPROVAL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <HStack gap={8}>
            <Button onClick={() => void saveBot()} disabled={busy !== null}>{busy === 'save-bot' ? '保存中…' : '保存配置'}</Button>
            {localBot?.kind === 'temporary' ? <Button kind="secondary" onClick={() => void promoteBot()} disabled={busy !== null}>{busy === 'promote-bot' ? '转换中…' : '转为永久'}</Button> : null}
          </HStack>
      </div>

      {localBot ? (
        <div className="prototype-card">
          <Text weight="medium">Bot 能力</Text>
          <Text as="div" size="body" tone="secondary">
            {localBot.manage_team ? '这是管理 Bot，可创建 Bot 并在自身权限范围内分配系统能力。' : '这些能力由管理 Bot 或系统所有者分配。'}
          </Text>
          <div className="prototype-capabilities">
            {(localBot.capabilities ?? []).map((capability) => (
              <span key={capability} className="prototype-capability">
                {TOOL_CAPABILITIES[capability as keyof typeof TOOL_CAPABILITIES] ?? capability}
              </span>
            ))}
            {(localBot.capabilities ?? []).length === 0 ? <Text size="caption" tone="tertiary">尚未分配能力</Text> : null}
          </div>
        </div>
      ) : null}

      <div className="prototype-card prototype-danger-zone">
        <Text weight="medium">清除记忆</Text>
        <Text as="div" size="body" tone="secondary">
          清除这个 Bot 的内部上下文、Bot 私聊历史和 Threads。其他群聊里共享的消息不会删除，Bot 配置、模型与工作流授权会保留。
        </Text>
        <HStack gap={8}>
          <Button kind="destructive" onClick={() => setConfirmClear(true)} disabled={busy !== null}>
            {busy === 'clear-memory' ? '清除中…' : '清除记忆'}
          </Button>
        </HStack>
      </div>

      <Dialog
        open={confirmClear}
        title="确认清除这个 Bot 的记忆？"
        message="此操作无法撤销。清除后，Bot 将无法再读取此前的内部上下文，私聊历史和 Threads 也会从界面中移除。"
        cancel="取消"
        actions={[{ title: '确认清除', destructive: true, action: () => void clearMemory() }]}
        onClose={() => setConfirmClear(false)}
      />

    </section>
  )
}
