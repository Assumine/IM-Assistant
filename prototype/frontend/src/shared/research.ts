export const researchLabels = {
  planned: '等待执行',
  executing: '执行中',
  approval: '等待审批',
  failed: '执行失败',
  review_pending: '等待复核',
  reviewing: '复核中',
  review_failed: '复核中断',
  needs_revision: '需修订',
  completed: '复核通过',
  stopped: '已停止',
} as const

export type ResearchPhase = keyof typeof researchLabels

/** Only a pointer and a change indicator travel in the work list. */
export interface ResearchStatus {
  runId: string
  phase: ResearchPhase
  stepId: string
  reviewAttempt?: number
}

export interface ResearchDetails extends ResearchStatus {
  workflowId: string
  revision: number
  current: boolean
  goal: string
  plan: string[]
  acceptance: string
  trial: boolean
  review?: { approved: boolean; summary: string; evidence: string[] }
}

export function researchStatus(raw?: ResearchStatus): ResearchStatus | undefined {
  if (!raw || typeof raw.runId !== 'string' || !raw.runId || typeof raw.stepId !== 'string'
    || !Object.hasOwn(researchLabels, raw.phase)) return
  return { runId: raw.runId, stepId: raw.stepId, phase: raw.phase,
    ...(typeof raw.reviewAttempt === 'number' ? { reviewAttempt: raw.reviewAttempt } : {}) }
}

/** A failed click in another window must not leave a warning on a later verdict. */
export function sameResearchState(a: ResearchDetails, b: ResearchDetails) {
  return a.runId === b.runId && a.current === b.current && a.phase === b.phase
    && a.stepId === b.stepId && a.reviewAttempt === b.reviewAttempt
}

/** Never offer a control for another turn, a superseded step or a rejected verdict. */
export function researchAction(run: {
  id: string; status: string; research?: ResearchDetails | null
  steps: readonly { id: string; status: string; kind: string; sandboxRequest?: string }[]
}) {
  const info = run.research
  if (!info?.current || info.runId !== run.id) return null
  const step = run.steps.at(-1)
  if (!step || info.stepId !== step.id || step.sandboxRequest) return null
  if (info.phase === 'approval' && run.status === 'approval' && step.kind === 'approval' && step.status === 'approval') return 'decide'
  if (info.phase === 'failed' && run.status === 'failed' && step.status === 'failed' && step.kind !== 'approval') return 'retry'
  if (info.phase === 'review_failed' && run.status === 'done' && info.reviewAttempt) return 'review'
  if ((info.phase === 'review_pending' || info.phase === 'reviewing') && run.status === 'done') return 'stop'
  if (info.phase === 'executing' && run.status === 'running') return 'stop'
  return null
}
