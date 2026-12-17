import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Bot } from '@shared/models'
import {
  GROUP_CONTEXT_KINDS,
  GROUP_CONTEXT_KIND_LABELS,
  validGroupContextExcerpt,
  type GroupContextItem,
  type GroupContextKind,
} from '@shared/group-context'
import { Button, IconButton, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Overlay'
import { useStore } from '../../store/context'
import { ActorTag, actorName } from '../proposals/ProposalActor'
import './group-context.css'

export interface GroupContextSelection {
  sourceMessageId: string
  text: string
}

function contextKindLabel(kind: string): string {
  return GROUP_CONTEXT_KIND_LABELS[kind as GroupContextKind] ?? kind
}

function contextStatusLabel(status: string): string {
  if (status === 'active') return '当前有效'
  if (status === 'superseded') return '已被替换'
  if (status === 'revoked') return '已撤销'
  return status
}

function sourcePreview(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length > 90 ? `${trimmed.slice(0, 90)}…` : trimmed
}

/** Small inline chooser shown above the composer after the user selects a message excerpt. */
export function GroupContextConfirmBar({ group, selection, onClose }: {
  group: Bot
  selection: GroupContextSelection
  onClose: () => void
}) {
  const store = useStore()
  const [kind, setKind] = useState<GroupContextKind>('goal')
  const [replacesId, setReplacesId] = useState('')
  const [items, setItems] = useState<GroupContextItem[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sourceText, setSourceText] = useState('')

  useEffect(() => {
    let stopped = false
    setKind('goal')
    setReplacesId('')
    setError('')
    setItems([])
    setSourceText('')
    void Promise.allSettled([
      store.groupContextItems(group.id),
      store.groupContextSource(group.id, selection.sourceMessageId),
    ]).then(([itemsResult, sourceResult]) => {
      if (stopped) return
      if (itemsResult.status === 'fulfilled') setItems(itemsResult.value)
      if (sourceResult.status === 'fulfilled') setSourceText(sourceResult.value.text)
    })
    return () => { stopped = true }
  }, [group.id, selection.sourceMessageId, store])

  const activeKindItems = useMemo(
    () => items.filter((item) => item.status === 'active' && item.kind === kind),
    [items, kind],
  )
  const excerptValid = sourceText ? validGroupContextExcerpt(sourceText, selection.text) : true

  async function confirm() {
    if (busy) return
    if (!excerptValid) {
      setError('确认内容必须是原消息中的连续原文，请重新选择原文摘录。')
      return
    }
    setBusy(true)
    setError('')
    try {
      await store.confirmGroupContext(group.id, {
        kind,
        source_message_id: selection.sourceMessageId,
        text: selection.text,
        ...(replacesId ? { replaces_id: replacesId } : {}),
      })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="group-context-confirm" role="region" aria-label="确认群聊上下文">
      <div className="group-context-confirm-head">
        <Icon name="checkmark.seal" size={13} color="var(--secondary)" />
        <span className="group-context-confirm-title">确认这段原文为群聊上下文</span>
        <button type="button" className="group-context-confirm-close" aria-label="取消确认" title="取消" onClick={onClose}>
          <Icon name="xmark" size={12} />
        </button>
      </div>
      <p className="group-context-confirm-text">{selection.text}</p>
      <div className="group-context-confirm-row" role="group" aria-label="确认项类型">
        {GROUP_CONTEXT_KINDS.map((option) => (
          <button
            key={option}
            type="button"
            className={`group-context-confirm-kind${kind === option ? ' on' : ''}`}
            onClick={() => { setKind(option); setReplacesId('') }}
          >
            {contextKindLabel(option)}
          </button>
        ))}
      </div>
      {activeKindItems.length ? (
        <label className="group-context-confirm-row" style={{ alignItems: 'center' }}>
          <span className="group-context-confirm-hint">替换同类旧项</span>
          <select
            className="proposal-select"
            value={replacesId}
            onChange={(event) => setReplacesId(event.target.value)}
            aria-label="替换同类旧确认项"
          >
            <option value="">不替换，新增一项</option>
            {activeKindItems.map((item) => (
              <option key={item.id} value={item.id}>{sourcePreview(item.text)}</option>
            ))}
          </select>
        </label>
      ) : null}
      {error ? <div className="group-context-error" role="alert">{error}</div> : null}
      <div className="group-context-confirm-actions">
        <span className="group-context-confirm-hint">仅保存原文连续摘录，不可改写</span>
        <Button kind="secondary" disabled={busy} onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={busy || !selection.text || !excerptValid} onClick={() => void confirm()}>
          {busy ? <Spinner size={11} /> : null}
          {busy ? '正在确认…' : '确认并加入上下文'}
        </Button>
      </div>
    </div>
  )
}

/** Side panel: confirmed items, source lookup, replacement and revocation. */
export function GroupContextPanel({ group, onClose, onLocate }: {
  group: Bot
  onClose: () => void
  onLocate?: (messageId: string) => void
}) {
  const store = useStore()
  const [items, setItems] = useState<GroupContextItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | GroupContextKind>('all')
  const [showHistory, setShowHistory] = useState(false)
  const [expandedSource, setExpandedSource] = useState<string | null>(null)
  const [sources, setSources] = useState<Record<string, { text: string; role: string; bot_id: string | null; sequence: number; created_at: string }>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const requestSeq = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current
    setLoading(true)
    setError('')
    try {
      const next = await store.groupContextItems(group.id)
      if (seq === requestSeq.current) setItems(next)
    } catch (reason) {
      if (seq === requestSeq.current) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [group.id, store])

  useEffect(() => { void refresh() }, [refresh])

  const activeCount = items.filter((item) => item.status === 'active').length
  const visible = items.filter((item) => (showHistory || item.status === 'active') && (kindFilter === 'all' || item.kind === kindFilter))

  async function toggleSource(item: GroupContextItem) {
    if (expandedSource === item.id) { setExpandedSource(null); return }
    setExpandedSource(item.id)
    if (sources[item.source_message_id]) return
    try {
      const source = await store.groupContextSource(group.id, item.source_message_id)
      setSources((current) => ({ ...current, [item.source_message_id]: source }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  async function revoke(item: GroupContextItem) {
    if (busyId) return
    setBusyId(item.id)
    setError('')
    try {
      const next = await store.revokeGroupContext(group.id, item.id)
      setItems((current) => current.map((row) => row.id === next.id ? next : row))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="group-context-sheet">
      <div className="group-context-sheet-head">
        <div>
          <div className="group-context-sheet-title">群聊上下文</div>
          <div className="group-context-sheet-subtitle">{activeCount} 项当前有效 · 仅保存原消息中的连续原文</div>
        </div>
        <IconButton title="关闭群聊上下文" icon="xmark" size={26} onClick={onClose} />
      </div>
      <div className="group-context-sheet-body">
        <div className="group-context-kind-tabs" role="tablist" aria-label="筛选上下文类型">
          {(['all', ...GROUP_CONTEXT_KINDS] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={kindFilter === kind}
              className={`group-context-kind-tab${kindFilter === kind ? ' on' : ''}`}
              onClick={() => setKindFilter(kind)}
            >
              {kind === 'all' ? '全部' : contextKindLabel(kind)}
            </button>
          ))}
          <button
            type="button"
            className={`group-context-kind-tab${showHistory ? ' on' : ''}`}
            onClick={() => setShowHistory((value) => !value)}
          >
            {showHistory ? '隐藏历史' : '显示历史'}
          </button>
        </div>
        {error ? <div className="group-context-error" role="alert">{error}</div> : null}
        {loading ? (
          <div className="group-context-empty"><Spinner size={16} /></div>
        ) : visible.length ? (
          visible.map((item) => {
            const source = sources[item.source_message_id]
            return (
              <article key={item.id} className={`group-context-item ${item.kind} ${item.status}`}>
                <div className="group-context-item-head">
                  <span className="group-context-kind-badge">{contextKindLabel(item.kind)}</span>
                  <span className="group-context-item-status">{contextStatusLabel(item.status)}</span>
                </div>
                <p className="group-context-item-text">{item.text}</p>
                <div className="group-context-item-actions">
                  <button type="button" className="group-context-link" onClick={() => void toggleSource(item)}>
                    {expandedSource === item.id ? '收起原消息' : '回看原消息'}
                  </button>
                  {onLocate ? (
                    <button type="button" className="group-context-link" onClick={() => onLocate(item.source_message_id)}>
                      定位到群聊
                    </button>
                  ) : null}
                  {item.status === 'active' ? (
                    <button type="button" className="group-context-link danger" disabled={busyId === item.id} onClick={() => void revoke(item)}>
                      {busyId === item.id ? '正在撤销…' : '撤销'}
                    </button>
                  ) : null}
                </div>
                {expandedSource === item.id ? (
                  <div className="group-context-source-box">
                    {source ? (
                      <>
                        <div className="group-context-source-meta">
                          <span>{source.role === 'user' ? '用户' : actorName(source.bot_id ?? '', store.members(group))}</span>
                          <span>#{source.sequence}</span>
                          <span>{source.created_at}</span>
                        </div>
                        <p className="group-context-source-text">{source.text}</p>
                      </>
                    ) : <div className="group-context-source-meta">正在读取原消息…</div>}
                  </div>
                ) : null}
              </article>
            )
          })
        ) : (
          <div className="group-context-empty">
            {items.length ? '当前筛选下没有确认项。' : '还没有确认的群聊上下文。将鼠标移到群聊消息上，选择“确认上下文”即可加入目标、约束或决定。'}
          </div>
        )}
      </div>
    </div>
  )
}

/** A lightweight source lookup dialog used by the message picker for an exact excerpt. */
export function GroupContextSourcePicker({ group, onPick, onClose }: {
  group: Bot
  onPick: (selection: GroupContextSelection) => void
  onClose: () => void
}) {
  const store = useStore()
  const [messageId, setMessageId] = useState('')
  const [source, setSource] = useState<{ text: string; role: string; bot_id: string | null; sequence: number; created_at: string } | null>(null)
  const [excerpt, setExcerpt] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    const id = messageId.trim()
    if (!id) { setError('请输入要回看的原消息编号。'); return }
    setBusy(true); setError('')
    try {
      const result = await store.groupContextSource(group.id, id)
      setSource(result)
      setExcerpt(result.text.slice(0, 800))
    } catch (reason) {
      setSource(null)
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally { setBusy(false) }
  }

  function pick() {
    if (!source) return
    if (!validGroupContextExcerpt(source.text, excerpt)) {
      setError('摘录必须是原消息中的连续原文，且不超过 800 字。')
      return
    }
    onPick({ sourceMessageId: messageId.trim(), text: excerpt })
  }

  return (
    <Sheet open onClose={onClose} width={620} height={600}>
      <div className="group-context-sheet">
        <div className="group-context-sheet-head">
          <div>
            <div className="group-context-sheet-title">选择原消息摘录</div>
            <div className="group-context-sheet-subtitle">从原消息中选取连续原文，确认后作为群聊上下文。</div>
          </div>
          <IconButton title="关闭" icon="xmark" size={26} onClick={onClose} />
        </div>
        <div className="group-context-sheet-body">
          <label className="proposal-field">
            <span className="proposal-field-label"><span>原消息编号</span></span>
            <input className="proposal-input" value={messageId} onChange={(event) => setMessageId(event.target.value)} placeholder="例如消息 ID 或群聊消息编号" />
          </label>
          <div className="group-context-confirm-actions">
            <Button kind="secondary" disabled={busy} onClick={() => void load()}>{busy ? '正在读取…' : '读取原消息'}</Button>
          </div>
          {error ? <div className="group-context-error" role="alert">{error}</div> : null}
          {source ? (
            <div className="group-context-source-card">
              <div className="group-context-source-card-head">
                <ActorTag actorId={source.bot_id ?? (source.role === 'user' ? 'owner' : '')} members={store.members(group)} size={18} />
                <span className="group-context-source-card-hint">#{source.sequence} · {source.created_at}</span>
              </div>
              <p className="group-context-source-card-text">{source.text}</p>
              <label className="proposal-field">
                <span className="proposal-field-label"><span>连续原文摘录（最多 800 字）</span></span>
                <textarea className="proposal-textarea" rows={3} maxLength={800} value={excerpt} onChange={(event) => { setExcerpt(event.target.value); setError('') }} />
              </label>
              <div className="group-context-source-card-actions">
                <span className="group-context-source-card-hint">{validGroupContextExcerpt(source.text, excerpt) ? '已匹配原文连续片段' : '必须保留原文，不可改写'}</span>
                <Button kind="primary" disabled={!validGroupContextExcerpt(source.text, excerpt)} onClick={pick}>使用这段摘录</Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </Sheet>
  )
}

/** Compact button placed in the chat top chrome for groups. */
export function GroupContextEntryButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`group-context-entry-button${open ? ' on' : ''}`}
      aria-pressed={open}
      aria-label="打开群聊上下文面板"
      title="群聊上下文"
      onClick={onClick}
    >
      <Icon name="checkmark.seal" size={14} />
      <span>上下文</span>
    </button>
  )
}
