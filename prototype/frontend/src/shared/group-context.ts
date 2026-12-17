/** Group-confirmed goals, constraints and decisions. Backend keeps exact excerpts from source messages. */
export const GROUP_CONTEXT_KINDS = ['goal', 'constraint', 'decision'] as const
export type GroupContextKind = (typeof GROUP_CONTEXT_KINDS)[number]

export const GROUP_CONTEXT_KIND_LABELS: Record<GroupContextKind, string> = {
  goal: '目标',
  constraint: '约束',
  decision: '决定',
}

export interface GroupContextItem {
  id: string
  kind: GroupContextKind
  text: string
  source_message_id: string
  status: string
  replaces_id: string | null
  created_at: string
}

export interface GroupContextInput {
  kind: GroupContextKind
  source_message_id: string
  text?: string
  replaces_id?: string
}

export interface GroupContextSource {
  id: string
  sequence: number
  role: string
  bot_id: string | null
  text: string
  created_at: string
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)

export function normalizeGroupContextItem(raw: unknown): GroupContextItem {
  const row = record(raw)
  const kind = text(row.kind)
  return {
    id: text(row.id),
    kind: kind as GroupContextKind,
    text: text(row.text),
    source_message_id: text(row.source_message_id),
    status: text(row.status, 'active'),
    replaces_id: typeof row.replaces_id === 'string' && row.replaces_id ? row.replaces_id : null,
    created_at: text(row.created_at),
  }
}

export function normalizeGroupContextItems(raw: unknown): GroupContextItem[] {
  const response = record(raw)
  const items = Array.isArray(response.items) ? response.items : Array.isArray(raw) ? raw : []
  return items.map(normalizeGroupContextItem)
}

export function normalizeGroupContextSource(raw: unknown): GroupContextSource {
  const row = record(raw)
  return {
    id: text(row.id),
    sequence: typeof row.sequence === 'number' ? row.sequence : 0,
    role: text(row.role),
    bot_id: typeof row.bot_id === 'string' ? row.bot_id : null,
    text: text(row.text),
    created_at: text(row.created_at),
  }
}

/** A confirmation excerpt must be one contiguous substring of the source message. */
export function validGroupContextExcerpt(sourceText: string, excerpt: string): boolean {
  return excerpt.length > 0 && excerpt.length <= 800 && sourceText.includes(excerpt)
}
