import { useMemo } from 'react'
import { annotationKindLabel, diffCharacters, revisedSpanText, type ProposalAnnotation } from '@shared/proposal'

function characterCount(text: string) {
  return Array.from(text).length
}

export function CharacterDiffView({ before, after, label = '逐字对照', compact = false }: {
  before: string
  after: string
  label?: string
  compact?: boolean
}) {
  const diff = useMemo(() => diffCharacters(before, after), [before, after])
  const addedCount = characterCount(diff.added)
    + diff.modified.reduce((total, part) => total + characterCount(part.after), 0)
  const deletedCount = characterCount(diff.deleted)
    + diff.modified.reduce((total, part) => total + characterCount(part.before), 0)

  if (!diff.changed) {
    return (
      <div className={`proposal-char-diff${compact ? ' compact' : ''}`}>
        <div className="proposal-diff-unchanged">{label}：无新增或删除</div>
      </div>
    )
  }

  return (
    <div className={`proposal-char-diff${compact ? ' compact' : ''}`}>
      <div className="proposal-diff-compare">
        <div className="proposal-diff-head">
          <span className="proposal-diff-title">{label}</span>
          <span className="proposal-diff-counts">
            {deletedCount ? <span className="deleted">删除 {deletedCount} 字</span> : null}
            {addedCount ? <span className="added">新增 {addedCount} 字</span> : null}
          </span>
        </div>
        <div className="proposal-diff-grid">
          <div className="proposal-diff-row original">
            <span className="proposal-diff-row-label">原文</span>
            <div className="proposal-diff-row-text" aria-label={`原文：${before}`}>
              {diff.parts.map((part, index) => {
                if (part.kind === 'equal') return <span key={index}>{part.text}</span>
                if (part.kind === 'modified') return <del key={index} className="char-deleted">{part.before}</del>
                if (part.kind === 'deleted') return <del key={index} className="char-deleted">{part.text}</del>
                return null
              })}
            </div>
          </div>
          <div className="proposal-diff-row revised">
            <span className="proposal-diff-row-label">改为</span>
            <div className="proposal-diff-row-text" aria-label={`改为：${after}`}>
              {diff.parts.map((part, index) => {
                if (part.kind === 'equal') return <span key={index}>{part.text}</span>
                if (part.kind === 'modified') return <ins key={index} className="char-added">{part.after}</ins>
                if (part.kind === 'added') return <ins key={index} className="char-added">{part.text}</ins>
                return null
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function ProposalAnnotationRewrite({ annotation, sentenceText }: {
  annotation: ProposalAnnotation
  sentenceText: string
}) {
  const originalText = annotation.anchors.length
    ? annotation.anchors.map((anchor) => anchor.text).join('')
    : sentenceText
  const modifiedText = annotation.suggestion.trim()
  const span = annotation.span
  const validSpan = Boolean(
    span
    && span.start >= 0
    && span.end > span.start
    && span.end <= originalText.length
    && (!span.text || originalText.slice(span.start, span.end) === span.text),
  )
  const partialSpan = validSpan && span && (span.start > 0 || span.end < originalText.length)
  const beforeText = partialSpan && span ? (span.text || originalText.slice(span.start, span.end)) : originalText
  const afterText = partialSpan && span ? revisedSpanText(originalText, span, modifiedText).trim() : modifiedText

  return (
    <section className="proposal-annotation-part suggestion">
      <div className="proposal-annotation-part-head">
        <span className="proposal-part-label">{partialSpan ? '建议改为 · 分句' : '建议改为'}</span>
        {partialSpan && span ? <span className="proposal-span-chip">{span.text}</span> : null}
      </div>
      {afterText ? (
        <CharacterDiffView before={beforeText} after={afterText} label="逐字对照" compact />
      ) : (
        <div className="proposal-note-no-rewrite">未填写修改后的正文</div>
      )}
    </section>
  )
}

export function ProposalAnnotationContent({ annotation, sentenceText }: {
  annotation: ProposalAnnotation
  sentenceText: string
}) {
  return (
    <div className="proposal-annotation-sections">
      {annotation.text ? (
        <section className="proposal-annotation-part question">
          <div className="proposal-annotation-part-head">
            <span className="proposal-part-label">{annotationKindLabel(annotation.kind)}</span>
          </div>
          <div className="proposal-part-text">{annotation.text}</div>
        </section>
      ) : null}
      {annotation.basis ? (
        <section className="proposal-annotation-part basis">
          <div className="proposal-annotation-part-head">
            <span className="proposal-part-label">依据</span>
          </div>
          <div className="proposal-part-text muted">{annotation.basis}</div>
        </section>
      ) : null}
      {annotation.new_problem ? (
        <section className="proposal-annotation-part basis">
          <div className="proposal-annotation-part-head">
            <span className="proposal-part-label">新增问题</span>
          </div>
          <div className="proposal-part-text muted">{annotation.new_problem}</div>
        </section>
      ) : null}
      <ProposalAnnotationRewrite annotation={annotation} sentenceText={sentenceText} />
    </div>
  )
}
