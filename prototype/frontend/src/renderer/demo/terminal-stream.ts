import type { CallError } from '@shared/ipc'

export function streamTerminal(path: string, onData: (line: string) => void, onEnd: (error: CallError | null) => void) {
  const controller = new AbortController()
  void (async () => {
    let error: CallError | null = null
    try {
      const response = await fetch(`/api${path}`, {
        signal: controller.signal,
        cache: 'no-store',
        headers: { Accept: 'application/x-ndjson' },
      })
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        error = {
          status: response.status,
          message: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`,
          code: typeof body?.code === 'string' ? body.code : undefined,
        }
        return
      }
      if (!response.body) throw new Error('当前浏览器无法读取终端输出流。')

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read()
          pending += done ? decoder.decode() : decoder.decode(value, { stream: true })
          const lines = pending.split('\n')
          pending = lines.pop() ?? ''
          if (done && pending.trim()) lines.push(pending)
          for (const line of lines) {
            if (controller.signal.aborted) break
            if (line.trim()) onData(line.trimEnd())
          }
          if (done) break
        }
      } finally {
        reader.releaseLock()
      }
    } catch (cause) {
      error = { status: 0, message: cause instanceof Error ? cause.message : String(cause) }
    } finally {
      onEnd(controller.signal.aborted ? null : error)
    }
  })()
  return () => controller.abort()
}
