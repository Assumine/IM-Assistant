import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { Bot } from '@shared/models'
import {
  activityStateLabel,
  activeSentences,
  annotationKindLabel,
  annotationStatusLabel,
  annotationStatusTone,
  composeSpanRevision,
  cycleLabel,
  findIssue,
  findSentence,
  formatDateTime,
  isProcessedIssue,
  issueStatusLabel,
  singleSentenceError,
  splitSentenceClauses,
  truncateText,
  type AnnotationKind,
  type ProposalAnchor,
  type ProposalAnnotation,
  type ProposalSentence,
  type ProposalSnapshot,
  type SentenceClause,
} from '@shared/proposal'
import { Button, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import type { RunProposalAction } from './proposal-api'
import { ActorTag, actorName } from './ProposalActor'
import { IssueDiscussionTrigger } from './ProposalDiscussionPopover'
import { CharacterDiffView, ProposalAnnotationContent } from './ProposalTextDiff'

interface ProposalBodyProps {
  proposal: ProposalSnapshot
  members: Bot[]
  busy: string | null
  runAction: RunProposalAction
  expandedSentenceId: string | null
  setExpandedSentenceId: Dispatch<SetStateAction<string | null>>
  onOpenIssue: (issueId: string) => void
}

interface SentenceEdit {
  sentenceId: string
  version: number
  text: string
}

const isFinishedAnnotation = (status: string) => status === 'reanchored' || status === 'resolved'

export function ProposalBody({
  proposal,
  members,
  busy,
  runAction,
  expandedSentenceId,
  setExpandedSentenceId,
  onOpenIssue,
}: ProposalBodyProps) {
  const active = useMemo(() => activeSentences(proposal), [proposal])
  const activeIds = useMemo(() => new Set(active.map((sentence) => sentence.id)), [active])
  const anchorCache = useRef(new Map<string, ProposalAnchor>())

  const [editing, setEditing] = useState<SentenceEdit | null>(null)
  const [editError, setEditError] = useState('')
  const [paragraphText, setParagraphText] = useState('')
  const [paragraphError, setParagraphError] = useState('')
  const [composerFor, setComposerFor] = useState<string | null>(null)
  const [annotationKind, setAnnotationKind] = useState<AnnotationKind>('challenge')
  const [annotationText, setAnnotationText] = useState('')
  const [annotationBasis, setAnnotationBasis] = useState('')
  const [suggestionText, setSuggestionText] = useState('')
  const [linkIssueId, setLinkIssueId] = useState('')
  const [newProblem, setNewProblem] = useState('')
  const [annotationError, setAnnotationError] = useState('')
  const [targetClause, setTargetClause] = useState<SentenceClause | null>(null)

  const draftRunning = proposal.activity.draft?.state === 'running'
  const canEditDraft = proposal.phase === 'draft' && !draftRunning
  const draftActivity = proposal.activity.draft ?? null
  const activeParagraphCount = proposal.paragraphs.filter((paragraph) => paragraph.sentences.some((sentence) => sentence.state === 'active')).length

  const annotationsBySentence = useMemo(() => {
    const map = new Map<string, ProposalAnnotation[]>()
    for (const annotation of [...proposal.annotations].reverse()) {
      for (const sentenceId of new Set(annotation.sentence_ids)) {
        const previous = map.get(sentenceId) ?? []
        previous.push(annotation)
        map.set(sentenceId, previous)
      }
    }
    return map
  }, [proposal.annotations])

  const orphanNotes = useMemo(
    () => proposal.annotations.filter((annotation) => !isFinishedAnnotation(annotation.status) && !annotation.sentence_ids.some((id) => activeIds.has(id))),
    [proposal.annotations, activeIds],
  )

  const expandedSentence = expandedSentenceId ? findSentence(proposal, expandedSentenceId) : null
  const expandedActive = expandedSentence && expandedSentence.state === 'active' ? expandedSentence : null
  const expandedAnnotations = expandedActive
    ? [...(annotationsBySentence.get(expandedActive.id) ?? [])].sort((a, b) => Number(isFinishedAnnotation(a.status)) - Number(isFinishedAnnotation(b.status)))
    : []
  const composerMounted = Boolean(expandedActive && composerFor === expandedActive.id)
  const composerAnchor = expandedActive
    ? anchorCache.current.get(expandedActive.id) ?? { id: expandedActive.id, text: expandedActive.text, version: expandedActive.version }
    : null
  const composerOriginalText = composerAnchor?.text ?? expandedActive?.text ?? ''
  const composerClauses = composerMounted ? splitSentenceClauses(composerOriginalText) : []
  const partialClause = Boolean(targetClause && (targetClause.start > 0 || targetClause.end < composerOriginalText.length))
  const linkableIssues = expandedActive
    ? proposal.issues.filter((issue) => isProcessedIssue(issue) && issue.sentence_ids.includes(expandedActive.id))
    : []
  const linkedIssue = linkableIssues.find((issue) => issue.id === linkIssueId) ?? null
  const ownerOrphanNotes = orphanNotes.filter((annotation) => annotation.author_id === 'owner')

  useEffect(() => {
    if (editing && !activeIds.has(editing.sentenceId)) setEditing(null)
  }, [activeIds, editing])

  useEffect(() => {
    if (!expandedSentenceId || !activeIds.has(expandedSentenceId)) {
      anchorCache.current.clear()
      setComposerFor((previous) => (previous === null ? previous : null))
      return
    }
    for (const id of [...anchorCache.current.keys()]) {
      if (id !== expandedSentenceId) anchorCache.current.delete(id)
    }
    setComposerFor((previous) => (previous && previous !== expandedSentenceId ? null : previous))
  }, [expandedSentenceId, activeIds])

  function resetComposer() {
    setAnnotationText('')
    setAnnotationBasis('')
    setSuggestionText('')
    setTargetClause(null)
    setLinkIssueId('')
    setNewProblem('')
    setAnnotationError('')
  }

  function closeComposer() {
    setComposerFor(null)
    resetComposer()
  }

  function cancelComposer(sentenceId: string) {
    closeComposer()
    if ((annotationsBySentence.get(sentenceId)?.length ?? 0) === 0) {
      anchorCache.current.delete(sentenceId)
      setExpandedSentenceId((previous) => (previous === sentenceId ? null : previous))
    }
  }

  function toggleSentence(sentence: ProposalSentence) {
    if (expandedSentenceId === sentence.id) {
      anchorCache.current.delete(sentence.id)
      setExpandedSentenceId(null)
      if (composerFor === sentence.id) closeComposer()
      return
    }
    anchorCache.current.clear()
    anchorCache.current.set(sentence.id, { id: sentence.id, text: sentence.text, version: sentence.version })
    setExpandedSentenceId(sentence.id)
    if (composerFor) closeComposer()
  }

  function openComposerFromRow(sentence: ProposalSentence) {
    anchorCache.current.clear()
    anchorCache.current.set(sentence.id, { id: sentence.id, text: sentence.text, version: sentence.version })
    setExpandedSentenceId(sentence.id)
    openComposer(sentence)
  }

  function openComposer(sentence: ProposalSentence) {
    if (!anchorCache.current.has(sentence.id)) {
      anchorCache.current.set(sentence.id, { id: sentence.id, text: sentence.text, version: sentence.version })
    }
    setComposerFor(sentence.id)
    setAnnotationKind('challenge')
    setAnnotationText('')
    setAnnotationBasis('')
    setSuggestionText(sentence.text)
    setTargetClause(null)
    setLinkIssueId('')
    setNewProblem('')
    setAnnotationError('')
  }

  function selectComposerClause(clause: SentenceClause | null) {
    const nextClause = clause && (clause.start > 0 || clause.end < composerOriginalText.length) ? clause : null
    setTargetClause(nextClause)
    setSuggestionText(nextClause ? nextClause.text : composerOriginalText)
    setAnnotationError('')
  }

  function startEdit(sentence: ProposalSentence) {
    if (!canEditDraft) return
    if (expandedSentenceId === sentence.id) {
      anchorCache.current.clear()
      setExpandedSentenceId(null)
      if (composerFor === sentence.id) closeComposer()
    }
    setEditError('')
    setEditing({ sentenceId: sentence.id, version: sentence.version, text: sentence.text })
  }

  async function saveEdit() {
    if (!editing) return
    const error = singleSentenceError(editing.text)
    if (error) {
      setEditError(error)
      return
    }
    const ok = await runAction('replace_draft', {
      sentence_id: editing.sentenceId,
      version: editing.version,
      text: editing.text.trim(),
    }, `已更新句子至 v${editing.version + 1}`)
    if (ok) {
      setEditing(null)
      setEditError('')
    }
  }

  async function addParagraph() {
    const text = paragraphText.trim()
    if (!text) {
      setParagraphError('请输入段落内容')
      return
    }
    if (text.length > 5000) {
      setParagraphError('单个段落最多 5000 字')
      return
    }
    setParagraphError('')
    const ok = await runAction('paragraph', { text }, '已添加草稿段落')
    if (ok) setParagraphText('')
  }

  async function startDrafting() {
    await runAction('start_drafting', {}, draftActivity && draftActivity.state !== 'complete' ? '已继续自动起草' : '已开始自动起草')
  }

  async function submitAnnotation() {
    if (!expandedActive || !composerAnchor) {
      setAnnotationError('请先展开要修改的句子')
      return
    }
    const suggestionInput = suggestionText.trim()
    const text = annotationText.trim()
    const basis = annotationBasis.trim()
    if (!suggestionInput) {
      setAnnotationError(partialClause ? '请填写修改后的分句' : '请填写修改后的正文')
      return
    }
    const span = partialClause && targetClause ? {
      sentence_id: expandedActive.id,
      start: targetClause.start,
      end: targetClause.end,
      text: targetClause.text,
      version: composerAnchor.version,
      replacement: suggestionInput,
    } : null
    const suggestion = (span ? composeSpanRevision(composerOriginalText, span, suggestionInput) : suggestionInput).trim()
    if (suggestionInput.length > 4000 || suggestion.length > 4000) {
      setAnnotationError(partialClause ? '分句与整句均不能超过 4000 字' : '修改后的正文最多 4000 字')
      return
    }
    if (!text) {
      setAnnotationError(annotationKind === 'challenge' ? '请填写质疑说明' : '请填写补充说明')
      return
    }
    if (!basis) {
      setAnnotationError('请填写依据')
      return
    }
    if (text.length > 2000 || basis.length > 2000) {
      setAnnotationError('说明与依据最多 2000 字')
      return
    }
    if (linkedIssue && newProblem.trim().length > 2000) {
      setAnnotationError('此前未覆盖的新问题最多 2000 字')
      return
    }
    const ok = await runAction('annotate', {
      sentence_ids: [expandedActive.id],
      kind: annotationKind,
      text,
      basis,
      suggestion,
      anchors: [composerAnchor],
      ...(span ? { span } : {}),
      ...(linkedIssue ? { issue_id: linkedIssue.id, new_problem: newProblem.trim() || basis } : {}),
    }, linkedIssue ? '已关联原议题并提交为新的复核意见，原记录保持不变' : span ? '分句修改建议已提交' : '修改建议已提交')
    if (ok) closeComposer()
  }

  async function reanchor(annotation: ProposalAnnotation, targetSentenceId: string) {
    await runAction('reanchor', {
      annotation_id: annotation.id,
      sentence_ids: [targetSentenceId],
    }, '已重新定位注释；原注释与历史仍保留')
  }

  const annotationDestination = proposal.phase === 'review_collect'
    ? '本轮复核清单'
    : ['review', 'frozen', 'published'].includes(proposal.phase)
      ? '后续待办'
      : proposal.phase === 'discussion'
        ? '讨论或复核'
        : '当前正文评阅'

  return (
    <div className="proposal-tab-content proposal-body-tab">
      {proposal.phase === 'draft' ? (
        <div className={`proposal-card proposal-draft-card${draftActivity ? ` ${draftActivity.state}` : ''}`}>
          <div className="proposal-section-head">
            <div>
              <div className="proposal-card-title">自动起草</div>
              <div className="proposal-field-hint">主写：{actorName(proposal.writer_id, members)} · 每轮最多新增 {proposal.draft_paragraphs} 段</div>
            </div>
            <span className={`proposal-status-pill ${draftRunning ? 'accent' : draftActivity?.state === 'failed' || draftActivity?.state === 'interrupted' ? 'danger' : draftActivity?.state === 'complete' ? 'success' : 'neutral'}`}>
              {draftActivity ? activityStateLabel(draftActivity.state) : '尚未开始'}
            </span>
          </div>
          {draftActivity ? (
            <div className={`proposal-draft-state ${draftActivity.state}`}>
              {draftRunning ? <Spinner size={13} /> : <Icon name={draftActivity.state === 'complete' ? 'checkmark.circle' : 'exclamationmark.triangle'} size={14} />}
              <div className="proposal-draft-state-copy">
                <div>
                  {draftRunning
                    ? `主写 Bot 正在逐段起草；当前正文已有 ${activeParagraphCount} 段。`
                    : draftActivity.state === 'complete'
                      ? `自动起草轮次已完成；当前正文已有 ${activeParagraphCount} 段。`
                      : `自动起草${activityStateLabel(draftActivity.state)}；已完成段落已保留，当前正文共 ${activeParagraphCount} 段。`}
                </div>
                {draftActivity.reason ? <div className="proposal-activity-reason">{draftActivity.reason}</div> : null}
                {draftActivity.started_at ? <div className="proposal-field-hint">开始于 {formatDateTime(draftActivity.started_at)}</div> : null}
              </div>
            </div>
          ) : (
            <div className="proposal-empty-inline">
              {proposal.auto_advance !== false
                ? '系统会自动安排主写起草，你也可以直接手动添加段落。'
                : '尚未开始自动起草。你可以直接手动添加段落，也可以请主写 Bot 生成。'}
            </div>
          )}
          {proposal.auto_advance !== false ? (
            draftActivity?.state === 'failed' || draftActivity?.state === 'interrupted' ? (
              <div className="proposal-inline-actions">
                <Button kind="secondary" disabled={draftRunning || Boolean(busy)} onClick={() => void startDrafting()}>重试自动起草</Button>
                {draftRunning ? <span className="proposal-field-hint">运行期间人工修改正文会使本轮任务失败；已完成的段落会保留。</span> : null}
              </div>
            ) : draftActivity ? (
              <div className="proposal-field-hint">
                {draftActivity.state === 'complete' ? '自动起草已完成，确认后进入全文阅读。' : '主写会自动逐段起草；已完成的段落会实时开放评阅。'}
              </div>
            ) : (
              <details className="proposal-owner-discussion">
                <summary>手动启动自动起草</summary>
                <div className="proposal-inline-actions">
                  <Button kind="secondary" disabled={draftRunning || Boolean(busy)} onClick={() => void startDrafting()}>开始自动起草</Button>
                  <span className="proposal-field-hint">自动流程通常会直接启动；仅在需要手动补跑时使用。</span>
                </div>
              </details>
            )
          ) : (
            <div className="proposal-inline-actions">
              <Button kind="secondary" disabled={draftRunning || Boolean(busy)} onClick={() => void startDrafting()}>
                {draftRunning ? '正在起草…' : draftActivity && draftActivity.state !== 'complete' ? '继续自动起草' : '开始自动起草'}
              </Button>
              {draftRunning ? <span className="proposal-field-hint">运行期间人工修改正文会使本轮任务失败；已完成的段落会保留。</span> : null}
            </div>
          )}
        </div>
      ) : null}

      {orphanNotes.length ? (
        <div className="proposal-orphan-notice">
          <Icon name="exclamationmark.triangle" size={14} />
          <span>有 {orphanNotes.length} 条旧质疑的原句已删除。展开正文中的目标句子后，可在展开区重新定位。</span>
        </div>
      ) : null}

      {active.length ? (
        <div className="proposal-document" aria-label="方案正文">
          {proposal.paragraphs.map((paragraph, paragraphIndex) => {
            const visible = paragraph.sentences.filter((sentence) => sentence.state === 'active')
            if (!visible.length) return null
            return (
              <div key={paragraph.id} className="proposal-paragraph" data-paragraph={paragraphIndex + 1}>
                {visible.map((sentence) => {
                  if (editing?.sentenceId === sentence.id) {
                    const current = findSentence(proposal, sentence.id)
                    const changed = current && current.version !== editing.version
                    return (
                      <div key={sentence.id} className="proposal-sentence-editor">
                        <textarea
                          className="proposal-textarea"
                          rows={3}
                          maxLength={2500}
                          value={editing.text}
                          onChange={(event) => { setEditing({ ...editing, text: event.target.value }); setEditError('') }}
                          aria-label="修改句子"
                        />
                        {changed ? (
                          <div className="proposal-field-error">该句在服务端已更新为 v{current.version}。保存时会刷新冲突，请取消后重新编辑。</div>
                        ) : null}
                        {editError ? <div className="proposal-field-error">{editError}</div> : null}
                        <div className="proposal-inline-actions">
                          <span className="proposal-field-hint">当前 v{editing.version} · 单句修改须保持为一句</span>
                          <Button kind="secondary" disabled={Boolean(busy)} onClick={() => { setEditing(null); setEditError('') }}>取消</Button>
                          <Button kind="primary" disabled={Boolean(busy)} onClick={() => void saveEdit()}>保存修改</Button>
                        </div>
                      </div>
                    )
                  }
                  const expanded = expandedSentenceId === sentence.id
                  const relatedAnnotations = annotationsBySentence.get(sentence.id) ?? []
                  const openCount = relatedAnnotations.filter((annotation) => !isFinishedAnnotation(annotation.status)).length
                  const hasDiscussion = relatedAnnotations.length > 0
                  const showExpansion = expanded && (hasDiscussion || composerMounted)
                  return (
                    <div key={sentence.id} className="proposal-sentence-block">
                      {hasDiscussion ? (
                        <div className={`proposal-sentence-row${expanded ? ' expanded' : ''}`}>
                          <button
                            type="button"
                            className="proposal-sentence-row-button"
                            aria-expanded={expanded}
                            aria-controls={`proposal-sentence-panel-${sentence.id}`}
                            onClick={() => toggleSentence(sentence)}
                            title={expanded ? '收起质疑与修改' : '展开查看该句的质疑与修改'}
                          >
                            <span className="proposal-sentence-text">{sentence.text}</span>
                            <sup className="proposal-sentence-version">v{sentence.version}</sup>
                            <span
                              className={`proposal-sentence-note-count${openCount ? '' : ' resolved'}`}
                              title={`${relatedAnnotations.length} 条质疑或修改`}
                            >
                              {relatedAnnotations.length}
                            </span>
                            <Icon name={expanded ? 'chevron.up' : 'chevron.down'} size={11} color="var(--tertiary)" className="proposal-sentence-caret" />
                          </button>
                          {canEditDraft ? (
                            <button
                              type="button"
                              className="proposal-sentence-edit"
                              aria-label={`编辑句子 v${sentence.version}`}
                              title="编辑这一句"
                              onClick={() => startEdit(sentence)}
                            >
                              <Icon name="pencil" size={10} />
                            </button>
                          ) : null}
                        </div>
                      ) : (
                        <div className="proposal-sentence-row static">
                          <div className="proposal-sentence-static-main">
                            <span className="proposal-sentence-text">{sentence.text}</span>
                            <sup className="proposal-sentence-version">v{sentence.version}</sup>
                          </div>
                          <button
                            type="button"
                            className="proposal-sentence-inline-action"
                            aria-label={`对句子提出修改 v${sentence.version}`}
                            title="提出修改"
                            disabled={Boolean(busy)}
                            onClick={() => openComposerFromRow(sentence)}
                          >
                            <Icon name="plus" size={10} />
                          </button>
                          {canEditDraft ? (
                            <button
                              type="button"
                              className="proposal-sentence-edit"
                              aria-label={`编辑句子 v${sentence.version}`}
                              title="编辑这一句"
                              onClick={() => startEdit(sentence)}
                            >
                              <Icon name="pencil" size={10} />
                            </button>
                          ) : null}
                        </div>
                      )}

                      {showExpansion ? (
                        <div id={`proposal-sentence-panel-${sentence.id}`} className="proposal-sentence-expansion">
                          <div className="proposal-sentence-expansion-head">
                            <div className="proposal-sentence-expansion-title">
                              <span>质疑与修改</span>
                              <span className="proposal-count-pill">{expandedAnnotations.length}</span>
                            </div>
                            <div className="proposal-expansion-actions">
                              {composerMounted ? (
                                <button type="button" className="proposal-link-button" onClick={() => cancelComposer(sentence.id)}>取消编辑</button>
                              ) : (
                                <Button kind="secondary" className="proposal-compact-button" disabled={Boolean(busy)} onClick={() => openComposer(sentence)}>
                                  提出修改
                                </Button>
                              )}
                            </div>
                          </div>

                          {composerMounted ? (
                            <div className="proposal-sentence-composer">
                              <div className="proposal-sentence-composer-head">
                                <div className="proposal-subsection-title small">提出质疑或修改</div>
                                <div className="proposal-kind-switch" role="group" aria-label="意见类型">
                                  <button type="button" className={annotationKind === 'challenge' ? 'on' : ''} onClick={() => setAnnotationKind('challenge')}>质疑</button>
                                  <button type="button" className={annotationKind === 'addition' ? 'on' : ''} onClick={() => setAnnotationKind('addition')}>补充</button>
                                </div>
                              </div>

                              {composerClauses.length > 1 ? (
                                <div className="proposal-field">
                                  <span className="proposal-field-label">
                                    <span>分歧范围</span>
                                    <span className="proposal-field-count">最小到分句</span>
                                  </span>
                                  <div className="proposal-clause-picker" role="group" aria-label="选择分歧范围">
                                    <button
                                      type="button"
                                      className={`proposal-clause-option${targetClause ? '' : ' on'}`}
                                      aria-pressed={!targetClause}
                                      onClick={() => selectComposerClause(null)}
                                    >
                                      整句
                                    </button>
                                    {composerClauses.map((clause) => {
                                      const selected = Boolean(targetClause && targetClause.start === clause.start && targetClause.end === clause.end)
                                      return (
                                        <button
                                          key={`${clause.start}:${clause.end}`}
                                          type="button"
                                          className={`proposal-clause-option${selected ? ' on' : ''}`}
                                          aria-pressed={selected}
                                          title={clause.text}
                                          onClick={() => selectComposerClause(clause)}
                                        >
                                          {clause.text}
                                        </button>
                                      )
                                    })}
                                  </div>
                                  {partialClause ? <span className="proposal-field-hint">只改写所选分句，提交时仍保留整句上下文与版本锚点。</span> : null}
                                </div>
                              ) : null}
                              <label className="proposal-field">
                                <span className="proposal-field-label">
                                  <span>{partialClause ? '修改后的分句' : '修改后的正文'} <span className="proposal-required">*</span></span>
                                  <span className="proposal-field-count">{suggestionText.length}/4000</span>
                                </span>
                                <textarea
                                  className="proposal-textarea proposal-rewrite-input"
                                  rows={3}
                                  maxLength={4000}
                                  autoFocus
                                  value={suggestionText}
                                  placeholder={partialClause ? '直接改写所选分句，下方会实时显示这个分句的新增、修改和删除' : '直接改写这句话，下方会实时显示新增、修改和删除的字'}
                                  onChange={(event) => { setSuggestionText(event.target.value); setAnnotationError('') }}
                                />
                              </label>
                              <div className="proposal-composer-preview">
                                <CharacterDiffView
                                  before={partialClause && targetClause ? targetClause.text : composerOriginalText}
                                  after={suggestionText}
                                  label={partialClause ? '分句逐字对照' : '实时逐字对照'}
                                  compact
                                />
                              </div>

                              <label className="proposal-field">
                                <span className="proposal-field-label">
                                  <span>{annotationKind === 'challenge' ? '质疑说明' : '补充说明'} <span className="proposal-required">*</span></span>
                                  <span className="proposal-field-count">{annotationText.length}/2000</span>
                                </span>
                                <textarea
                                  className="proposal-textarea"
                                  rows={2}
                                  maxLength={2000}
                                  value={annotationText}
                                  placeholder={annotationKind === 'challenge' ? '说明改动原因或指出原文问题' : '补充事实、例子或验收要求'}
                                  onChange={(event) => { setAnnotationText(event.target.value); setAnnotationError('') }}
                                />
                              </label>
                              <label className="proposal-field">
                                <span className="proposal-field-label">
                                  <span>依据 <span className="proposal-required">*</span></span>
                                  <span className="proposal-field-count">{annotationBasis.length}/2000</span>
                                </span>
                                <textarea
                                  className="proposal-textarea"
                                  rows={2}
                                  maxLength={2000}
                                  value={annotationBasis}
                                  placeholder="说明为什么需要这项修改"
                                  onChange={(event) => { setAnnotationBasis(event.target.value); setAnnotationError('') }}
                                />
                              </label>

                              {linkableIssues.length ? (
                                <label className="proposal-field">
                                  <span className="proposal-field-label"><span>关联已处理议题（可选）</span></span>
                                  <select
                                    className="proposal-select"
                                    value={linkedIssue?.id ?? ''}
                                    onChange={(event) => { setLinkIssueId(event.target.value); setNewProblem(''); setAnnotationError('') }}
                                  >
                                    <option value="">创建新议题</option>
                                    {linkableIssues.map((issue) => (
                                      <option key={issue.id} value={issue.id}>{truncateText(issue.title, 24)} · {issueStatusLabel(issue.status)}</option>
                                    ))}
                                  </select>
                                </label>
                              ) : null}
                              {linkedIssue ? (
                                <label className="proposal-field">
                                  <span className="proposal-field-label">
                                    <span>此前未覆盖的新问题</span>
                                    <span className="proposal-field-count">{newProblem.length}/2000</span>
                                  </span>
                                  <input
                                    className="proposal-input"
                                    maxLength={2000}
                                    value={newProblem}
                                    placeholder="留空沿用依据；建议说明与原议题不同的新问题"
                                    onChange={(event) => { setNewProblem(event.target.value); setAnnotationError('') }}
                                  />
                                  <span className="proposal-field-hint">关联后会创建新的复核或待办记录，不覆盖原议题。</span>
                                </label>
                              ) : null}
                              {annotationError ? <div className="proposal-field-error">{annotationError}</div> : null}
                              <div className="proposal-inline-actions">
                                <span className="proposal-field-hint">提交后进入{annotationDestination}；修改稿和 diff 会直接显示在本句下方。</span>
                                <Button kind="primary" disabled={Boolean(busy)} onClick={() => void submitAnnotation()}>
                                  {busy === 'annotate' ? '正在提交…' : linkedIssue ? '提交为新的复核意见' : '提交修改建议'}
                                </Button>
                              </div>
                            </div>
                          ) : null}

                          {expandedAnnotations.length ? (
                            <div className="proposal-inline-note-list">
                              {expandedAnnotations.map((annotation) => (
                                <InlineAnnotationCard
                                  key={annotation.id}
                                  annotation={annotation}
                                  sentence={sentence}
                                  proposal={proposal}
                                  members={members}
                                  busy={Boolean(busy)}
                                  onReanchor={() => void reanchor(annotation, sentence.id)}
                                  onOpenIssue={onOpenIssue}
                                />
                              ))}
                            </div>
                          ) : !composerMounted ? (
                            <div className="proposal-inline-empty">暂无质疑或修改建议。点击“提出修改”可直接改写这一句。</div>
                          ) : null}

                          {ownerOrphanNotes.length ? (
                            <div className="proposal-reanchor-candidates">
                              <div className="proposal-field-label">
                                <span>待重新定位的旧质疑</span>
                                <span className="proposal-field-count">{ownerOrphanNotes.length} 条</span>
                              </div>
                              {ownerOrphanNotes.map((note) => (
                                <div key={note.id} className="proposal-reanchor-row">
                                  <span>{truncateText(note.text || note.basis || '旧质疑', 46)}</span>
                                  <Button kind="secondary" className="proposal-compact-button" disabled={Boolean(busy)} onClick={() => void reanchor(note, sentence.id)}>
                                    重定位到此句
                                  </Button>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="proposal-empty-state">
          <Icon name="doc.text" size={22} />
          <div className="proposal-empty-title">还没有正文</div>
          <div className="proposal-copy proposal-copy-muted">在「起草」阶段手动添加第一段，或让主写 Bot 自动起草。</div>
        </div>
      )}

      {proposal.phase === 'draft' ? (
        <details className="proposal-card proposal-section-disclosure proposal-draft-compose" open={activeParagraphCount === 0}>
          <summary>
            <span className="proposal-card-title">手动新增草稿段落</span>
            <span className="proposal-disclosure-meta">{activeParagraphCount ? '按需添加' : '还没有正文'}</span>
          </summary>
          <div className="proposal-section-disclosure-body">
            <textarea
              className="proposal-textarea"
              rows={3}
              maxLength={5000}
              value={paragraphText}
              disabled={!canEditDraft || Boolean(busy)}
              placeholder="输入完整段落。服务端会按句末标点与换行拆成可展开的句子。"
              onChange={(event) => { setParagraphText(event.target.value); setParagraphError('') }}
            />
            {paragraphError ? <div className="proposal-field-error">{paragraphError}</div> : null}
            {draftRunning ? <div className="proposal-field-hint">自动起草运行中，正文修改已锁定；结束或等待本轮完成后再编辑。</div> : null}
            <div className="proposal-inline-actions">
              <span className="proposal-field-hint">{paragraphText.length}/5000</span>
              <Button kind="secondary" disabled={!canEditDraft || Boolean(busy)} onClick={() => void addParagraph()}>添加段落</Button>
            </div>
          </div>
        </details>
      ) : null}
    </div>
  )
}

function InlineAnnotationCard({ annotation, sentence, proposal, members, busy, onReanchor, onOpenIssue }: {
  annotation: ProposalAnnotation
  sentence: ProposalSentence
  proposal: ProposalSnapshot
  members: Bot[]
  busy: boolean
  onReanchor: () => void
  onOpenIssue: (issueId: string) => void
}) {
  const issue = findIssue(proposal, annotation.issue_id)
  const reanchorNeeded = annotation.status === 'needs_reanchor'
  const showStatus = annotation.status !== 'stale'
  const finished = isFinishedAnnotation(annotation.status)
  return (
    <article className={`proposal-inline-note${finished ? ' finished' : ''}`}>
      <div className="proposal-inline-note-head">
        <ActorTag actorId={annotation.author_id} members={members} size={18} />
        <span className={`proposal-tiny-badge kind-${annotation.kind}`}>{annotationKindLabel(annotation.kind)}</span>
        {showStatus ? <span className={`proposal-tiny-badge tone-${annotationStatusTone(annotation.status)}`}>{annotationStatusLabel(annotation.status)}</span> : null}
        <span className="proposal-annotation-cycle">{cycleLabel(annotation.cycle)}</span>
        <span className="proposal-annotation-time">{formatDateTime(annotation.at)}</span>
      </div>
      <ProposalAnnotationContent annotation={annotation} sentenceText={sentence.text} />
      <div className="proposal-inline-note-footer">
        {issue ? (
          <div className="proposal-inline-note-issue-actions">
            <button type="button" className="proposal-link-button" onClick={() => onOpenIssue(issue.id)}>
              查看议题 · {issueStatusLabel(issue.status)}
            </button>
            <IssueDiscussionTrigger
              proposal={proposal}
              issue={issue}
              members={members}
              onOpenIssue={onOpenIssue}
            />
          </div>
        ) : <span />}
        {reanchorNeeded && annotation.author_id === 'owner' ? (
          <Button kind="secondary" className="proposal-compact-button" disabled={busy} onClick={onReanchor}>
            确认定位到此句
          </Button>
        ) : reanchorNeeded ? (
          <span className="proposal-field-hint">等待作者 {actorName(annotation.author_id, members)} 重新定位</span>
        ) : null}
      </div>
    </article>
  )
}
