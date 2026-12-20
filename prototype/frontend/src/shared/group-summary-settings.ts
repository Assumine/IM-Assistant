/** Global settings for automatic group-chat summaries. */
export interface GroupSummarySettings {
  enabled: boolean
  model_id: string | null
  recent_rounds: number
  batch_rounds: number
}

export interface GroupSummaryModel {
  id: string
  name: string
  demo?: boolean
}

export const GROUP_SUMMARY_DEFAULTS: GroupSummarySettings = {
  enabled: true,
  model_id: null,
  recent_rounds: 10,
  batch_rounds: 10,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeGroupSummarySettings(raw: unknown): GroupSummarySettings {
  const source = isRecord(raw) && isRecord(raw.settings) ? raw.settings : isRecord(raw) ? raw : {}
  const recent = source.recent_rounds
  const batch = source.batch_rounds
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : GROUP_SUMMARY_DEFAULTS.enabled,
    model_id: typeof source.model_id === 'string' && source.model_id ? source.model_id : null,
    recent_rounds: typeof recent === 'number' && Number.isInteger(recent) ? recent : GROUP_SUMMARY_DEFAULTS.recent_rounds,
    batch_rounds: typeof batch === 'number' && Number.isInteger(batch) ? batch : GROUP_SUMMARY_DEFAULTS.batch_rounds,
  }
}

export function parseGroupSummaryRounds(value: string, label: string, max: number): { value: number } | { error: string } {
  if (!/^\d+$/.test(value.trim())) return { error: `${label}必须为 1 至 ${max} 的整数` }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return { error: `${label}必须为 1 至 ${max} 的整数` }
  return { value: parsed }
}
