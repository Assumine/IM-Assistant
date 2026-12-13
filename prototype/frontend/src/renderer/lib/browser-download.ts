import { saveName, sha256Hex, validateSharedFile } from '@shared/files'
import type { CodyncBridge } from '@shared/ipc'
import type { SharedFile } from '@shared/models'

export function downloadBytes(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }))
  const link = document.createElement('a')
  link.href = url
  link.download = saveName(name.replace(/[/\\\x00-\x1f\x7f]/g, '_').slice(0, 200))
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }
}

const pending = new Map<string, { file: SharedFile; bytes: Uint8Array<ArrayBuffer>; received: number }>()

export const browserFiles: CodyncBridge['files'] = {
  async begin(file) {
    validateSharedFile(file)
    const id = crypto.randomUUID()
    pending.set(id, { file, bytes: new Uint8Array(file.size), received: 0 })
    return id
  },
  async write(id, offset, bytes) {
    const job = pending.get(id)
    if (!job || job.received !== offset || offset + bytes.length > job.file.size) throw new Error('文件下载已中止或内容不完整。')
    job.bytes.set(bytes, offset)
    job.received += bytes.length
  },
  async finish(id) {
    const job = pending.get(id)
    if (!job || job.received !== job.file.size) throw new Error('文件下载已中止或内容不完整。')
    if (await sha256Hex(job.bytes) !== job.file.sha256) throw new Error('文件完整性校验未通过。')
    if (pending.get(id) !== job) return
    pending.delete(id)
    downloadBytes(job.file.name, job.bytes)
  },
  async cancel(id) {
    pending.delete(id)
  },
}
