import { useEffect, useState } from 'react'
import type { Bot } from '@shared/models'
import { Button, CardSection, ChoicePicker, Pill, ValueRow } from '../../components/Controls'
import { Dialog } from '../../components/Overlay'
import { HStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import { getLatestPrototypeState } from '../../demo/local-host'
import { SwitchRow } from '../bots/parts'

interface Device {
  id: string
  name: string
  online: boolean
  capability: 'read' | 'write' | 'sandbox' | 'execute'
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
  research_model_id?: string | null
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
  execute: '可执行',
} as const

const TOOL_CAPABILITIES = {
  'threads.manage': 'Threads',
  'workflows.manage': '工作流管理',
  'research.manage': '自主研究',
  'sandbox.exec': '独立文件沙盒',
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
  const [research, setResearch] = useState(false)
  const [workflowDraft, setWorkflowDraft] = useState<boolean | null>(null)
  const [deviceId, setDeviceId] = useState('')
  const [approval, setApproval] = useState<LocalBot['approval_mode']>('ask')
  const localBot = state?.bots.find((item) => item.id === directId(bot.id)) ?? null
  const active = !!localBot?.model_id && localBot.research_model_id === localBot.model_id
  const workflowsAllowed = localBot?.capabilities?.includes('workflows.manage') ?? false
  const workflows = workflowDraft ?? workflowsAllowed

  async function hostCall<T>(method: string, body: Record<string, unknown> = {}) {
    const client = await store.ready()
    return client.call<T>(method, body)
  }

  async function refresh(isCurrent: () => boolean = () => true) {
    try {
      const next = await hostCall<State>('prototypeState')
      if (!isCurrent()) return
      setState(next)
      setError(null)
      const own = directId(bot.id)
      const current = next.bots.find((item) => item.id === own)
      if (current) {
        setModelId(current.model_id || '')
        setResearch(!!current.model_id && current.research_model_id === current.model_id)
        setWorkflowDraft(null)
        setDeviceId(current.device_id || '')
        setApproval(current.approval_mode)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  useEffect(() => {
    let current = true
    setResearch(false)
    setWorkflowDraft(null)
    setModelId('')
    setDeviceId('')
    setApproval('ask')
    setNotice(null)
    void refresh(() => current)
    return () => { current = false }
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
      setNotice('已清除 Bot 自身记忆和私聊内容；群聊历史、权限、共享消息和 Threads 均保留。旧群聊不会自动装入短时上下文，Bot 仍可主动回查。')
    })
  }

  async function saveBot() {
    if (!localBot) return
    await run('save-bot', async () => {
      const changeGrant = research !== active || (research && modelId !== localBot.model_id)
      const changeWorkflows = workflows !== workflowsAllowed
      const selectedDevice = deviceId || null
      const updated = await hostCall<{ bot: Bot }>('updateBot', {
        id: bot.id,
        ...(modelId && modelId !== localBot.model_id ? { model_id: modelId } : {}),
        ...(changeGrant ? { research_enabled: research } : {}),
        ...(changeWorkflows ? { workflows_enabled: workflows } : {}),
        ...(selectedDevice !== (localBot.device_id ?? null) ? { device_id: selectedDevice } : {}),
        ...(approval !== localBot.approval_mode ? { approval_mode: approval } : {}),
      })
      if (changeGrant && (updated.bot.capabilities?.includes('research.manage') ?? false) !== research) {
        throw new Error('研究授权校验失败，请重新读取 Bot 配置')
      }
      if (changeWorkflows && (updated.bot.capabilities?.includes('workflows.manage') ?? false) !== workflows) {
        throw new Error('工作流管理授权校验失败，请重新读取 Bot 配置')
      }
      setNotice('Bot 配置已保存')
    })
  }

  if (!state || !localBot) {
    return <Text tone={error ? 'danger' : 'secondary'}>{error ?? '正在读取 Bot 配置…'}</Text>
  }

  const saving = busy !== null
  const capabilities = localBot.capabilities ?? []
  const researchNote = !modelId ? '请先选择模型。'
    : active && !research ? '保存后将停止正在进行的研究，保留已有记录。'
    : '允许此模型制定研究计划、执行任务并复核结果。'

  return (
    <>
      <CardSection title="Bot 配置" fold="bot.configuration"
        footer={error ? <Text role="alert" tone="danger">{error}</Text> : notice ? <Text role="status">{notice}</Text> : null}>
        <ValueRow label="模型">
          {state.models.length ? (
            <HStack as="span" className="workspace-pill-label" shrink>
              <ChoicePicker selection={modelId} disabled={saving}
                options={state.models.map(({ id, name }) => ({ id, label: name }))}
                onChange={(id) => {
                  setModelId(id)
                  setResearch(active && id === localBot.model_id)
                  setNotice(null)
                }} />
            </HStack>
          ) : <Text tone="secondary">请先在设置中添加模型</Text>}
        </ValueRow>
        <SwitchRow title="自主研究" detail={researchNote} on={research} disabled={!modelId || saving}
          onChange={(on) => { setResearch(on); setNotice(null) }} />
        <SwitchRow title="工作流管理" detail="允许此 Bot 在对话中创建、修改和运行工作流。" on={workflows} disabled={saving}
          onChange={(on) => { setWorkflowDraft(on); setNotice(null) }} />
        <ValueRow label="执行设备">
          {state.devices.length ? (
            <HStack as="span" className="workspace-pill-label" shrink>
              <ChoicePicker selection={deviceId} disabled={saving}
                options={[{ id: '', label: '服务端沙盒' }, ...state.devices.map((device) => ({
                  id: device.id, label: `${device.name} · ${CAPABILITY[device.capability]}${device.online ? '' : ' · 离线'}`,
                }))]}
                onChange={(id) => { setDeviceId(id); setNotice(null) }} />
            </HStack>
          ) : <Text>服务端沙盒</Text>}
        </ValueRow>
        <ValueRow label="设备审批模式" detail="文件沙盒权限在设置中管理。">
          <ChoicePicker selection={approval} disabled={saving}
            options={(Object.keys(APPROVAL) as LocalBot['approval_mode'][]).map((id) => ({ id, label: APPROVAL[id] }))}
            onChange={(mode) => { setApproval(mode); setNotice(null) }} />
        </ValueRow>
        <HStack gap={8} wrap justify="flex-end">
          {localBot.kind === 'temporary' ? <Button kind="secondary" onClick={() => void promoteBot()} disabled={saving}>转为永久</Button> : null}
          <Button onClick={() => void saveBot()} disabled={saving}>{busy === 'save-bot' ? '保存中…' : '保存配置'}</Button>
        </HStack>
      </CardSection>

      <CardSection title="Bot 能力" fold="bot.capabilities" footer="自主研究仅由用户授权。">
        {capabilities.length ? (
          <HStack gap={6} wrap>
            {capabilities.map((id) => (
              <Pill key={id} outlined>
                <Text size="caption" tone="secondary">{TOOL_CAPABILITIES[id as keyof typeof TOOL_CAPABILITIES] ?? id}</Text>
              </Pill>
            ))}
          </HStack>
        ) : <Text tone="secondary">尚未分配能力</Text>}
      </CardSection>

      <CardSection title="记忆" fold="bot.memory">
        <ValueRow label="私聊与任务记录" detail="保留群聊消息、配置和授权。">
          <Button kind="destructive" onClick={() => setConfirmClear(true)} disabled={saving}>
            {busy === 'clear-memory' ? '清除中…' : '清除记忆'}
          </Button>
        </ValueRow>
      </CardSection>

      <Dialog
        open={confirmClear}
        title="确认清除这个 Bot 的记忆？"
        message="此操作无法撤销。只清除这个 Bot 自身的记忆和私聊内容；群聊历史、权限、共享消息和 Threads 均保留。旧群聊不会自动装入短时上下文，但 Bot 仍可主动回查。"
        cancel="取消"
        actions={[{ title: '确认清除', destructive: true, action: () => void clearMemory() }]}
        onClose={() => setConfirmClear(false)}
      />

    </>
  )
}
