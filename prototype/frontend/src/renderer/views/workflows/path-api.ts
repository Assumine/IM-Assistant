import type { HostClient } from '../../client/host-client'

export type PathStepKind = 'trigger' | 'tool' | 'reason' | 'python' | 'condition' | 'approval' | 'output'

export interface PathRetry {
  max: number
  backoff: 'exp' | 'fixed'
}

export interface PathStep {
  id: string
  kind: PathStepKind
  next?: string
  out?: string
  input_schema?: Record<string, unknown>
  tool?: string
  params?: Record<string, unknown>
  timeout_ms?: number
  retry?: PathRetry
  on_error?: 'abort'
  task?: string
  input?: Record<string, unknown>
  out_schema?: Record<string, unknown>
  output_schema?: Record<string, unknown>
  code?: string
  code_sha256?: string
  memory_limit?: number
  imports_allow?: string[]
  network?: false
  fs_write?: false
  on?: string
  op?: 'empty' | 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains'
  value?: unknown
  yes?: string
  no?: string
  message?: string
  from?: string
}

export interface PathDefinition {
  id: string
  title: string
  bind_bot: string
  steps: PathStep[]
  revision: number
  updated_at: number
}

export interface PathDraft {
  id?: string
  title: string
  bind_bot: string
  steps: PathStep[]
  revision?: number
}

export type PathRunStatus = 'running' | 'approval' | 'failed' | 'done' | 'stopped' | 'rejected'

export interface PathRunSummary {
  id: string
  path_id: string
  title: string
  bind_bot: string
  status: PathRunStatus
  started_at: number
  updated_at: number
  error: string | null
  warnings: string[]
  request_id: string
}

export interface PathRunStep {
  step_id: string
  kind: PathStepKind
  status: string
  tool?: string
  version?: string
  action?: string
  params_hash: string | null
  input_sha256?: string | null
  output_hash?: string | null
  output_sha256?: string | null
  code_sha256?: string | null
  failure_class?: string | null
  elapsed_ms: number
  summary: string
  nondeterministic: boolean
  attempt: number
  error: string | null
  failures?: { attempt: number; elapsed_ms: number; error: string }[]
  message?: string
  output?: unknown
}

export interface PathPluginVersion {
  name: string
  version: string
  sha256: string
  action?: string
}

export interface PathRun extends PathRunSummary {
  input?: unknown
  result?: unknown
  path?: PathDefinition
  versions: Record<string, PathPluginVersion>
  steps: PathRunStep[]
}

export interface PathsSnapshot {
  paths: PathDefinition[]
  runs: PathRunSummary[]
}

export interface PathPreflight {
  ok: true
  warnings: string[]
  versions: Record<string, PathPluginVersion>
}

export const fetchPaths = (client: HostClient) => client.call<PathsSnapshot>('paths')

export const fetchPathRuns = (client: HostClient, id: string) =>
  client.call<{ runs: PathRunSummary[] }>('pathRuns', { id })

export const savePath = (client: HostClient, draft: PathDraft) =>
  client.call<{ path: PathDefinition }>('savePath', draft)

export const deletePath = (client: HostClient, id: string) =>
  client.call<{ ok: true }>('deletePath', { id })

export const preflightPath = (client: HostClient, id: string, revision: number, input: unknown) =>
  client.call<PathPreflight>('preflightPath', { id, revision, input })

export const startPathRun = (client: HostClient, id: string, revision: number, input: unknown, requestId: string) =>
  client.call<{ run: PathRun }>('startPathRun', { id, revision, input, request_id: requestId })

export const fetchPathRun = (client: HostClient, id: string) =>
  client.call<{ run: PathRun }>('pathRun', { id })

export const actOnPathRun = (client: HostClient, id: string, action: 'retry' | 'stop' | 'decision', payload: Record<string, unknown> = {}) =>
  client.call<{ run: PathRun }>('pathRunAction', { id, action, payload })
