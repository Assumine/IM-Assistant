import { useEffect, useState } from 'react'
import { Dialog } from './Overlay'
import { approveModuleGrant, onModuleGrantRequested, rejectModuleGrant, type ModuleGrantRequest } from '../lib/module-grants'

const COPY = {
  threads: {
    title: '允许当前工作区使用 Threads？',
    message: '授权后，有任务权限的 Bot 可以管理自己的任务。开启自主研究的 Bot 会在任务中记录计划、进展和结果。此授权会保留。',
  },
  workflows: {
    title: '允许当前工作区使用工作流？',
    message: '开启自主研究的 Bot 可以复用、创建和执行研究路径。管理普通工作流需要单独的管理权限。此授权会保留。',
  },
} as const

/** One-time, persisted approval for the two modules a Bot may operate on its own. */
export function ModuleGrantPrompt() {
  const [queue, setQueue] = useState<ModuleGrantRequest[]>([])
  const [error, setError] = useState<string | null>(null)
  const current = queue[0] ?? null

  useEffect(() => onModuleGrantRequested((detail) => {
    setQueue((items) => items.some((item) => item.module === detail.module) ? items : [...items, detail])
  }), [])

  const decision = (approved: boolean) => {
    if (!current) return
    const request = approved ? approveModuleGrant(current.module) : rejectModuleGrant(current.module)
    void request.catch((reason) => {
      setError(reason instanceof Error ? reason.message : String(reason))
      setQueue((items) => [current, ...items.filter((item) => item.module !== current.module)])
    })
  }

  return (
    <Dialog
      open={current !== null}
      title={current ? COPY[current.module].title : ''}
      message={current ? [error, `${current.origin} 正在申请授权。`, COPY[current.module].message].filter(Boolean).join('\n\n') : null}
      cancel="暂不授权"
      actions={[{ title: '允许并继续', action: () => decision(true) }]}
      onCancel={() => decision(false)}
      onClose={() => { setError(null); setQueue((items) => items.slice(1)) }}
    />
  )
}
