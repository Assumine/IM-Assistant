import type { HostClient } from '../../client/host-client'
import { asRecord, normalizeProposal, type ProposalSnapshot } from '@shared/proposal'

export interface ProposalListItem {
  id: string
  group_id: string
  title: string
  goal: string
  phase: string
  revision: number
  created_at: number | string | null
  published_at: number | string | null
  auto_advance: boolean
  paused: boolean
  active_issue_id: string | null
  issue_count: number
  pending_count: number
  vote_count: number
}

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

export async function fetchGroupProposals(client: HostClient, groupId: string): Promise<ProposalListItem[]> {
  const response = asRecord(await client.call<unknown>('groupProposals', { groupId }))
  const rows = Array.isArray(response.proposals) ? response.proposals : []
  return rows.map((raw) => {
    const row = asRecord(raw)
    const phase = typeof row.phase === 'string' ? row.phase : 'draft'
    return {
      id: typeof row.id === 'string' ? row.id : '',
      group_id: typeof row.group_id === 'string' ? row.group_id : groupId,
      title: typeof row.title === 'string' ? row.title : '未命名方案',
      goal: typeof row.goal === 'string' ? row.goal : '',
      phase,
      revision: typeof row.revision === 'number' ? row.revision : 0,
      created_at: typeof row.created_at === 'number' || typeof row.created_at === 'string' ? row.created_at : null,
      published_at: typeof row.published_at === 'number' || typeof row.published_at === 'string' ? row.published_at : null,
      auto_advance: row.auto_advance !== false,
      paused: row.paused === true,
      active_issue_id: typeof row.active_issue_id === 'string' ? row.active_issue_id : null,
      issue_count: typeof row.issue_count === 'number' ? row.issue_count : 0,
      pending_count: typeof row.pending_count === 'number' ? row.pending_count : 0,
      vote_count: typeof row.vote_count === 'number' ? row.vote_count : 0,
    }
  }).filter((item) => item.id)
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
