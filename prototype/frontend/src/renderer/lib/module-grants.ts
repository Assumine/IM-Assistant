export type ModuleKey = 'threads' | 'workflows'

export interface ModuleGrantRequest {
  module: ModuleKey
  origin: string
  requestId?: string
}

const requestedEvent = 'codync:module-grant-requested'
const waiters = new Map<ModuleKey, Set<(approved: boolean) => void>>()

/** Tells the shell to show its one-time module approval dialog. */
export function requestModuleGrant(detail: ModuleGrantRequest) {
  window.dispatchEvent(new CustomEvent<ModuleGrantRequest>(requestedEvent, { detail }))
}

/** Shows the approval dialog and waits while the user decides. */
export function waitForModuleGrant(module: ModuleKey, origin: string): Promise<boolean> {
  requestModuleGrant({ module, origin })
  return new Promise((resolve) => {
    const set = waiters.get(module) ?? new Set<(approved: boolean) => void>()
    set.add(resolve)
    waiters.set(module, set)
  })
}

export function onModuleGrantRequested(listener: (detail: ModuleGrantRequest) => void) {
  const handler = (event: Event) => listener((event as CustomEvent<ModuleGrantRequest>).detail)
  window.addEventListener(requestedEvent, handler)
  return () => window.removeEventListener(requestedEvent, handler)
}

async function decide(module: ModuleKey, approved: boolean) {
  const response = await fetch(`/api/module-grants/${module}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approved }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload && typeof payload === 'object' && 'error' in payload ? String(payload.error) : `HTTP ${response.status}`)
  for (const resolve of waiters.get(module) ?? []) resolve(approved)
  waiters.delete(module)
}

export const approveModuleGrant = (module: ModuleKey) => decide(module, true)
export const rejectModuleGrant = (module: ModuleKey) => decide(module, false)
