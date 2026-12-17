import { asRecord, fieldNumber, fieldText, itemTextAtVersion, type VotingRecord, type VotingSession } from '@shared/voting'
import { Icon } from '../../components/Icon'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'

export const replyDisposition = (row: VotingRecord) => {
  if (row.unanswered === true && fieldText(row, 'disposition') !== 'unclarified') return '未回复'
  const disposition = fieldText(row, 'disposition')
  if (disposition === 'clarify') return '澄清'
  if (disposition === 'decline') return '不采纳'
  if (disposition === 'unclarified') return '未澄清'
  return ''
}

export const replyDispositionTone = (row: VotingRecord) =>
  fieldText(row, 'disposition') === 'unclarified' ? 'attention' as const : 'secondary' as const

/** Versioned post-reply edits, with the original and final text visible before the optional inline diff. */
export function VotingRevisions({ session, compact = false }: { session: VotingSession; compact?: boolean }) {
  if (!session.revisions.length) return null
  return (
    <section className={`voting-revisions${compact ? ' compact' : ''}`} aria-label="条目修订记录">
      <HStack gap={7} className="voting-revision-heading">
        <Icon name="arrow.triangle.2.circlepath" size={13} color="var(--secondary)" />
        <Text size="caption" weight="semibold">修订记录</Text>
        <Text size="footnote" tone="tertiary" tabular>{session.revisions.length}</Text>
      </HStack>
      <VStack gap={8}>
        {session.revisions.map((revision, index) => {
          const itemId = fieldText(revision, 'item_id')
          const from = Math.max(1, fieldNumber(revision, 'from_version', 1))
          const to = Math.max(from + 1, fieldNumber(revision, 'to_version', from + 1))
          const before = fieldText(revision, 'before') || itemTextAtVersion(session, itemId, from)
          const after = fieldText(revision, 'after') || itemTextAtVersion(session, itemId, to)
          const author = session.participants.find((participant) => participant.id === fieldText(revision, 'author_id'))
          const at = fieldText(revision, 'at')
          return (
            <article key={fieldText(revision, 'reply_id') || itemId + ':' + index} className="voting-revision">
              <HStack gap={7} wrap align="baseline">
                <Text size="caption" weight="semibold">{author?.name ?? '条目作者'}</Text>
                <span className="voting-version-pill">v{from} → v{to}</span>
                {at ? <Text size="footnote" tone="tertiary">{new Date(at).toLocaleString('zh-CN')}</Text> : null}
              </HStack>
              <div className="voting-revision-compare">
                <div className="voting-revision-side before"><Text size="footnote" tone="tertiary">原文 v{from}</Text><Text size="caption" className="selectable">{before}</Text></div>
                <div className="voting-revision-side after"><Text size="footnote" tone="tertiary">终稿 v{to}</Text><Text size="caption" className="selectable">{after}</Text></div>
              </div>
              <details className="voting-revision-diff">
                <summary>逐段 diff</summary>
                <div>
                  {Array.isArray(revision.diff) ? revision.diff.map((part, partIndex) => {
                    const row = asRecord(part)
                    const op = fieldText(row, 'op')
                    return <span key={partIndex} className={`revision-op ${op || 'equal'}`} title={op}>
                      {fieldText(row, 'before') ? <del>{fieldText(row, 'before')}</del> : null}
                      {fieldText(row, 'after') ? <ins>{fieldText(row, 'after')}</ins> : null}
                    </span>
                  }) : <Text size="footnote" tone="tertiary">无逐字变化记录。</Text>}
                </div>
              </details>
            </article>
          )
        })}
      </VStack>
    </section>
  )
}
