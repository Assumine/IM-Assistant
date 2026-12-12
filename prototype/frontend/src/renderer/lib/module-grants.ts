export type ModuleKey = 'threads' | 'workflows'

export interface ModuleGrantRequest {
  module: ModuleKey
  origin: string
  requestId?: string
}

const requestedEvent = 'codync:module-grant-requested'
interface GrantWaiter {
  resolve: (approved: boolean) => void
  reject: (error: unknown) => void
}
const waiters = new Map<ModuleKey, Set<GrantWaiter>>()

/** Tells the shell to show its one-time module approval dialog. */
export function requestModuleGrant(detail: ModuleGrantRequest) {
  window.dispatchEvent(new CustomEvent<ModuleGrantRequest>(requestedEvent, { detail }))
}

/** Shows the approval dialog and waits while the user decides. */
export function waitForModuleGrant(module: ModuleKey, origin: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const set = waiters.get(module) ?? new Set<GrantWaiter>()
    set.add({ resolve, reject })
    waiters.set(module, set)
    requestModuleGrant({ module, origin })
  })
}

export function onModuleGrantRequested(listener: (detail: ModuleGrantRequest) => void) {
  const handler = (event: Event) => listener((event as CustomEvent<ModuleGrantRequest>).detail)
  window.addEventListener(requestedEvent, handler)
  return () => window.removeEventListener(requestedEvent, handler)
}

async function decide(module: ModuleKey, approved: boolean) {
  try {
    const response = await fetch(`/api/module-grants/${module}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved }),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload && typeof payload === 'object' && 'error' in payload ? String(payload.error) : `HTTP ${response.status}`)
    if (payload.grant?.granted !== approved) throw new Error('返回的模块授权状态与选择不一致')
    for (const waiter of waiters.get(module) ?? []) waiter.resolve(approved)
  } catch (error) {
    const pending = waiters.get(module)
    if (!pending?.size) throw error
    for (const waiter of pending) waiter.reject(error)
  } finally {
    waiters.delete(module)
  }
}

export const approveModuleGrant = (module: ModuleKey) => decide(module, true)
export const rejectModuleGrant = (module: ModuleKey) => decide(module, false)
