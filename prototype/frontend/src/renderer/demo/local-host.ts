import type { Bot, BotActivityState, Entry, EntryData, Hello } from '@shared/models'
import type { WorkTask } from '@shared/work'
import { requestModuleGrant, waitForModuleGrant, type ModuleKey } from '../lib/module-grants'
import { publishSandboxRequests } from '../lib/sandbox'
import { publishVotingIndex } from '../lib/voting-feed'

const GROUP_PREFIX = 'group:'
const DIRECT_PREFIX = 'direct:'

/** Keeps an API status and code for the bridge, which presents them as a HostError. */
class LocalApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null = null) {
    super(message)
  }
}

interface LocalBot {
  id: string
  name: string
  kind: 'permanent' | 'temporary'
  group_id: string | null
  model_id: string | null
  avatar_color?: string
  avatar_shape?: string
  instructions: string
  device_id: string | null
  approval_mode: 'ask' | 'auto' | 'full'
  manage_team?: boolean
  research_model_id?: string | null
  memoryRev?: number
  sharedMemory?: boolean
  sandbox_generation?: number
  sandbox_revision?: string
  created_by?: string | null
  capabilities?: string[]
}

interface LocalGroup {
  id: string
  name: string
  member_ids: string[]
}

interface LocalConversation {
  id: string
  kind: 'group' | 'direct'
  name: string
  bot_id: string | null
  group_id: string | null
}

interface LocalReaction {
  emoji: string
  count: number
  reacted: boolean
}

interface LocalAttachment {
  id: string
  name: string
  size: number
}

interface LocalMessage {
  id: string
  sandboxRequest?: string
  researchRunId?: string
  sequence: number
  conversation_id: string
  role: 'user' | 'bot' | 'system'
  bot_id: string | null
  text: string
  reply_to: string | null
  reply_visible?: boolean
  reply_preview?: Pick<LocalMessage, 'role' | 'bot_id' | 'text'>
  created_at: string
  clientNonce?: string
  reactions?: LocalReaction[]
  attachments?: LocalAttachment[]
  artifact?: EntryData['artifact']
  files?: EntryData['files']
}

interface LocalDevice {
  id: string
  name: string
  online: boolean
  capability: 'read' | 'write' | 'sandbox' | 'execute'
}

interface LocalModel {
  id: string
  name: string
  demo?: boolean
  editable?: boolean
  base_url?: string
  model?: string
  has_api_key?: boolean
  api_key_env?: string
}

interface LocalThreadMessage {
  id: string
  sandboxRequest?: string
  researchRunId?: string
  sandboxEvent?: boolean
  role: 'user' | 'assistant' | 'system'
  text: string
  createdAt: string
  clientNonce?: string
  attachments?: LocalAttachment[]
  artifact?: EntryData['artifact']
  files?: EntryData['files']
}

interface LocalTask {
  id: string
  conversation_id: string | null
  bot_id: string | null
  requested_device_id: string | null
  device_id: string
  execution?: 'pc'
  path?: string
  target?: string | null
  content?: string | null
  cancel_requested?: boolean
  action: string
  status: string
  result: string | null
  message_id: string | null
  created_at: string
  approval_mode: string
  startedAt?: string | number
  updatedAt?: string
  research?: WorkTask['research']
  threadTitle?: string
  threadMessageCount?: number
  sandboxNotice?: { index: number; text: string }
  threadMessages?: LocalThreadMessage[]
}

interface LocalBotActivity {
  id: string
  conversationId: string
  state: BotActivityState
  startedAt: number | null
}

const ACTIVITY_LABELS: Record<BotActivityState, string> = {
  queued: '等待中',
  thinking: '思考中',
  processing: '处理中',
  responding: '回复中',
}

const activityLabel = (state: BotActivityState) => ACTIVITY_LABELS[state] ?? ACTIVITY_LABELS.thinking
const activityRank: Record<BotActivityState, number> = { queued: 0, thinking: 1, responding: 2, processing: 3 }

interface LocalMetadata {
  bots: LocalBot[]
  groups: LocalGroup[]
  conversations: LocalConversation[]
  devices: LocalDevice[]
  models: LocalModel[]
  tasks: LocalTask[]
  moduleGrants?: Record<ModuleKey, { granted: boolean; grantedAt: string | null }>
  moduleApprovalRequests?: { id: string; module: ModuleKey; origin: string; status: string }[]
  sandboxPending?: string[]
  votingIndex?: string
  botActivity?: Record<string, LocalBotActivity>
  workflowActivity?: Record<string, { runId: string; stepId: string; status: string; review?: { runId: string; phase: string } }>
}

interface LocalState extends LocalMetadata {
  messages: LocalMessage[]
}

interface LocalBootstrap extends LocalState {
  message_revision: number
  state_version: string
}

interface LocalSync {
  cursor: number
  has_more: boolean
  state?: LocalMetadata
  state_version?: string
  messages?: LocalMessage[]
  deleted?: Pick<LocalMessage, 'id' | 'conversation_id'>[]
}

const BACKEND_ID = 'prototype'
let latestPrototypeState: LocalState | null = null

export const getLatestPrototypeState = () => latestPrototypeState
const GROUP_ACTION_LABELS: Record<string, string> = {
  inspect: '读取样例',
  summarize: '整理消息',
  draft: '生成样例草稿',
}

const taskStatus = (status: string): WorkTask['status'] => {
  if (status === 'pending_approval' || status === 'verification_required') return 'needsYou'
  if (status === 'waiting_device') return 'waiting'
  if (status === 'stopped') return 'stopped'
  if (status === 'completed') return 'done'
  if (status === 'denied' || status === 'failed') return 'failed'
  return 'working'
}

export class LocalHost {
  private rev = 0
  private state: LocalState | null = null
  private listeners = new Set<(line: string) => void>()
  private poll: ReturnType<typeof setInterval> | null = null
  private cursor = 0
  private initialized = false
  private initializing: Promise<void> | null = null
  private loadingState: Promise<LocalState> | null = null
  private syncing: Promise<void> | null = null
  private stateVersion = ''
  private threadOffsets = new Map<string, number>()
  private historyFloors = new Map<string, number>()
  private deletedMessages = new Set<string>()
  private messageClientNonces = new Map<string, string>()
  private requestedGrantRequests = new Set<string>()

  constructor(readonly version: string) {}

  get hostId() {
    return 'im-assistant-prototype'
  }

  private async request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`/api${path}`, {
      method, signal,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      const message = payload && typeof payload === 'object' && 'error' in payload ? String(payload.error) : `HTTP ${response.status}`
      if (response.status === 401) window.location.assign('/login?expired=1')
      if (response.status === 403 && payload && typeof payload === 'object' && payload.code === 'module_approval_required') {
        const module = payload.module
        const enablingResearch = !!body && typeof body === 'object' && 'research_enabled' in body && body.research_enabled === true
        const enablingWorkflows = !!body && typeof body === 'object' && 'workflows_enabled' in body && body.workflows_enabled === true
        if (module === 'workflows' || (module === 'threads' && (!enablingWorkflows || enablingResearch))) {
          const origin = module === 'workflows' && enablingWorkflows ? '工作流管理' : enablingResearch ? '自主研究' : '当前操作'
          if (await waitForModuleGrant(module, origin)) return this.request<T>(path, method, body, signal)
        }
      }
      throw new LocalApiError(response.status, message, payload && typeof payload === 'object' && typeof payload.code === 'string' ? payload.code : null)
    }
    return payload as T
  }

  private loadState(): Promise<LocalState> {
    if (this.state) return Promise.resolve(this.state)
    this.loadingState ??= this.request<LocalBootstrap>('/state?view=sync')
      .then(({ message_revision, state_version, ...state }) => {
        this.cursor = message_revision
        this.stateVersion = state_version
        latestPrototypeState = this.state = state
        for (const message of state.messages) {
          if (!this.historyFloors.has(message.conversation_id)) this.historyFloors.set(message.conversation_id, message.sequence)
        }
        return state
      })
      .finally(() => { this.loadingState = null })
    return this.loadingState
  }

  private emit(line: object) {
    const json = JSON.stringify(line)
    for (const listener of this.listeners) listener(json)
  }

  private stamp() {
    return ++this.rev
  }

  private hello(rev = this.rev): Hello {
    return {
      hostId: this.hostId,
      computerId: this.hostId,
      name: '模型服务',
      version: this.version,
      minApp: this.version,
      os: navigator.userAgent.includes('Windows') ? 'windows' : 'linux',
      device: 'desktop',
      home: '',
      rev,
      urls: [],
      backends: [{ id: BACKEND_ID, name: '模型服务', available: true, installed: true, signedIn: true, command: '', installHint: '' }],
      projects: false,
      workflows: true,
      workflowFeatures: [],
      analytics: false,
      autoOrder: true,
      botThreadStatus: true,
      threadKeepDays: 0,
      startThread: true,
      botExport: false,
      unlimitedThreads: true,
      autoResend: false,
    }
  }

  private groupChatId(conversation: LocalConversation) {
    return `${GROUP_PREFIX}${conversation.id}`
  }

  private directChatId(botId: string) {
    return `${DIRECT_PREFIX}${botId}`
  }

  private localBotId(chatId: string) {
    return chatId.startsWith(DIRECT_PREFIX) ? chatId.slice(DIRECT_PREFIX.length) : null
  }

  private localGroupId(chatId: string) {
    return chatId.startsWith(GROUP_PREFIX) ? chatId.slice(GROUP_PREFIX.length) : null
  }

  private directConversation(state: LocalState, botId: string) {
    return state.conversations.find((conversation) => conversation.kind === 'direct' && conversation.bot_id === botId) ?? null
  }

  private conversationForChat(state: LocalState, chatId: string) {
    const group = state.conversations.find((conversation) => this.groupChatId(conversation) === chatId)
    if (group) return group
    const botId = this.localBotId(chatId)
    return botId ? this.directConversation(state, botId) : null
  }

  private entriesForChat(state: LocalState, chatId: string): Entry[] {
    const conversation = this.conversationForChat(state, chatId)
    const messages = conversation ? state.messages.filter((message) => message.conversation_id === conversation.id) : []
    const byId = new Map(messages.map((message) => [message.id, message]))
    const authorName = (message: Pick<LocalMessage, 'role' | 'bot_id'>) => {
      if (message.bot_id) return state.bots.find((bot) => bot.id === message.bot_id)?.name ?? message.bot_id
      return message.role === 'user' ? '群主' : '系统'
    }
    return messages.map((message, index) => {
      const target = message.reply_to && message.reply_visible !== false
        ? byId.get(message.reply_to) ?? message.reply_preview
        : null
      const data: EntryData = {
        text: message.text,
        ...(message.role === 'user' ? { status: 'sent', clientNonce: message.clientNonce ?? this.messageClientNonces.get(message.id) } : {}),
        ...(message.role === 'bot' && message.researchRunId ? { researchRunId: message.researchRunId } : {}),
        ...(message.role === 'bot' ? { final: true, author: message.bot_id ? this.directChatId(message.bot_id) : undefined } : {}),
        ...(message.role === 'system' ? { style: 'info', sandboxRequest: message.sandboxRequest } : {}),
        ...(target && message.reply_to ? { replyTo: { id: message.reply_to, author: authorName(target), text: target.text } } : {}),
        ...(message.reactions?.length ? { reactions: message.reactions.filter((reaction) => reaction.reacted).map((reaction) => reaction.emoji) } : {}),
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
        ...(message.artifact ? { artifact: message.artifact } : {}),
        ...(message.files?.length ? { files: message.files } : {}),
      }
      return {
        id: message.id,
        botId: chatId,
        kind: message.role === 'user' ? 'user' : message.role === 'bot' ? 'agent' : 'notice',
        data,
        seq: message.sequence,
        rev: this.stamp(),
        turn: Math.max(1, index + 1),
        createdAt: new Date(message.created_at).getTime(),
        updatedAt: new Date(message.created_at).getTime(),
      }
    })
  }

  private workFor(state: LocalState, conversationId: string | null, botId: string | null): WorkTask[] {
    return state.tasks
      .filter((task) => task.conversation_id ? task.conversation_id === conversationId : !!botId && task.bot_id === botId)
      .map((task) => ({
        id: task.id,
        title: task.threadTitle ?? `${GROUP_ACTION_LABELS[task.action] ?? task.action} · ${state.bots.find((bot) => bot.id === task.bot_id)?.name ?? 'Bot'}`,
        status: taskStatus(task.status),
        activity: task.result ?? '',
        ...(task.research ? { research: task.research } : {}),
        thread: task.id,
        wait: task.status === 'waiting_device' ? { kind: 'next', ahead: 1 } : null,
        cutIn: false,
        createdAt: new Date(task.created_at).getTime(),
        startedAt: task.startedAt ? new Date(task.startedAt).getTime() : null,
        endedAt: task.status === 'pending_approval' || task.status === 'waiting_device' || task.status === 'working' ? null : new Date(task.updatedAt ?? task.created_at).getTime(),
        result: task.result ?? '',
        source: null,
        worktree: null,
        folder: null,
        ownFolder: false,
        talk: false,
        agent: null,
        talkFiles: false,
        seat: null,
        runsOn: null,
        background: [],
        pr: null,
        origin: 'user',
        dot: task.status === 'pending_approval' || task.status === 'verification_required' ? 'needsYou' : null,
        ...(task.execution === 'pc' && task.path ? {
          pc: {
            action: task.action as 'inspect' | 'summarize' | 'draft' | 'browser_snapshot' | 'browser_click' | 'browser_fill',
            path: task.path,
            target: task.target ?? null,
            deviceId: task.device_id,
            deviceName: state.devices.find((device) => device.id === task.device_id)?.name ?? task.device_id,
            status: task.status as 'pending_approval' | 'waiting_device' | 'working' | 'completed' | 'failed' | 'stopped' | 'denied' | 'verification_required',
            ...(task.cancel_requested === true ? { cancelRequested: true } : {}),
          },
        } : {}),
      }))
  }

  private botForGroup(state: LocalState, conversation: LocalConversation): Bot {
    const group = state.groups.find((item) => item.id === conversation.group_id)
    const members = (group?.member_ids ?? []).map((id) => this.directChatId(id))
    const memberActivities = (group?.member_ids ?? []).flatMap((id) => {
      const activity = state.botActivity?.[id]
      return activity?.conversationId === conversation.id ? [{ botId: this.directChatId(id), ...activity }] : []
    })
    const current = [...memberActivities].sort((a, b) => activityRank[b.state] - activityRank[a.state])[0]
    const tasks = this.workFor(state, conversation.id, null)
    return {
      id: this.groupChatId(conversation),
      kind: 'group',
      members,
      name: conversation.name,
      description: group ? `${group.member_ids.length} 个 Bot` : '群聊',
      avatarColor: 'gray',
      avatarShape: 'blob',
      backend: BACKEND_ID,
      command: null,
      loginProfile: null,
      cwd: '',
      managedWorkspace: false,
      mode: null,
      model: null,
      modelOptions: {},
      fastMode: false,
      fastModeSupport: 'unknown',
      fastModeIssue: null,
      fallbacks: [],
      selfFallbacks: false,
      threadAgent: null,
      threadFallbacks: [],
      agentStep: null,
      resting: [],
      devServers: [],
      pinned: false,
      lead: false,
      position: 0,
      hidden: false,
      plain: false,
      notify: true,
      connectors: [],
      skills: [],
      agentCommands: [],
      computer: false,
      manageTeam: false,
      capabilities: [],
      offeredToNetwork: false,
      reachableByAssistants: false,
      createdBy: null,
      sharedMemory: true,
      harnessMemory: null,
      harnessMemoryShared: false,
      compaction: 'off',
      compactionTokens: null,
      agentCompactSize: null,
      memoryRev: 0,
      autoName: true,
      createdAt: 0,
      rev: this.stamp(),
      // The composer stops only a live chat turn. Tasks have their own controls and attention dot.
      status: current ? 'working' : 'idle',
      activity: current ? activityLabel(current.state) : '',
      startedAt: current?.startedAt ?? null,
      workingMembers: memberActivities,
      workingChat: memberActivities.length ? this.groupChatId(conversation) : null,
      work: tasks,
      maxThreads: 'unlimited',
      threadWorktrees: false,
      slowNearLimit: false,
      gitRepo: false,
      projects: [],
      projectGitRepos: [],
      projectSettings: null,
      worktreeMode: null,
      sharedFolders: null,
      gitInstalled: true,
      outside: { status: 'idle', startedAt: null },
      unread: 0,
      waiting: tasks.filter((task) => task.status === 'needsYou').length,
      dot: tasks.some((task) => task.status === 'needsYou') ? 'needsYou' : null,
      lastMessage: this.latestMessage(state, this.groupChatId(conversation)),
      lastAt: 0,
    } as unknown as Bot
  }

  private botForDirect(state: LocalState, bot: LocalBot): Bot {
    const chatId = this.directChatId(bot.id)
    const conversation = this.directConversation(state, bot.id)
    const tasks = this.workFor(state, conversation?.id ?? null, bot.id)
    const activity = state.botActivity?.[bot.id]
    const currentActivity = conversation && activity?.conversationId === conversation.id ? activity : null
    const model = state.models.find((item) => item.id === bot.model_id)
    const modelLabel = model?.name ?? (bot.model_id ? bot.model_id : '未配置模型')
    const device = state.devices.find((item) => item.id === bot.device_id)
    return {
      id: chatId,
      kind: 'agent',
      members: [],
      name: bot.name,
      description: `Claude · ${modelLabel}${device ? ` · ${device.name}` : ''}`,
      avatarColor: bot.avatar_color || 'blue',
      avatarShape: bot.avatar_shape || 'blob',
      backend: BACKEND_ID,
      command: null,
      loginProfile: null,
      cwd: '',
      managedWorkspace: false,
      mode: null,
      model: modelLabel,
      modelOptions: {},
      fastMode: false,
      fastModeSupport: 'unknown',
      fastModeIssue: null,
      fallbacks: [],
      selfFallbacks: false,
      threadAgent: null,
      threadFallbacks: [],
      agentStep: null,
      resting: [],
      devServers: [],
      pinned: false,
      lead: false,
      position: 1,
      hidden: false,
      plain: false,
      notify: true,
      connectors: [],
      skills: [],
      agentCommands: [],
      computer: false,
      manageTeam: Boolean(bot.manage_team),
      capabilities: bot.capabilities ?? [],
      offeredToNetwork: false,
      reachableByAssistants: false,
      createdBy: bot.created_by ?? null,
      sharedMemory: bot.sharedMemory ?? true,
      harnessMemory: null,
      harnessMemoryShared: false,
      compaction: 'off',
      compactionTokens: null,
      agentCompactSize: null,
      memoryRev: bot.memoryRev ?? 0,
      autoName: false,
      createdAt: 0,
      rev: this.stamp(),
      status: currentActivity ? 'working' : 'idle',
      activity: currentActivity ? activityLabel(currentActivity.state) : '',
      startedAt: currentActivity?.startedAt ?? null,
      workingChat: currentActivity ? chatId : null,
      work: tasks,
      maxThreads: 'unlimited',
      threadWorktrees: false,
      slowNearLimit: false,
      gitRepo: false,
      projects: [],
      projectGitRepos: [],
      projectSettings: null,
      worktreeMode: null,
      sharedFolders: null,
      gitInstalled: true,
      outside: { status: 'idle', startedAt: null },
      unread: 0,
      waiting: tasks.filter((task) => task.status === 'needsYou').length,
      dot: tasks.some((task) => task.status === 'needsYou') ? 'needsYou' : null,
      lastMessage: this.latestMessage(state, chatId),
      lastAt: 0,
    } as unknown as Bot
  }

  private latestMessage(state: LocalState, chatId: string) {
    const entries = this.entriesForChat(state, chatId)
    return entries.at(-1)?.data.text ?? null
  }

  private botsIn(state: LocalState): Bot[] {
    const groups = state.conversations.filter((conversation) => conversation.kind === 'group').map((conversation) => this.botForGroup(state, conversation))
    const directs = state.bots.map((bot) => this.botForDirect(state, bot))
    return [...groups, ...directs]
  }

  private messageEntries(state: LocalState): Entry[] {
    const chats = [
      ...state.conversations.filter((conversation) => conversation.kind === 'group').map((conversation) => this.groupChatId(conversation)),
      ...state.bots.map((bot) => this.directChatId(bot.id)),
    ]
    return chats.flatMap((chatId) => this.entriesForChat(state, chatId))
  }

  private mergeMessages(messages: LocalMessage[]) {
    if (!this.state) return
    const map = new Map(this.state.messages.map((message) => [message.id, message]))
    for (const message of messages) map.set(message.id, message)
    this.state.messages = [...map.values()].sort((a, b) => a.sequence - b.sequence)
  }

  private emitMessages(messages: LocalMessage[]) {
    if (!this.state) return
    for (const message of messages) this.deletedMessages.delete(message.id)
    this.mergeMessages(messages)
    for (const message of messages) {
      const chatId = this.chatForMessage(this.state, message)
      if (!chatId) continue
      const entry = this.entriesForChat(this.state, chatId).find((item) => item.id === message.id)
      if (entry) this.emit({ type: 'entry', rev: entry.rev, entry })
    }
  }

  private chatForMessage(state: LocalMetadata, message: Pick<LocalMessage, 'conversation_id'>) {
    const conversation = state.conversations.find((item) => item.id === message.conversation_id)
    if (!conversation) return null
    if (conversation.kind === 'group') return this.groupChatId(conversation)
    return conversation.bot_id ? this.directChatId(conversation.bot_id) : null
  }

  private threadMessageEntry(taskId: string, botId: string | null, message: LocalThreadMessage, index = 0): Entry {
    const author = botId ? this.directChatId(botId) : undefined
    const data: EntryData = message.role === 'user'
      ? { text: message.text, status: 'sent', ...(message.clientNonce ? { clientNonce: message.clientNonce } : {}) }
      : message.role === 'assistant'
        ? { text: message.text, final: true, author, researchRunId: message.researchRunId }
        : { text: message.text, style: message.sandboxEvent ? 'info' : 'error', sandboxRequest: message.sandboxRequest }
    return {
      id: message.id,
      botId: taskId,
      kind: message.role === 'user' ? 'user' : message.role === 'assistant' ? 'agent' : 'notice',
      data: {
        ...data,
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
        ...(message.artifact ? { artifact: message.artifact } : {}),
        ...(message.files?.length ? { files: message.files } : {}),
      },
      seq: index + 1,
      rev: this.stamp(),
      turn: 1,
      createdAt: new Date(message.createdAt).getTime(),
      updatedAt: new Date(message.createdAt).getTime(),
    }
  }

  private threadEntries(task: LocalTask): Entry[] {
    const messages = task.threadMessages ?? []
    if (messages.length) return messages.map((message, index) => this.threadMessageEntry(task.id, task.bot_id, message, index))
    const source = task.message_id ? this.state?.messages.find((item) => item.id === task.message_id) : null
    const stamp = new Date(task.created_at).getTime()
    const author = task.bot_id ? this.directChatId(task.bot_id) : undefined
    const entries: Entry[] = []
    if (source) entries.push({
      id: `${task.id}-source`, botId: task.id, kind: 'user', data: { text: source.text, status: 'sent' },
      seq: 1, rev: this.stamp(), turn: 1, createdAt: new Date(source.created_at).getTime(), updatedAt: new Date(source.created_at).getTime(),
    })
    entries.push({
      id: `${task.id}-result`, botId: task.id, kind: 'agent',
      data: { text: task.result ?? `${GROUP_ACTION_LABELS[task.action] ?? task.action}正在处理。`, final: true, author },
      seq: entries.length + 1, rev: this.stamp(), turn: 1, createdAt: stamp, updatedAt: stamp,
    })
    return entries
  }

  private requestPendingGrants(state: LocalState) {
    if (state.votingIndex) publishVotingIndex(state.votingIndex)
    publishSandboxRequests(state.sandboxPending ?? [], JSON.stringify([
      state.bots.map((bot) => [bot.id, bot.name, bot.sandbox_generation, bot.sandbox_revision]),
      state.models?.map((model) => [model.id, model.name]),
    ]))
    for (const request of state.moduleApprovalRequests ?? []) {
      if (request.status !== 'pending' || this.requestedGrantRequests.has(request.id)) continue
      this.requestedGrantRequests.add(request.id)
      requestModuleGrant({ module: request.module, origin: request.origin, requestId: request.id })
    }
  }

  private async initial(onData: (line: string) => void) {
    const state = await this.loadState()
    const bots = this.botsIn(state)
    const entries = this.messageEntries(state)
    const hello = { ...this.hello(0), catchUp: bots.length + entries.length }
    onData(JSON.stringify(hello))
    for (const bot of bots) onData(JSON.stringify({ type: 'bot', rev: bot.rev, bot }))
    for (const entry of entries) onData(JSON.stringify({ type: 'entry', rev: entry.rev, entry }))
    this.requestPendingGrants(state)
    const firstGroup = state.conversations.find((conversation) => conversation.kind === 'group')
    if (window.codync && firstGroup) window.codync.debugOpen = firstGroup.name
  }

  private async catchUp() {
    let hasMore: boolean
    do {
      const previous = this.state ?? await this.loadState()
      const query = new URLSearchParams({ after: String(this.cursor), state_version: this.stateVersion })
      const incoming = await this.request<LocalSync>(`/sync?${query}`)
      const state = incoming.state ? { ...incoming.state, messages: previous.messages } : previous
      this.state = latestPrototypeState = state

      if (incoming.deleted?.length) {
        const ids = new Set(incoming.deleted.map((message) => message.id))
        for (const id of ids) this.deletedMessages.add(id)
        const byChat = new Map<string, string[]>()
        for (const message of incoming.deleted) {
          const chatId = this.chatForMessage(previous, message) ?? this.chatForMessage(state, message)
          if (chatId) byChat.set(chatId, [...(byChat.get(chatId) ?? []), message.id])
        }
        state.messages = state.messages.filter((message) => !ids.has(message.id))
        for (const [botId, removed] of byChat) this.emit({ type: 'entriesDeleted', botId, ids: removed, rev: this.stamp() })
      }

      if (incoming.state) {
        for (const [workflowId, update] of Object.entries(state.workflowActivity ?? {})) {
          const prev = previous.workflowActivity?.[workflowId]
          if (prev?.runId === update.runId && prev.stepId === update.stepId && prev.status === update.status
            && prev.review?.runId === update.review?.runId && prev.review?.phase === update.review?.phase) continue
          this.emit({ type: 'workflow', change: 'run', workflowId, runId: update.runId })
        }
        const botIds = new Set(state.bots.map((bot) => bot.id))
        const groupIds = new Set(state.conversations.map((conversation) => conversation.id))
        const removedBots = previous.bots.filter((bot) => !botIds.has(bot.id)).map((bot) => this.directChatId(bot.id))
        const removedGroups = previous.conversations.filter((conversation) => conversation.kind === 'group' && !groupIds.has(conversation.id))
        for (const id of [...removedBots, ...removedGroups.map((conversation) => this.groupChatId(conversation))]) {
          this.emit({ type: 'bot', bot: { id, deleted: true, rev: this.stamp() } })
        }
        const taskIds = new Set(state.tasks.map((task) => task.id))
        // Resolving a file request edits a notice in place, even when no new message was appended.
        const oldTasks = new Map(previous.tasks.map((task) => [task.id, task]))
        for (const task of state.tasks) {
          const offset = this.threadOffsets.get(task.id)
          const next = task.sandboxNotice
          const before = oldTasks.get(task.id)?.sandboxNotice
          if (next && offset !== undefined && next.index < offset &&
              (next.index !== before?.index || next.text !== before.text)) this.threadOffsets.set(task.id, next.index)
        }
        for (const task of previous.tasks) {
          if (!taskIds.has(task.id)) this.threadOffsets.delete(task.id)
        }
        this.stateVersion = incoming.state_version ?? this.stateVersion
        this.requestPendingGrants(state)
      }

      const visible = incoming.messages?.filter((message) => message.sequence >= (this.historyFloors.get(message.conversation_id) ?? 0))
      if (visible?.length) this.emitMessages(visible)
      if (incoming.state || visible?.length || incoming.deleted?.length) {
        for (const bot of this.botsIn(state)) this.emit({ type: 'bot', rev: bot.rev, bot })
      }
      this.cursor = incoming.cursor
      hasMore = incoming.has_more
    } while (hasMore)

    const tasks = new Map(this.state!.tasks.map((task) => [task.id, task]))
    await Promise.allSettled([...this.threadOffsets].map(async ([id, offset]) => {
      const task = tasks.get(id)
      if (!task || offset >= (task.threadMessageCount ?? 0)) return
      const { messages } = await this.request<{ messages: LocalThreadMessage[] }>(`/threads/${encodeURIComponent(id)}/updates?after=${offset}`)
      this.threadOffsets.set(id, Math.max(this.threadOffsets.get(id) ?? 0, offset + messages.length))
      for (const [index, message] of messages.entries()) {
        this.emit({ type: 'threadEntry', thread: id, entry: this.threadMessageEntry(id, task.bot_id, message, offset + index) })
      }
    }))
  }

  private syncNow() {
    this.syncing ??= this.catchUp().finally(() => { this.syncing = null })
    return this.syncing
  }

  private async refreshState() {
    if (this.syncing) await this.syncing.catch(() => {})
    await this.syncNow()
    return this.state!
  }

  subscribe(_since: number, onData: (line: string) => void) {
    const listener = (line: string) => onData(line)
    this.listeners.add(listener)
    if (!this.poll) {
      const poll = () => {
        if (!this.listeners.size) return
        if (!this.initialized) {
          this.initializing ??= this.initial((line) => {
            for (const subscribed of this.listeners) subscribed(line)
          }).then(() => { this.initialized = true })
            .catch((error) => console.warn('prototype bootstrap failed', error))
            .finally(() => { this.initializing = null })
          return
        }
        if (this.syncing) return
        void this.syncNow().catch((error) => console.warn('prototype poll failed', error))
      }
      setTimeout(poll, 0)
      this.poll = setInterval(poll, 1200)
    }
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size && this.poll) {
        clearInterval(this.poll)
        this.poll = null
      }
    }
  }

  async call(method: string, b: Record<string, unknown>): Promise<unknown> {
    const str = (key: string) => typeof b[key] === 'string' ? b[key] as string : ''
    const state = this.state ?? await this.loadState()
    switch (method) {
      case 'hello':
        return this.hello()
      case 'memory':
      case 'memoryFile':
      case 'library':
      case 'readArtifact':
      case 'renameArtifact':
      case 'readFile':
      case 'botTerminal':
      case 'botTerminalClose':
      case 'termInput':
      case 'termResize':
      case 'termClose':
        return this.request(`/details/${method}`, 'POST', b)
      case 'history': {
        const botId = str('botId')
        const conversation = this.conversationForChat(state, botId)
        if (!conversation) return { entries: [] }
        const before = Number.isSafeInteger(b.beforeSeq) ? String(b.beforeSeq) : String(Number.MAX_SAFE_INTEGER)
        const limit = typeof b.limit === 'number' && Number.isSafeInteger(b.limit) ? Math.min(200, Math.max(1, b.limit)) : 100
        const page = await this.request<{ messages: LocalMessage[] }>(`/conversations/${encodeURIComponent(conversation.id)}/messages?before=${before}&limit=${limit}`)
        const currentIds = new Set(this.state!.messages.map((message) => message.id))
        const older = page.messages.filter((message) => !currentIds.has(message.id) && !this.deletedMessages.has(message.id))
        if (older.length) {
          this.mergeMessages(older)
          this.historyFloors.set(conversation.id, Math.min(this.historyFloors.get(conversation.id) ?? Infinity, older[0]!.sequence))
        }
        const ids = new Set(page.messages.map((message) => message.id))
        return { entries: this.entriesForChat(this.state!, botId).filter((entry) => ids.has(entry.id)) }
      }
      case 'threadEntries': {
        const id = str('threadId')
        const task = state.tasks.find((item) => item.id === id)
        if (task && task.action !== 'thread') return { entries: this.threadEntries(task) }
        try {
          const { thread } = await this.request<{ thread: LocalTask }>(`/threads/${encodeURIComponent(id)}`)
          this.threadOffsets.set(id, Math.max(this.threadOffsets.get(id) ?? 0, thread.threadMessages?.length ?? 0))
          return { entries: this.threadEntries(thread) }
        } catch (error) {
          if (error instanceof LocalApiError && error.status === 404) return { entries: [] }
          throw error
        }
      }
      case 'startThread': {
        const botId = str('botId')
        const result = await this.request<{ botId: string | null; taskId: string }>('/threads', 'POST', {
          ...(botId ? { bot_id: botId } : {}),
          title: str('title') || undefined,
          text: str('text'),
          ...(Array.isArray(b.attachments) ? { attachments: b.attachments } : {}),
        })
        return { botId: result.botId ? this.directChatId(result.botId) : '', taskId: result.taskId }
      }
      case 'cancelSend': {
        const clientNonce = str('clientNonce')
        if (!clientNonce) throw new LocalApiError(400, '缺少本地发送编号')
        const threadId = str('taskId')
        if (threadId) {
          return this.request(`/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(clientNonce)}/cancel-send`, 'POST', {})
        }
        let conversation = this.conversationForChat(state, str('botId'))
        if (!conversation) {
          const botId = this.localBotId(str('botId'))
          if (!botId) throw new LocalApiError(404, '找不到对应会话')
          conversation = await this.request<LocalConversation>(`/bots/${encodeURIComponent(botId)}/direct`, 'POST', {})
          if (!this.state!.conversations.some((item) => item.id === conversation?.id)) this.state!.conversations.push(conversation)
        }
        return this.request(`/conversations/${encodeURIComponent(conversation.id)}/messages/${encodeURIComponent(clientNonce)}/cancel-send`, 'POST', {})
      }
      case 'send': {
        const threadId = str('taskId')
        if (threadId) {
          const result = await this.request<{ entry: LocalThreadMessage }>(`/threads/${encodeURIComponent(threadId)}/messages`, 'POST', {
            text: str('text'),
            ...(str('clientNonce') ? { client_nonce: str('clientNonce') } : {}),
            ...(Array.isArray(b.attachments) ? { attachments: b.attachments } : {}),
          })
          const thread = state.tasks.find((item) => item.id === threadId)
          return { entry: this.threadMessageEntry(threadId, thread?.bot_id ?? null, result.entry) }
        }
        const chatId = str('botId')
        let conversation = this.conversationForChat(state, chatId)
        if (!conversation) {
          const botId = this.localBotId(chatId)
          if (!botId) throw new Error('找不到对应会话')
          conversation = await this.request<LocalConversation>(`/bots/${encodeURIComponent(botId)}/direct`, 'POST', {})
          if (!this.state!.conversations.some((item) => item.id === conversation?.id)) this.state!.conversations.push(conversation)
        }
        const members = conversation.kind === 'direct'
          ? [conversation.bot_id].filter((id): id is string => Boolean(id))
          : state.groups.find((group) => group.id === conversation.group_id)?.member_ids ?? []
        const mentioned = members.filter((id) => {
          const name = state.bots.find((bot) => bot.id === id)?.name
          return name ? str('text').includes(`@${name}`) : false
        })
        const explicit = Array.isArray(b.botIds)
          ? b.botIds.flatMap((id) => {
              if (typeof id !== 'string') return []
              const local = this.localBotId(id) ?? id
              return members.includes(local) ? [local] : []
            })
          : []
        const addressed = explicit.length ? explicit : mentioned
        const payload = {
          text: str('text'),
          message_id: str('clientNonce') || undefined,
          reply_to: b.replyTo ? str('replyTo') : null,
          ...(Array.isArray(b.attachments) ? { attachments: b.attachments } : {}),
          // Every group bot gets a turn to decide; @ narrows the round to the bots named.
          invoke_bots: conversation.kind === 'direct' || members.length > 0,
          ...(conversation.kind === 'group' && b.discussion === true ? { discussion: true } : {}),
          ...(conversation.kind === 'group' && addressed.length ? { bot_ids: addressed } : {}),
        }
        const result = await this.request<{ message: LocalMessage; replies: LocalMessage[] }>(`/conversations/${encodeURIComponent(conversation.id)}/messages`, 'POST', payload)
        if (payload.message_id) this.messageClientNonces.set(result.message.id, payload.message_id)
        this.emitMessages([result.message, ...result.replies])
        const entry = this.entriesForChat(this.state!, chatId).find((item) => item.id === result.message.id)
        if (!entry) throw new Error('消息未写入')
        return { entry }
      }
      case 'stop': {
        const conversation = this.conversationForChat(state, str('botId'))
        if (!conversation) return { stopped: [] }
        const member = str('memberId')
        const memberId = member ? this.localBotId(member) ?? member : ''
        return this.request(`/conversations/${encodeURIComponent(conversation.id)}/stop`, 'POST', memberId ? { bot_id: memberId } : {})
      }
      case 'clearBotMemory': {
        const requestedBot = str('botId')
        const botId = this.localBotId(requestedBot) ?? requestedBot
        const result = await this.request<{ threadIds: string[] }>(`/bots/${encodeURIComponent(botId)}/memory/clear`, 'POST', {
          confirmed: b.confirmed === true,
        })
        const next = await this.refreshState()
        const chatId = this.directChatId(botId)
        const own = this.botsIn(next).find((item) => item.id === chatId)
        if (own) this.emit({ type: 'bot', rev: own.rev, bot: own })
        this.emit({ type: 'memoryCleared', botId: chatId, threadIds: result.threadIds, rev: this.stamp() })
        return result
      }
      case 'stopWork': {
        const taskId = str('taskId')
        if (taskId) {
          const pcTask = this.state?.tasks.find((task) => task.id === taskId && task.execution === 'pc')
          await this.request(pcTask ? `/tasks/${encodeURIComponent(taskId)}/stop` : `/threads/${encodeURIComponent(taskId)}/stop`, 'POST', {})
        }
        return {}
      }
      case 'react': {
        const entryId = str('entryId')
        const message = this.state?.messages.find((item) => item.id === entryId)
        if (!message) throw new Error('找不到消息')
        const emoji = str('emoji')
        const reacted = !(message.reactions ?? []).some((reaction) => reaction.emoji === emoji && reaction.reacted)
        const result = await this.request<{ reactions: LocalReaction[] }>(`/messages/${encodeURIComponent(entryId)}/reactions`, 'PATCH', { emoji, reacted })
        this.emitMessages([{ ...message, reactions: result.reactions }])
        return {}
      }
      case 'markRead':
      case 'setLead':
      case 'reorderBots':
      case 'setProjectSettings':
      case 'track':
      case 'setAnalytics':
      case 'setAutoResend':
      case 'setBotThreadStatus':
      case 'setThreadKeepDays':
        return {}
      case 'accessRequests':
      case 'pairingRequests':
        return { requests: [] }
      case 'cloudStatus':
        return { enabled: false }
      case 'usage':
        return { providers: [] }
      case 'routines':
        return { routines: [], runs: [] }
      case 'agentGear':
        return { skills: [], connectors: [], rules: [], plugins: [] }
      case 'skills':
      case 'connectors':
      case 'marketSkills':
      case 'marketConnectors':
      case 'credentialLogins':
      case 'composioToolkits':
        return { items: [] }
      case 'devices':
        return { devices: [] }
      case 'voiceStatus':
        return { providers: [] }
      case 'composioStatus':
        return { configured: false, keyUrl: '' }
      case 'credentialStatus':
        return { provider: '', onePasswordConnected: false }
      case 'olderThreads':
        return { threads: [], more: false }
      case 'models':
        return { models: state.models.map((model) => ({
          id: model.id,
          name: model.name,
          description: model.base_url ?? '',
        })) }
      case 'agentModels':
        return {
          models: state.models.map((model) => ({
            id: model.id,
            name: model.name,
            description: model.demo ? '内置演示模型' : `${model.base_url ?? ''} · ${model.model ?? ''}`,
          })),
          currentModelId: state.models[0]?.id ?? null,
        }
      case 'upload': {
        const uploadId = str('uploadId')
        await this.request(`/uploads/${encodeURIComponent(uploadId)}`, 'POST', {
          botId: str('botId'),
          ...(str('taskId') ? { taskId: str('taskId') } : {}),
          uploadId,
          name: str('name'),
          data: str('data'),
          offset: Number(b.offset ?? 0),
          done: b.done === true,
        })
        return {}
      }
      case 'readUpload':
        return this.request(`/uploads/${encodeURIComponent(str('uploadId'))}/read`, 'POST', {
          botId: str('botId'),
          offset: Number(b.offset ?? 0),
        })
      case 'sandboxOverview':
        return this.request('/sandbox')
      case 'sandboxPreview':
        return this.request(`/sandbox/requests/${encodeURIComponent(str('id'))}`)
      case 'sandboxDecide': {
        const result = await this.request(`/sandbox/requests/${encodeURIComponent(str('id'))}/decision`, 'POST', {
          digest: str('digest'), approved: b.approved,
        })
        void this.refreshState().catch(() => {}) // The regular sync also retries if the connection drops.
        return result
      }
      case 'sandboxAccess':
      case 'sandboxReviewers':
      case 'sandboxFile': {
        const id = str('botId')
        if (!state.bots.some((bot) => bot.id === id)) throw new Error('找不到 Bot')
        const path = `/bots/${encodeURIComponent(id)}`
        if (method === 'sandboxAccess') {
          return this.request(path, 'PATCH', { sandbox_access: str('access') })
        }
        if (method === 'sandboxReviewers') {
          return this.request(path, 'PATCH', { sandbox_reviewers: b.reviewers })
        }
        return this.request(`/sandbox/files/${encodeURIComponent(id)}`, 'POST', b.operation as Record<string, unknown>)
      }
      case 'listModels':
        return this.request('/models')
      case 'groupSummarySettings':
        return this.request('/settings/group-summary')
      case 'updateGroupSummarySettings': {
        const payload: Record<string, unknown> = {}
        for (const key of ['enabled', 'model_id', 'recent_rounds', 'batch_rounds']) {
          if (key in b) payload[key] = b[key]
        }
        return this.request('/settings/group-summary', 'PATCH', payload)
      }
      case 'createModel':
        return this.request('/models', 'POST', {
          name: str('name'),
          base_url: str('base_url'),
          model: str('model'),
          ...(typeof b.api_key === 'string' && b.api_key ? { api_key: b.api_key } : {}),
          ...(typeof b.api_key_env === 'string' && b.api_key_env ? { api_key_env: b.api_key_env } : {}),
        })
      case 'updateModel':
        return this.request(`/models/${encodeURIComponent(str('id'))}`, 'PATCH', {
          name: str('name'),
          base_url: str('base_url'),
          model: str('model'),
          ...(typeof b.api_key === 'string' && b.api_key ? { api_key: b.api_key } : {}),
          ...(typeof b.api_key_env === 'string' ? { api_key_env: b.api_key_env } : {}),
        })
      case 'deleteModel':
        return this.request(`/models/${encodeURIComponent(str('id'))}`, 'DELETE')
      case 'discoverModels':
        return this.request('/models/discover', 'POST', {
          ...(typeof b.id === 'string' && b.id ? { id: b.id } : {}),
          base_url: str('base_url'),
          ...(typeof b.api_key === 'string' && b.api_key ? { api_key: b.api_key } : {}),
          ...(typeof b.api_key_env === 'string' ? { api_key_env: b.api_key_env } : {}),
        })
      case 'testModel':
        return this.request(`/models/${encodeURIComponent(str('id'))}/test`, 'POST', {})
      case 'createBot': {
        const kind = str('kind')
        if (kind === 'group') {
          const group = await this.request<LocalGroup>('/groups', 'POST', { name: str('name') || '新群聊' })
          const members = Array.isArray(b.members) ? b.members.filter((id): id is string => typeof id === 'string').map((id) => this.localBotId(id)).filter((id): id is string => Boolean(id)) : []
          for (const botId of members) await this.request(`/groups/${encodeURIComponent(group.id)}/members`, 'POST', { bot_id: botId })
          const next = await this.refreshState()
          return { bot: this.botForGroup(next, next.conversations.find((conversation) => conversation.group_id === group.id)!) }
        }
        const created = await this.request<LocalBot>('/bots', 'POST', {
          name: str('name') || 'Bot',
          kind: 'permanent',
          approval_mode: 'ask',
          ...(typeof b.avatarColor === 'string' ? { avatar_color: b.avatarColor } : {}),
          ...(typeof b.avatarShape === 'string' ? { avatar_shape: b.avatarShape } : {}),
        })
        const next = await this.refreshState()
        return { bot: this.botForDirect(next, next.bots.find((bot) => bot.id === created.id) ?? created) }
      }
      case 'updateBot': {
        const displayId = str('id')
        const groupId = this.localGroupId(displayId)
        if (groupId) {
          const group = state.groups.find((item) => item.id === groupId)
          if (!group) throw new Error('找不到群聊')
          const members = Array.isArray(b.members)
            ? b.members.filter((id): id is string => typeof id === 'string').map((id) => this.localBotId(id)).filter((id): id is string => Boolean(id))
            : group.member_ids
          await this.request(`/groups/${encodeURIComponent(groupId)}`, 'PATCH', {
            ...(typeof b.name === 'string' ? { name: b.name } : {}),
            member_ids: members,
          })
          const next = await this.refreshState()
          return { bot: this.botForGroup(next, next.conversations.find((conversation) => conversation.group_id === groupId)!) }
        }
        const botId = this.localBotId(displayId)
        if (!botId) throw new Error('找不到 Bot')
        const current = state.bots.find((bot) => bot.id === botId)
        if (!current) throw new Error('找不到 Bot')
        const requestedModelId = typeof b.model_id === 'string'
          ? b.model_id
          : typeof b.model === 'string'
            ? state.models.find((model) => model.id === b.model || model.name === b.model)?.id
            : undefined
        const updated = await this.request<LocalBot>(`/bots/${encodeURIComponent(botId)}`, 'PATCH', {
          ...(typeof b.name === 'string' ? { name: b.name } : {}),
          ...(requestedModelId ? { model_id: requestedModelId } : {}),
          ...(typeof b.avatarColor === 'string' ? { avatar_color: b.avatarColor } : {}),
          ...(typeof b.avatarShape === 'string' ? { avatar_shape: b.avatarShape } : {}),
          ...('device_id' in b ? { device_id: b.device_id || null } : {}),
          ...(typeof b.approval_mode === 'string' ? { approval_mode: b.approval_mode } : {}),
          ...(typeof b.research_enabled === 'boolean' ? { research_enabled: b.research_enabled } : {}),
          ...(typeof b.workflows_enabled === 'boolean' ? { workflows_enabled: b.workflows_enabled } : {}),
          ...(typeof b.sharedMemory === 'boolean' ? { shared_memory: b.sharedMemory } : {}),
          ...(typeof b.manageTeam === 'boolean' ? { manage_team: b.manageTeam } : {}),
        })
        const next = await this.refreshState()
        return { bot: this.botForDirect(next, next.bots.find((item) => item.id === botId) ?? updated) }
      }
      case 'prototypeState':
        return { bots: state.bots, models: state.models, devices: state.devices }
      case 'updateDevice':
        return this.request(`/devices/${encodeURIComponent(str('id'))}`, 'PATCH', { online: b.online === true })
      case 'createTask': {
        let conversationId = str('conversationId')
        const localBotId = str('botId')
        if (!conversationId) {
          const direct = await this.request<LocalConversation>(`/bots/${encodeURIComponent(localBotId)}/direct`, 'POST', {})
          conversationId = direct.id
        }
        return this.request('/tasks', 'POST', {
          conversation_id: conversationId,
          bot_id: localBotId,
          action: str('action'),
          message_id: b.messageId ? str('messageId') : null,
        })
      }
      case 'dropWork':
        return this.request(`/tasks/${encodeURIComponent(str('taskId'))}`, 'DELETE')
      case 'taskDetail':
        return this.request(`/tasks/${encodeURIComponent(str('taskId'))}`)
      case 'stopTask':
        return this.request(`/tasks/${encodeURIComponent(str('taskId'))}/stop`, 'POST', {})
      case 'decideTask':
        return this.request(`/tasks/${encodeURIComponent(str('taskId'))}/decision`, 'POST', { approved: b.approved === true })
      case 'promoteBot': {
        const promoted = await this.request(`/bots/${encodeURIComponent(str('botId'))}/promote`, 'POST', {})
        await this.refreshState()
        return promoted
      }
      case 'deleteBot': {
        const displayId = str('botId')
        const groupId = this.localGroupId(displayId)
        if (groupId) await this.request(`/groups/${encodeURIComponent(groupId)}`, 'DELETE')
        else {
          const botId = this.localBotId(displayId)
          if (!botId) throw new Error('找不到 Bot')
          await this.request(`/bots/${encodeURIComponent(botId)}`, 'DELETE')
        }
        return {}
      }
      case 'workflows':
        return this.request('/workflows')
      case 'pluginCatalog':
        return this.request('/plugins')
      case 'refreshPlugins':
        return this.request('/plugins/refresh', 'POST', {})
      case 'installPlugin':
        return this.request('/plugins/install', 'POST', b)
      case 'configurePlugin':
        return this.request('/plugins/configure', 'POST', b)
      case 'paths':
        return this.request('/paths')
      case 'savePath':
        return this.request('/paths', 'POST', b)
      case 'deletePath':
        return this.request(`/paths/${encodeURIComponent(str('id'))}`, 'DELETE')
      case 'preflightPath':
      case 'startPathRun': {
        const { id, ...payload } = b
        return this.request(`/paths/${encodeURIComponent(String(id))}/${method === 'preflightPath' ? 'preflight' : 'runs'}`, 'POST', payload)
      }
      case 'pathRuns':
        return this.request(`/paths/${encodeURIComponent(str('id'))}/runs`)
      case 'pathRun':
        return this.request(`/path-runs/${encodeURIComponent(str('id'))}`)
      case 'pathRunAction':
        return this.request(`/path-runs/${encodeURIComponent(str('id'))}/${encodeURIComponent(str('action'))}`, 'POST', b.payload ?? {})
      case 'workflow':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}`)
      case 'createWorkflow':
        return this.request('/workflows', 'POST', { title: str('title'), graph: b.graph })
      case 'renameWorkflow':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}`, 'PATCH', { title: str('title') })
      case 'setWorkflowEnabled':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}`, 'PATCH', { enabled: b.enabled === true })
      case 'saveWorkflowGraph':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}`, 'PATCH', { baseRevision: b.baseRevision, graph: b.graph })
      case 'deleteWorkflow':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}`, 'DELETE')
      case 'votingPermissions': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/voting-permissions`)
      }
      case 'decideVotingPermission': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/voting-permissions/requests/${encodeURIComponent(str('requestId'))}/decision`, 'POST', {
          approved: b.approved === true,
        })
      }
      case 'revokeVotingPermission': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        const botId = this.localBotId(str('botId')) ?? str('botId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/voting-permissions/${encodeURIComponent(botId)}`, 'DELETE')
      }
      case 'votingSessions': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/voting-sessions`)
      }
      case 'createVotingSession': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        const botIds = (Array.isArray(b.botIds) ? b.botIds : []).flatMap((id) => {
          const local = this.localBotId(String(id))
          return local ? [local] : []
        })
        return this.request(`/groups/${encodeURIComponent(groupId)}/voting-sessions`, 'POST', {
          topic: str('topic'),
          bot_ids: botIds,
          ...(typeof b.phaseSeconds === 'number' ? { phase_seconds: b.phaseSeconds } : {}),
        })
      }
      case 'votingSession': {
        const query = typeof b.after === 'number' ? `?after=${b.after}` : ''
        // A live read waits at most ten seconds on the server. Let a stalled connection recover too.
        return this.request(`/voting-sessions/${encodeURIComponent(str('sessionId'))}${query}`, 'GET', undefined, AbortSignal.timeout(15_000))
      }
      case 'pendingVotingSessions':
        return this.request('/voting-sessions/pending')
      case 'stopVotingSession':
        return this.request(`/voting-sessions/${encodeURIComponent(str('sessionId'))}/stop`, 'POST', {})
      case 'exportVotingSession':
        return this.request(`/voting-sessions/${encodeURIComponent(str('sessionId'))}/export`)
      case 'decideVotingReport':
        return this.request(`/voting-sessions/${encodeURIComponent(str('sessionId'))}/reports/${encodeURIComponent(str('reportId'))}/decision`, 'POST', {
          violation: b.violation === true,
          ...(typeof b.reason === 'string' && b.reason.trim() ? { reason: b.reason.trim() } : {}),
        })
      case 'groupProposal': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/proposal`)
      }
      case 'groupProposals': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/proposals`)
      }
      case 'createGroupProposal': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        const writer = str('writer_id') || str('writerId')
        const memberIds = (Array.isArray(b.member_ids) ? b.member_ids : Array.isArray(b.memberIds) ? b.memberIds : [])
          .filter((id): id is string => typeof id === 'string')
        return this.request(`/groups/${encodeURIComponent(groupId)}/proposal`, 'POST', {
          title: str('title'),
          goal: str('goal'),
          constraints: typeof b.constraints === 'string' ? b.constraints : '',
          writer_id: writer,
          member_ids: memberIds,
          include_owner: b.include_owner === true,
          phase_seconds: typeof b.phase_seconds === 'number' ? b.phase_seconds : 120,
          draft_paragraphs: typeof b.draft_paragraphs === 'number' ? b.draft_paragraphs : 3,
        })
      }
      case 'proposalSnapshot': {
        const query = typeof b.after === 'number' && Number.isInteger(b.after) ? `?after=${b.after}` : ''
        return this.request(`/proposals/${encodeURIComponent(str('proposalId'))}${query}`)
      }
      case 'proposalAction': {
        const payload = b.payload && typeof b.payload === 'object' && !Array.isArray(b.payload)
          ? b.payload as Record<string, unknown>
          : {}
        return this.request(`/proposals/${encodeURIComponent(str('proposalId'))}/actions`, 'POST', payload)
      }
      case 'groupContextItems': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/context/items`)
      }
      case 'confirmGroupContext': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        return this.request(`/groups/${encodeURIComponent(groupId)}/context/items`, 'POST', {
          kind: str('kind'),
          source_message_id: str('source_message_id') || str('sourceMessageId'),
          ...(typeof b.text === 'string' && b.text ? { text: b.text } : {}),
          ...(typeof b.replaces_id === 'string' && b.replaces_id ? { replaces_id: b.replaces_id } : {}),
        })
      }
      case 'revokeGroupContext': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        const itemId = str('itemId') || str('item_id')
        return this.request(`/groups/${encodeURIComponent(groupId)}/context/items/${encodeURIComponent(itemId)}`, 'DELETE')
      }
      case 'groupContextSource': {
        const groupId = this.localGroupId(str('groupId')) ?? str('groupId')
        const messageId = str('messageId') || str('message_id')
        return this.request(`/groups/${encodeURIComponent(groupId)}/context/sources/${encodeURIComponent(messageId)}`)
      }
      case 'startResearchRun': {
        const { result } = await this.request<{ result: { runId: string } }>(
          `/bots/${encodeURIComponent(str('owner'))}/agent-tools`, 'POST', {
            tool: 'research_start',
            arguments: {
              workflow_id: str('id'), revision: b.revision, goal: str('title'), input: str('input'),
              plan: ['执行所选工作流', '核对材料和结果'], acceptance: str('acceptance'), request_id: str('requestId'),
            },
          })
        return this.request(`/workflow-runs/${encodeURIComponent(result.runId)}`)
      }
      case 'startWorkflowRun': {
        const path = `/workflows/${encodeURIComponent(str('id'))}/runs`
        const requestId = str('requestId')
        try {
          const response = await this.request<{ run: { id: string; requestId: string } }>(path, 'POST', {
            requestId, revision: b.revision, ...(b.fromNodeId ? { fromNodeId: b.fromNodeId } : {}),
          })
          if (!response.run?.id || response.run.requestId !== requestId) throw new Error('未收到本次运行记录')
          return response
        } catch (error) {
          if (error instanceof LocalApiError && error.status < 500) throw error
          // Recover a lost acknowledgment by reading the native history, never by starting another run.
          const recent = await this.request<{ runs: { id: string; requestId: string }[] }>(path + '?limit=20').catch(() => null)
          const saved = recent?.runs?.find((run) => run.requestId === requestId)
          if (!saved?.id) throw error
          return this.request(`/workflow-runs/${encodeURIComponent(saved.id)}`)
        }
      }
      case 'workflowRuns': {
        const query = new URLSearchParams({ limit: String(b.limit ?? 20) })
        const before = b.before as { startedAt: number; id: string } | undefined
        if (before) {
          query.set('beforeStartedAt', String(before.startedAt))
          query.set('beforeId', before.id)
        }
        return this.request(`/workflows/${encodeURIComponent(str('id'))}/runs?${query}`)
      }
      case 'workflowRun':
        return this.request(`/workflow-runs/${encodeURIComponent(str('runId'))}`)
      case 'retryResearchReview':
        return this.request(`/workflow-runs/${encodeURIComponent(str('runId'))}/retry-review`, 'POST', { attempt: b.attempt })
      case 'stopWorkflowRun':
        return this.request(`/workflow-runs/${encodeURIComponent(str('runId'))}/stop`, 'POST', {})
      case 'decideWorkflowStep':
        return this.request(`/workflow-steps/${encodeURIComponent(str('stepId'))}/decision`, 'POST', { approved: b.approved === true })
      case 'retryWorkflowStep':
        return this.request(`/workflow-steps/${encodeURIComponent(str('stepId'))}/retry`, 'POST', {})
      case 'stopWorkflowStep':
        return this.request(`/workflow-steps/${encodeURIComponent(str('stepId'))}/stop`, 'POST', {})
      case 'workflowStep':
        return this.request(`/workflow-steps/${encodeURIComponent(str('stepId'))}`)
      case 'workflowVersions':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}/versions`)
      case 'workflowVersion':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}/versions/${encodeURIComponent(str('versionId'))}`)
      case 'restoreWorkflowVersion':
        return this.request(`/workflows/${encodeURIComponent(str('id'))}/versions/${encodeURIComponent(str('versionId'))}/restore`, 'POST', {
          baseRevision: b.baseRevision,
        })
      default:
        throw new Error(`本地原型暂未实现 ${method}`)
    }
  }
}
