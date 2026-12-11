import { useEffect, useState } from 'react'
import { Dialog } from './Overlay'
import { approveModuleGrant, onModuleGrantRequested, rejectModuleGrant, type ModuleGrantRequest } from '../lib/module-grants'

const COPY = {
  threads: {
    title: '允许 Bot 使用 Threads？',
    message: '批准后，Bot 可以创建、继续、停止和管理 Threads，并在服务端自主规划、执行任务。Threads 模块的批准会持续生效，之后不再询问。',
  },
  workflows: {
    title: '允许 Bot 使用工作流？',
    message: '批准后，Bot 可以创建、修改、运行、停止和删除工作流。工作流模块的授权与 Threads 独立，批准后会持续生效，之后不再询问。',
  },
} as const

/** One-time, persisted approval for the two modules a Bot may operate on its own. */
export function ModuleGrantPrompt() {
  const [queue, setQueue] = useState<ModuleGrantRequest[]>([])
  const current = queue[0] ?? null

  useEffect(() => onModuleGrantRequested((detail) => {
    setQueue((items) => items.some((item) => item.module === detail.module) ? items : [...items, detail])
  }), [])

  const decision = (approved: boolean) => {
    if (current) void (approved ? approveModuleGrant(current.module) : rejectModuleGrant(current.module))
  }

  return (
    <Dialog
      open={current !== null}
      title={current ? COPY[current.module].title : ''}
      message={current ? `${current.origin} 正在发起首次模块操作。\n\n${COPY[current.module].message}` : null}
      cancel="暂不授权"
      actions={[{ title: '允许并继续', action: () => decision(true) }]}
      onCancel={() => decision(false)}
      onClose={() => setQueue((items) => items.slice(1))}
    />
  )
}
