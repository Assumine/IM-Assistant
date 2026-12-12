// Reuse the existing workspace sync. File contents and previews never enter this store.
let ids: readonly string[] = []
let version = ''
const listeners = new Set<() => void>()

export function publishSandboxRequests(next: readonly string[], revision = '') {
  if (version === revision && ids.length === next.length && ids.every((id, i) => next[i] === id)) return
  version = revision
  ids = [...next]
  listeners.forEach((listener) => listener())
}

export function subscribeSandboxRequests(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const sandboxRequests = () => ids

export type SandboxAccess = 'off' | 'read' | 'edit'
export type SandboxAction = 'create' | 'edit' | 'overwrite' | 'delete'
export type SandboxFile = { path: string; revision: string; content: string }

/** Turn a text edit into a unique literal replacement. Never silently retry it as an overwrite. */
export function fileChange(file: SandboxFile, content: string) {
  const { path, revision } = file
  const a = Array.from(file.content)
  const b = Array.from(content)
  let start = 0
  while (start < a.length && a[start] === b[start]) start++
  let end = 0
  while (end < Math.min(a.length, b.length) - start && a[a.length - end - 1] === b[b.length - end - 1]) end++
  // Include one adjacent character for a pure insertion.
  if (a.length === start + end && a.length) {
    if (start) start--
    else end--
  }
  const before = a.slice(start, a.length - end).join('')
  const after = b.slice(start, b.length - end).join('')
  if (!before || file.content.indexOf(before) !== file.content.lastIndexOf(before)) {
    return { action: 'overwrite', path, revision, content }
  }
  return { action: 'edit', path, revision, before, after }
}
