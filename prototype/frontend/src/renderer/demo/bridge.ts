import type { AccountState, CallError, CodyncBridge, HostSnapshot, PickedFile, UpdateState } from '@shared/ipc'
import type { SSHState } from '@shared/ssh'
import { LocalHost } from './local-host'
import { streamTerminal } from './terminal-stream'
import { browserFiles } from '../lib/browser-download'

// `window.codync` for the browser prototype: the React renderer talks to the local Python API through
// one host adapter. Native-only features stay unavailable and the rest are safe no-ops.

const LOCAL_URL = 'http://prototype.local'
const HOST_VERSION = '2.57.2'
const hosts = new Map([[LOCAL_URL, new LocalHost(HOST_VERSION)]])
const hostAt = (url: string) => hosts.get(new URL(url).origin)!
const DEMO_UNAVAILABLE = 'Not available in the browser prototype.'
const none = () => () => {}
const unavailable = () => Promise.reject(new Error(DEMO_UNAVAILABLE))

async function readBrowserFiles(files: File[]): Promise<PickedFile[]> {
  const picked: PickedFile[] = []
  for (const [index, file] of files.entries()) {
    try {
      picked.push({ name: file.name || `clipboard-${Date.now()}-${index}.png`, data: new Uint8Array(await file.arrayBuffer()) })
    } catch {
      // A copied folder or an unreadable file is left out; the other files still attach.
    }
  }
  return picked
}

function pickBrowserFiles(): Promise<PickedFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.style.display = 'none'
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? [])
      input.remove()
      void readBrowserFiles(files).then(resolve)
    }, { once: true })
    input.addEventListener('cancel', () => { input.remove(); resolve([]) }, { once: true })
    document.body.appendChild(input)
    input.click()
  })
}

const snapshot: HostSnapshot = {
  state: { kind: 'running' },
  local: { computerId: 'im-assistant-prototype', baseURL: LOCAL_URL, token: 'demo' },
  dev: false,
  logPath: '',
}
const account: AccountState = { ready: true, configured: false, busy: false, error: null, user: null, cloudURL: null }
const sshState: SSHState = { profiles: [], status: {}, attachments: [], needsLinger: [] }
const updates: UpdateState = {
  supported: false, checking: false, availableVersion: null, downloadPercent: null, staged: false, installing: false,
  autoCheck: false, autoDownload: false, lastCheck: null, error: null,
}

const bridge: CodyncBridge = {
  platform: navigator.userAgent.includes('Windows') ? 'win32' : 'linux',
  appName: 'Codync',
  appScheme: 'codync',
  hostPort: 19222,
  appVersion: '2.57.2',
  computerName: '本地服务',
  openedAtLogin: false,
  // The local host fills this with the first group once /api/state arrives.
  debugOpen: '',
  host: {
    snapshot: async () => snapshot,
    onChange: none,
    install() {},
    restart() {},
    async call(baseURL, _token, method, body) {
      try {
        return await hostAt(baseURL).call(method, (body ?? {}) as Record<string, unknown>)
      } catch (e) {
        throw (e as CallError).status ? e : ({ status: 500, message: e instanceof Error ? e.message : String(e) } satisfies CallError)
      }
    },
    stream(url, _token, onData, onEnd) {
      const path = new URL(url)
      if (path.pathname.startsWith('/term/')) return streamTerminal(path.pathname, onData, onEnd)
      const since = Number(path.searchParams.get('since') ?? 0)
      return hostAt(url).subscribe(since, onData)
    },
  },
  channel: {
    call: async () => { throw { status: 503, message: DEMO_UNAVAILABLE } },
    stream: (_c, _k, _p, _d, onEnd) => {
      onEnd({ status: 503, message: DEMO_UNAVAILABLE })
      return () => {}
    },
    onPresence: none,
  },
  account: {
    state: async () => account,
    onChange: none,
    signIn: unavailable,
    signOut: async () => {},
    deleteAccount: async () => false,
    token: unavailable,
  },
  speech: { available: false, locales: () => [], start() {}, stop() {}, onEvent: none, shortcut: async () => 'off', setShortcut: async () => 'off', setCalling() {} },
  ssh: {
    state: async () => sshState,
    onChange: none,
    save: async () => DEMO_UNAVAILABLE,
    remove() {},
    connect() {},
    disconnect() {},
    trustHostKey() {},
    install() {},
    chooseKey: async () => null,
    configHosts: async () => ({ access: 'denied', hosts: [] }),
    setConfigAccess: async () => ({ access: 'denied', hosts: [] }),
  },
  notifications: {
    supported: false,
    enabled: async () => false,
    setEnabled: async () => false,
    show() {},
  },
  island: {
    supported: false,
    enabled: async () => false,
    setEnabled: async () => false,
    setSummary() {},
    state: async () => ({ screen: { notch: null }, summary: { bots: [], permissions: [], usage: [] } }),
    onSummary: none,
    onScreen: none,
    onHover: none,
    setShape() {},
    setFocusable() {},
    setKeys() {},
    onKey: none,
    onVoiceKey: none,
    respond() {},
    send() {},
    openBot() {},
    newBot() {},
    openApp() {},
  },
  cloud: {
    request: async () => ({ ok: false, error: { status: 503, code: 'demo', message: DEMO_UNAVAILABLE } }),
    requestAccess: async () => ({ ok: false, error: { status: 503, code: 'demo', message: DEMO_UNAVAILABLE } }),
  },
  updates: { state: async () => updates, onChange: none, check() {}, install() {}, setAutoCheck() {}, setAutoDownload() {} },
  artifacts: { sandboxedPreview: true, show: async () => {}, openInBrowser: unavailable },
  files: browserFiles,
  app: {
    attended: async () => true,
    onAttended: none,
    reportError() {},
    openExternal: (url) => void window.open(url, '_blank', 'noopener'),
    // eslint-disable-next-line no-restricted-syntax -- the demo has nothing to report a refused copy to
    copy: (text) => void navigator.clipboard?.writeText(text).catch(() => {}),
    remoteKeyboard: none,
    pickFiles: pickBrowserFiles,
    pickExport: async () => null,
    saveExport: async () => null,
    readClipboardFiles: async () => {
      if (!navigator.clipboard?.read) return []
      try {
        const items = await navigator.clipboard.read()
        const files: File[] = []
        for (const item of items) {
          for (const type of item.types) {
            if (!type.startsWith('image/') && type !== 'application/pdf') continue
            const blob = await item.getType(type)
            const extension = type === 'application/pdf' ? 'pdf' : type.split('/')[1]?.replace('jpeg', 'jpg') || 'bin'
            files.push(new File([blob], `clipboard-${Date.now()}-${files.length}.${extension}`, { type }))
          }
        }
        return await readBrowserFiles(files)
      } catch {
        return []
      }
    },
    setTraySummary() {},
    showWindow() {},
    onCommand: none,
    resetAllData: async () => {},
    setLaunchAtLogin: async () => false,
    appearance: async () => (localStorage.getItem('codync-appearance') as 'system' | 'light' | 'dark' | null) ?? 'system',
    setAppearance: async (value) => {
      localStorage.setItem('codync-appearance', value)
      return value
    },
    showInDock: async () => true,
    setShowInDock: async () => true,
    launchAtLogin: async () => false,
    openSettings() {},
    authenticate: unavailable,
    screenAgentState: async () => ({ available: false, needsApproval: false, registered: false }),
    setScreenAgent: unavailable,
    syncScreenAgent: async () => ({ needsApproval: false }),
  },
}

// Keep normal Codync preferences across reloads. Only the large story mirror is not needed here.
try {
  // The prototype API is the source of truth: never paint a stale transcript from a previous run.
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('codync-mirror-')) localStorage.removeItem(key)
  }
  localStorage.setItem('macAccountOnboardingCompleted', 'true')
  localStorage.setItem('computerAccessSetup', JSON.stringify('later'))
  localStorage.setItem('githubStarAsk', JSON.stringify({ kind: 'done' }))
  localStorage.setItem('kofiAsk', JSON.stringify({ asked: 3, day: 0 }))
  localStorage.setItem('whatsNewSeen', JSON.stringify('2.57.2'))
} catch {}

window.codync = bridge
