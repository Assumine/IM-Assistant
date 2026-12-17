import type { HostClient } from '../../client/host-client'
import { asRecord, normalizeProposal, type ProposalSnapshot } from '@shared/proposal'

export interface CreateProposalInput {
  title: string
  goal: string
  constraints?: string
  writer_id: string
  member_ids: string[]
  include_owner: boolean
  phase_seconds: number
  draft_paragraphs: number
}

export type ProposalReadResult = { unchanged: true } | { unchanged: false; proposal: ProposalSnapshot }

export type RunProposalAction = (
  action: string,
  fields?: Record<string, unknown>,
  notice?: string,
) => Promise<boolean>

function requireProposal(raw: unknown, message: string): ProposalSnapshot {
  const proposal = normalizeProposal(raw)
  if (!proposal) throw new Error(message)
  return proposal
}

export async function fetchGroupProposal(client: HostClient, groupId: string): Promise<ProposalSnapshot | null> {
  const response = asRecord(await client.call<unknown>('groupProposal', { groupId }))
  if (!('proposal' in response) || response.proposal === null || response.proposal === undefined) return null
  return requireProposal(response.proposal, '服务端返回的方案数据无效')
}

export async function createGroupProposal(client: HostClient, groupId: string, input: CreateProposalInput): Promise<ProposalSnapshot> {
  const response = asRecord(await client.call<unknown>('createGroupProposal', { groupId, ...input }, 30_000))
  return requireProposal(response.proposal, '方案已创建，但服务端没有返回有效快照')
}

export async function fetchProposalSnapshot(client: HostClient, proposalId: string, after?: number): Promise<ProposalReadResult> {
  const response = asRecord(await client.call<unknown>('proposalSnapshot', {
    proposalId,
    ...(typeof after === 'number' ? { after } : {}),
  }))
  if (response.unchanged === true) return { unchanged: true }
  return { unchanged: false, proposal: requireProposal(response.proposal, '服务端返回的方案数据无效') }
}

export async function actOnProposal(
  client: HostClient,
  proposalId: string,
  action: string,
  fields: Record<string, unknown>,
  options: { revision?: number; requestId?: string } = {},
): Promise<ProposalSnapshot> {
  const payload: Record<string, unknown> = {
    ...fields,
    action,
    ...(typeof options.revision === 'number' ? { revision: options.revision } : {}),
    ...(options.requestId ? { request_id: options.requestId } : {}),
  }
  const response = asRecord(await client.call<unknown>('proposalAction', { proposalId, payload }, 30_000))
  return requireProposal(response.proposal, '操作已完成，但服务端没有返回有效快照')
}

export function proposalErrorStatus(error: unknown): number | null {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number') return status
  }
  return null
}

export function proposalErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '方案请求失败，请稍后重试'
  return raw.replace(/^Error:\s*/i, '').trim() || '方案请求失败，请稍后重试'
}

export function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `proposal-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}
