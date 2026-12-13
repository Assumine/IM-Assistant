import assert from 'node:assert/strict'
import ts from 'typescript'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import type { HostAlert } from '@shared/alerts'
import type { HostEvent, HostTransport } from '../client/host-client'

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@shared/')) return nextResolve(new URL(`../../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
  if (specifier.startsWith('.') && context.parentURL && !/\.[a-z]+$/.test(specifier)) {
    const url = new URL(`${specifier}.ts`, context.parentURL)
    if (existsSync(url)) return nextResolve(url.href, context)
  }
  return nextResolve(specifier, context)
}, load(url, context, nextLoad) {
  if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText }
  return nextLoad(url, context)
} })

// The window's storage, empty: no cached mirror to load.
const storage = new Map<string, string>()
Object.assign(globalThis, {
  localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) },
})

const { BotSync } = await import('./bot-sync.ts')
const { HostClient, parseEvent } = await import('../client/host-client.ts')
const { LocalHost } = await import('../demo/local-host.ts')
const { approveModuleGrant, waitForModuleGrant, onModuleGrantRequested } = await import('../lib/module-grants.ts')

test('failed grant writes unblock the settings form and a later retry can succeed', async (t) => {
  const previous = globalThis.window
  Object.assign(globalThis, { window: new EventTarget() })
  const off = onModuleGrantRequested(({ module }) => { void approveModuleGrant(module) })
  t.after(() => { off(); Object.assign(globalThis, { window: previous }) })
  let fail = true
  t.mock.method(globalThis, 'fetch', async () => fail
    ? Response.json({ error: '写入失败' }, { status: 503 })
    : Response.json({ grant: { granted: true } }))
  await assert.rejects(waitForModuleGrant('threads', '自主研究'), /写入失败/)
  fail = false
  assert.equal(await waitForModuleGrant('threads', '自主研究'), true)
})

test('Bot settings, Threads and manual research runs use the same local host and Bot identity', async (t) => {
  const host = new LocalHost('test')
  const state = {
    bots: [{ id: 'a', name: '策划', model_id: 'm', kind: 'permanent' }], models: [{ id: 'm', name: '本地' }],
    conversations: [{ id: 'one', kind: 'direct', bot_id: 'a' }], devices: [], messages: [], tasks: [],
  }
  const inputs: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const path = url.split('?')[0]
    if (options.body) inputs.push(JSON.parse(String(options.body)))
    if (path === '/api/state') return Response.json({ ...state, message_revision: 0, state_version: '0' })
    if (path === '/api/bots/a') return Response.json(state.bots[0])
    if (path === '/api/sync') return Response.json({ cursor: 0, state_version: '1', state: {
      ...state, bots: [{ ...state.bots[0], research_model_id: 'm', capabilities: ['research.manage'] }],
      tasks: [{ id: 'manual', bot_id: 'a', conversation_id: null, action: 'thread', status: 'pending_approval',
        research: { runId: 'run', phase: 'approval', stepId: 'ask' } },
        { id: 'group', bot_id: 'a', conversation_id: 'other', action: 'thread', status: 'working' }],
    } })
    if (path === '/api/threads') return Response.json({ botId: 'a', taskId: 'manual' })
    if (path === '/api/bots/a/agent-tools') return Response.json({ result: { runId: 'run' } })
    if (path === '/api/workflow-runs/run') return Response.json({ run: { id: 'run' } })
    throw new Error('unexpected request ' + url)
  })
  const { bot } = await host.call('updateBot', { id: 'direct:a', model_id: 'm', research_enabled: true })
  assert.deepEqual(inputs[0], { model_id: 'm', research_enabled: true })
  assert.deepEqual(bot.capabilities, ['research.manage'])
  assert.deepEqual(bot.work.map((item) => item.id), ['manual'])
  assert.equal(bot.status, 'idle')
  assert.equal(bot.activity, '')
  assert.equal(bot.dot, 'needsYou')
  assert.equal(bot.work[0].status, 'needsYou')
  assert.equal(bot.work[0].research.runId, 'run')
  const thread = await host.call('startThread', { botId: 'direct:a', text: '核对' })
  assert.equal(thread.botId, 'direct:a')
  const result = await host.call('startResearchRun', {
    owner: 'a', id: 'path', title: '提取', input: '23 箱', acceptance: '给出数量', revision: 4, requestId: 'new-job',
  })
  assert.deepEqual(result, { run: { id: 'run' } })
  assert.equal(inputs[2].tool, 'research_start')
  assert.equal(inputs[2].arguments.revision, 4)
  assert.equal(inputs[2].arguments.request_id, 'new-job')
})

test('a lost start response recovers the matching saved run without posting twice', async (t) => {
  const host = new LocalHost('test')
  const run = { id: 'saved', workflowId: 'one', requestId: 'mine', revision: 4, steps: [] }
  const input = { id: 'one', requestId: 'mine', revision: 4, fromNodeId: 'a' }
  const writes: unknown[] = []
  let reads = 0
  let stale = false
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.startsWith('/api/state?')) return Response.json({ bots: [], messages: [], tasks: [] })
    if (url === '/api/workflows/one/runs' && options.method === 'POST') {
      writes.push(JSON.parse(String(options.body)))
      if (stale) return Response.json({ error: '版本已更新' }, { status: 409 })
      throw new TypeError('connection lost')
    }
    if (url === '/api/workflows/one/runs?limit=20') {
      reads++
      return Response.json({ runs: [{ id: 'newer', requestId: 'other' }, run] })
    }
    if (url === '/api/workflow-runs/saved') return Response.json({ run })
    throw Error('Unexpected request ' + url)
  })
  assert.deepEqual(await host.call('startWorkflowRun', input), { run })
  assert.deepEqual(writes, [{ requestId: 'mine', revision: 4, fromNodeId: 'a' }])
  stale = true
  await assert.rejects(host.call('startWorkflowRun', { ...input, requestId: 'next' }), /版本已更新/)
  assert.equal(reads, 1)
})

test('sandbox files stay scoped to the chosen Bot and review sends only the original digest', async (t) => {
  const host = new LocalHost('test')
  const writes: { url: string; body: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.startsWith('/api/state?')) return Response.json({ bots: [{ id: 'a' }], messages: [], tasks: [] })
    if (url.startsWith('/api/sync?')) return Response.json({ messages: [], cursor: 0 })
    writes.push({ url, body: JSON.parse(String(options.body)) })
    return Response.json(url === '/api/sandbox/files/a' ? { files: ['记录.md'] } : {})
  })
  const operation = { action: 'list' }
  assert.deepEqual(await host.call('sandboxFile', { botId: 'a', operation, command: 'unused' }), { files: ['记录.md'] })
  await assert.rejects(host.call('sandboxFile', { botId: 'other', operation }), /找不到 Bot/)
  await host.call('sandboxAccess', { botId: 'a', access: 'read' })
  await host.call('sandboxReviewers', { botId: 'a', reviewers: ['r'], approved: true })
  await host.call('sandboxDecide', { id: 'review', approved: true, digest: 'signed', operation, botId: 'other' })
  assert.deepEqual(writes, [
    { url: '/api/sandbox/files/a', body: operation },
    { url: '/api/bots/a', body: { sandbox_access: 'read' } },
    { url: '/api/bots/a', body: { sandbox_reviewers: ['r'] } },
    { url: '/api/sandbox/requests/review/decision', body: { approved: true, digest: 'signed' } },
  ])
})

test('sandbox edit preserves Unicode and asks for an overwrite if a patch is ambiguous', async () => {
  const { fileChange } = await import('../lib/sandbox.ts')
  const file = { content: '第一天 🎨 结束', path: '记录.md', revision: 'v' }
  for (const updated of ['第一天 🌙 结束', '第一天 🎨 结束了', '在第一天 🎨 结束', '第一天 🎨 结']) {
    const change = fileChange(file, updated)
    assert.equal(change.action, 'edit')
    assert.equal(file.content.replace(change.before!, () => change.after!), updated)
  }
  assert.equal(fileChange({ ...file, content: '重复重复' }, '重复改动').action, 'overwrite')
  assert.equal(fileChange({ ...file, content: '' }, '内容').action, 'overwrite')
})

/** A store whose host is never reached, and the alerts it passes on. */
function storeWithAlerts() {
  const transport: HostTransport = { call: () => new Promise(() => {}), stream: () => () => {} }
  const store = new BotSync({ id: 'c1', name: 'Mac', signKey: '', urls: [] }, true, () => transport, '2.51.0')
  const passed: HostAlert[] = []
  store.onAlert = (alert) => passed.push(alert)
  // `apply` is the events stream's handler.
  const receive = (event: HostEvent) => (store as unknown as { apply(e: HostEvent): void }).apply(event)
  return { store, passed, receive }
}

const alert = (botId: string): HostAlert => ({ botId, kind: 'done', title: botId, body: 'Finished.' })

test("an alert passes on unless that bot's chat is on screen in a focused window", () => {
  const { store, passed, receive } = storeWithAlerts()
  store.setReading('view', 'open', true)
  receive({ type: 'alert', alert: alert('open') })
  receive({ type: 'alert', alert: alert('other') })
  assert.deepEqual(passed.map((a) => a.botId), ['other'])

  store.setReading('view', 'open', false)
  receive({ type: 'alert', alert: alert('open') })
  assert.deepEqual(passed.map((a) => a.botId), ['other', 'open'])
})

test("a model list the computer read again replaces that login's, and only that login's", () => {
  const { store, receive } = storeWithAlerts()
  const list = (id: string) => ({ models: [{ id, name: id }] })
  store.keepModels('gemini', null, list('flash'))
  store.keepModels('gemini', 'pro-7', list('neon'))
  const event = parseEvent(JSON.stringify({ type: 'models', backend: 'gemini', loginProfile: null, models: list('argon') }))
  assert.ok(event)
  receive(event)
  assert.deepEqual(store.modelsFor('gemini', null), list('argon'))
  assert.deepEqual(store.modelsFor('gemini', 'pro-7'), list('neon'))
  assert.equal(store.modelsFor('codex', null), null)
})

test('a compact update from another run refreshes the watched run without switching it', async () => {
  const asked: unknown[] = []
  const run = { id: 'watched', status: 'done', steps: [] }
  const transport: HostTransport = {
    call: (method, body) => method === 'workflowRun' ? (asked.push(body), Promise.resolve({ run })) : new Promise(() => {}),
    stream: () => () => {},
  }
  const { store, receive } = storeWithAlerts()
  const client = new HostClient(transport)
  Object.defineProperty(store, 'live', { get: () => client })
  store.setWorkflowSession({ id: 'w', dirty: false, runId: 'watched', followLive: true })
  receive({ type: 'workflow', change: 'run', workflowId: 'other', runId: 'x' })
  receive({ type: 'workflow', change: 'run', workflowId: 'w', runId: 'concurrent' })
  await new Promise((resolve) => setTimeout(resolve))
  assert.deepEqual(asked, [{ runId: 'watched' }])
  assert.deepEqual(store.workflowRun, run)
})

test("a step run on its own is read again on its event, only while its workflow is open", async () => {
  const step = { id: 's1', nodeId: 'a', status: 'done' }
  const asked: unknown[] = []
  const transport: HostTransport = {
    call: (method, body) => (method === 'workflowStep' ? (asked.push(body), Promise.resolve({ step })) : new Promise(() => {})),
    stream: () => () => {},
  }
  const { store, receive } = storeWithAlerts()
  const client = new HostClient(transport)
  Object.defineProperty(store, 'live', { get: () => client })
  const event = parseEvent(JSON.stringify({ type: 'workflow', change: 'step', workflowId: 'w1', runId: null, stepId: 's1' }))
  assert.deepEqual(event, { type: 'workflow', change: 'step', workflowId: 'w1', runId: null, stepId: 's1', enabled: undefined })
  store.setWorkflowSession({ id: 'w2', dirty: false, runId: null, followLive: true })
  receive(event)
  await new Promise((resolve) => setTimeout(resolve))
  assert.deepEqual(asked, [])
  store.setWorkflowSession({ id: 'w1', dirty: false, runId: null, followLive: true })
  receive(event)
  await new Promise((resolve) => setTimeout(resolve))
  assert.deepEqual(asked, [{ stepId: 's1' }])
  assert.deepEqual(store.workflowSoloStep, step)
})

test('a models event without its agent or list is passed over', () => {
  assert.equal(parseEvent(JSON.stringify({ type: 'models', loginProfile: null, models: { models: [] } })), null)
  assert.equal(parseEvent(JSON.stringify({ type: 'models', backend: 'codex', models: {} })), null)
})

/** A store online through `transport`, the `markRead`s it sends, and the bot event of bot `b` with `work`. */
function onlineStore() {
  const sent: unknown[] = []
  const transport: HostTransport = {
    call: (method, body) => (method === 'markRead' ? (sent.push(body), Promise.resolve({})) : new Promise(() => {})),
    stream: () => () => {},
  }
  const { store, passed, receive } = storeWithAlerts()
  const client = new HostClient(transport)
  Object.defineProperty(store, 'live', { get: () => client })
  store.connection = { kind: 'online' }
  const botEvent = (work: unknown[]) => parseEvent(JSON.stringify({ type: 'bot', rev: 1, bot: { id: 'b', unread: 0, waiting: 0, dot: null, work } }))!
  return { store, passed, receive, sent, botEvent }
}

const task = (dot: string | null, status = 'done') => ({ id: 't1', status, thread: 'thread-1', origin: 'user', dot })
const settled = () => new Promise((resolve) => setTimeout(resolve))

test('a thread on screen is read on its new reply, on a white or coral row, never on amber, and its dot goes at once', async () => {
  const { store, receive, sent, botEvent } = onlineStore()
  store.setReading('view', 'thread-1', true)
  await settled()
  assert.deepEqual(sent, [{ botId: 'thread-1' }], 'shown: read')
  receive(botEvent([task('unread')]))
  await settled()
  assert.deepEqual(sent.length, 2, 'a white row is read again')
  assert.equal(store.bots.get('b')?.work[0]?.dot, null, 'and its dot goes before the host says so')
  receive(botEvent([task('needsYou', 'needsYou')]))
  await settled()
  assert.deepEqual(sent.length, 2, 'amber goes only once answered')
  assert.equal(store.bots.get('b')?.work[0]?.dot, 'needsYou')
  receive({ type: 'threadEntry', thread: 'thread-1', entry: { id: 'e1', botId: 'thread-1', kind: 'agent', data: { text: 'Done', final: true }, seq: 1, rev: 2, turn: 1, createdAt: 0, updatedAt: 0 } })
  await settled()
  assert.deepEqual(sent.length, 3, 'a new reply in it is read')
  store.setReading('view', 'thread-1', false)
  receive(botEvent([task('failed', 'failed')]))
  await settled()
  assert.deepEqual(sent.length, 3, 'off screen it stays unread')
})

test('clearing a bot memory drops its chat entries and watched thread transcript', () => {
  const { store, receive } = storeWithAlerts()
  const entry = { id: 'e1', botId: 'direct:b', kind: 'user', data: { text: 'old' }, seq: 1, rev: 1, turn: 1, createdAt: 0, updatedAt: 0 } as const
  store.entries.set('direct:b', [entry])
  store.watchThread('thread-1')
  ;(store as unknown as { mergeThread(id: string, entries: unknown[]): void }).mergeThread('thread-1', [{ ...entry, id: 't1', botId: 'thread-1' }])
  const event = parseEvent(JSON.stringify({ type: 'memoryCleared', botId: 'direct:b', threadIds: ['thread-1'], rev: 2 }))
  assert.deepEqual(event, { type: 'memoryCleared', botId: 'direct:b', threadIds: ['thread-1'], rev: 2 })
  assert.ok(event)
  receive(event)
  assert.equal(store.entries.has('direct:b'), false)
  assert.deepEqual(store.threadEntriesOf('thread-1'), [])
})

test("a thread's alert passes on unless that thread is on screen", () => {
  const { store, passed, receive } = storeWithAlerts()
  store.setReading('view', 'thread-1', true)
  receive({ type: 'alert', alert: { ...alert('b'), threadId: 'thread-1' } })
  receive({ type: 'alert', alert: { ...alert('b'), threadId: 'thread-2' } })
  assert.deepEqual(passed.map((a) => a.threadId), ['thread-2'])
})
