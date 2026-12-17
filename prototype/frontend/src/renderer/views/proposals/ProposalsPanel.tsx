import { useCallback, useEffect, useRef, useState } from 'react'
import type { Bot } from '@shared/models'
import {
  activeSentences,
  activityEntries,
  openVotes,
  phaseLabel,
  type ProposalSnapshot,
} from '@shared/proposal'
import { Button, IconButton, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { useStore } from '../../store/context'
import {
  actOnProposal,
  createGroupProposal,
  fetchGroupProposal,
  fetchProposalSnapshot,
  newRequestId,
  proposalErrorMessage,
  proposalErrorStatus,
  type CreateProposalInput,
  type RunProposalAction,
} from './proposal-api'
import { ProposalBody } from './ProposalBody'
import { ProposalCreateForm } from './ProposalCreateForm'
import { ProposalIssues } from './ProposalIssues'
import { ProposalOverview } from './ProposalOverview'
import { ProposalStatusDeck } from './ProposalStatusDeck'
import { ProposalVersions } from './ProposalVersions'
import './proposals.css'

type ProposalTab = 'body' | 'issues' | 'versions'
type Banner = { kind: 'success' | 'warning' | 'error' | 'info'; text: string }

const FINISHED_ISSUES = new Set(['resolved', 'decided', 'merged'])

export function ProposalsPanel({ group, onClose }: { group: Bot; onClose: () => void }) {
  const store = useStore()
  const members = store.members(group)
  const [proposal, setProposal] = useState<ProposalSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [banner, setBanner] = useState<Banner | null>(null)
  const [tab, setTab] = useState<ProposalTab>('body')
  const [overviewOpen, setOverviewOpen] = useState(false)
  const [expandedSentenceId, setExpandedSentenceId] = useState<string | null>(null)
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const proposalRef = useRef<ProposalSnapshot | null>(null)
  const busyRef = useRef(false)
  const pendingRequestRef = useRef<{ key: string; requestId: string } | null>(null)
  const activeIssueRef = useRef<string | null>(null)

  const adoptSnapshot = useCallback((next: ProposalSnapshot) => {
    const current = proposalRef.current
    if (current && current.id === next.id && next.revision < current.revision) return
    proposalRef.current = next
    setProposal(next)
    const activeIds = new Set(activeSentences(next).map((sentence) => sentence.id))
    setExpandedSentenceId((previous) => (previous && activeIds.has(previous) ? previous : null))
    const previousActive = activeIssueRef.current
    const activeChanged = previousActive !== next.active_issue_id
    activeIssueRef.current = next.active_issue_id
    setSelectedIssueId((previous) => {
      if (next.active_issue_id && (activeChanged || !previous)) return next.active_issue_id
      if (previous && next.issues.some((issue) => issue.id === previous)) return previous
      return next.active_issue_id ?? next.issues[0]?.id ?? null
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setSyncError(null)
    setProposal(null)
    proposalRef.current = null
    activeIssueRef.current = null
    setSelectedIssueId(null)
    setExpandedSentenceId(null)
    setBanner(null)
    setTab('body')
    setOverviewOpen(false)
    pendingRequestRef.current = null
    void (async () => {
      try {
        const client = await store.ready()
        const next = await fetchGroupProposal(client, group.id)
        if (cancelled) return
        if (next) {
          activeIssueRef.current = next.active_issue_id
          adoptSnapshot(next)
        }
      } catch (error) {
        if (!cancelled) setLoadError(proposalErrorMessage(error))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [store, group.id, reloadKey, adoptSnapshot])

  useEffect(() => {
    const id = proposal?.id
    if (!id) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async () => {
      if (stopped) return
      if (document.hidden) {
        timer = setTimeout(tick, 2000)
        return
      }
      try {
        const current = proposalRef.current
        if (!current || current.id !== id) return
        const result = await fetchProposalSnapshot(await store.ready(), id, current.revision)
        if (stopped) return
        if (!result.unchanged && result.proposal.id === id) adoptSnapshot(result.proposal)
        setSyncError(null)
      } catch (error) {
        if (!stopped) setSyncError(proposalErrorMessage(error))
      } finally {
        if (!stopped) {
          const running = Object.values(proposalRef.current?.activity ?? {}).some((job) => job.state === 'running')
          timer = setTimeout(tick, running ? 900 : 1800)
        }
      }
    }
    timer = setTimeout(tick, 900)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [proposal?.id, store, adoptSnapshot])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!banner || banner.kind === 'error' || banner.kind === 'warning') return
    const timer = setTimeout(() => setBanner(null), 4200)
    return () => clearTimeout(timer)
  }, [banner])

  const refreshProposal = useCallback(async (id?: string) => {
    const target = id ?? proposalRef.current?.id
    if (!target) return
    try {
      const result = await fetchProposalSnapshot(await store.ready(), target)
      if (!result.unchanged) adoptSnapshot(result.proposal)
      setSyncError(null)
    } catch (error) {
      setSyncError(proposalErrorMessage(error))
    }
  }, [store, adoptSnapshot])

  const runAction: RunProposalAction = useCallback(async (action, fields = {}, notice) => {
    const current = proposalRef.current
    if (!current || busyRef.current) return false
    busyRef.current = true
    setBusy(action)
    setBanner(null)
    const key = `${current.id}:${action}:${JSON.stringify(fields)}`
    let requestId: string
    if (pendingRequestRef.current?.key === key) {
      requestId = pendingRequestRef.current.requestId
    } else {
      requestId = newRequestId()
      pendingRequestRef.current = { key, requestId }
    }
    try {
      const next = await actOnProposal(await store.ready(), current.id, action, fields, {
        revision: current.revision,
        requestId,
      })
      pendingRequestRef.current = null
      adoptSnapshot(next)
      setSyncError(null)
      if (notice) setBanner({ kind: 'success', text: notice })
      return true
    } catch (error) {
      const status = proposalErrorStatus(error)
      const message = proposalErrorMessage(error)
      if (status === 409) {
        pendingRequestRef.current = null
        setExpandedSentenceId(null)
        setBanner({ kind: 'warning', text: `${message}。已刷新方案最新状态，请确认后重试。` })
        await refreshProposal(current.id)
      } else if (status === 0 || (status !== null && status >= 500)) {
        setBanner({ kind: 'error', text: `${message}。确认当前状态后可重试同一操作。` })
      } else {
        pendingRequestRef.current = null
        setBanner({ kind: 'error', text: message })
      }
      return false
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }, [store, adoptSnapshot, refreshProposal])

  const askBots = useCallback(async (voteId?: string) => {
    return runAction(
      'ask_bots',
      voteId ? { vote_id: voteId } : {},
      voteId ? '已请求相关 Bot 参与本次投票，进度会自动更新' : '已请求当前窗口相关 Bot 参与，进度会自动更新',
    )
  }, [runAction])

  const openIssues = useCallback((issueId?: string) => {
    if (issueId) setSelectedIssueId(issueId)
    setTab('issues')
    setOverviewOpen(false)
    requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }))
  }, [])

  function selectTab(next: ProposalTab) {
    if (next === tab) return
    setTab(next)
    requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }))
  }

  async function createProposal(input: CreateProposalInput): Promise<boolean> {
    if (creating) return false
    setCreating(true)
    setBanner(null)
    try {
      const next = await createGroupProposal(await store.ready(), group.id, input)
      activeIssueRef.current = next.active_issue_id
      adoptSnapshot(next)
      setTab('body')
      setBanner({ kind: 'success', text: '方案已创建，当前处于起草阶段' })
      return true
    } catch (error) {
      if (proposalErrorStatus(error) === 409) {
        try {
          const latest = await fetchGroupProposal(await store.ready(), group.id)
          if (latest) {
            activeIssueRef.current = latest.active_issue_id
            adoptSnapshot(latest)
            setBanner({ kind: 'warning', text: '本群已有未完成方案，已为你载入，请继续处理。' })
            return false
          }
        } catch {
          // Fall through to the create error below.
        }
      }
      setBanner({ kind: 'error', text: proposalErrorMessage(error) })
      return false
    } finally {
      setCreating(false)
    }
  }

  function toggleOverview() {
    setOverviewOpen((previous) => {
      const next = !previous
      if (next) requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' }))
      return next
    })
  }

  const activities = proposal ? activityEntries(proposal) : []
  const runningCount = activities.filter((job) => job.state === 'running').length
  const failedCount = activities.filter((job) => job.state === 'failed' || job.state === 'interrupted').length
  const autoMode = proposal?.auto_advance !== false
  const activeOpenIssues = proposal ? proposal.issues.filter((issue) => !FINISHED_ISSUES.has(issue.status)).length : 0
  const canAskBots = (() => {
    if (!proposal || busy || runningCount > 0) return false
    if (['draft', 'reading', 'review_collect'].includes(proposal.phase)) return activeSentences(proposal).length > 0
    if (['discussion', 'review'].includes(proposal.phase)) return Boolean(proposal.active_issue_id)
    if (proposal.phase === 'frozen') return openVotes(proposal).length > 0
    return false
  })()
  const askLabel = !proposal ? ''
    : runningCount > 0
      ? `Bot 处理中（${runningCount}）…`
      : ['draft', 'reading', 'review_collect'].includes(proposal.phase)
        ? '请 Bot 评阅正文'
        : ['discussion', 'review'].includes(proposal.phase)
          ? '请 Bot 处理当前议题'
          : '请 Bot 投票'

  return (
    <div className="proposal-panel">
      <header className="proposal-header">
        <div className="proposal-header-main">
          <div className="proposal-header-eyebrow">
            <Icon name="doc.text" size={13} />
            <span>{group.name} · 方案协作</span>
          </div>
          <div className="proposal-header-title-row">
            <h2 className="proposal-panel-title">{proposal ? proposal.title : '方案协作'}</h2>
            {proposal ? <span className={`proposal-phase-pill phase-${proposal.phase}`}>{phaseLabel(proposal.phase)}</span> : null}
          </div>
          {proposal ? (
            <div className="proposal-header-meta">
              修订 r{proposal.revision} · 正文 b{proposal.body_revision}
              {proposal.deadline ? ' · 当前窗口已计时' : ' · 当前无倒计时窗口'}
            </div>
          ) : (
            <div className="proposal-header-meta">起草、评阅、分歧协商与发布记录集中在群内完成</div>
          )}
        </div>
        <div className="proposal-header-actions">
          {proposal && proposal.phase !== 'published' ? (
            autoMode ? (
              <div className="proposal-auto-header">
                <span className={`proposal-auto-pill${runningCount > 0 ? ' running' : failedCount > 0 ? ' failed' : ''}`}>
                  {runningCount > 0 ? <Spinner size={11} /> : failedCount > 0 ? <Icon name="exclamationmark.triangle" size={12} /> : <Icon name="sparkles" size={12} />}
                  <span>
                    {runningCount > 0
                      ? `自动协作中 · ${runningCount} 项`
                      : failedCount > 0
                        ? `自动协作中断 · ${failedCount} 项`
                        : '自动协作已开启'}
                  </span>
                </span>
                {failedCount > 0 ? (
                  <button type="button" className="proposal-auto-retry" disabled={!canAskBots} onClick={() => void askBots()}>
                    重试
                  </button>
                ) : null}
              </div>
            ) : (
              <Button kind="secondary" className="proposal-ask-button" disabled={!canAskBots} onClick={() => void askBots()}>
                {runningCount > 0 ? <Spinner size={11} /> : <Icon name="sparkles" size={12} />}
                <span>{askLabel}</span>
              </Button>
            )
          ) : null}
          <IconButton title="关闭方案面板" icon="xmark" size={26} onClick={onClose} />
        </div>
      </header>

      {banner || syncError ? (
        <div className="proposal-banners">
          {banner ? (
            <div className={`proposal-banner ${banner.kind}`} role={banner.kind === 'error' ? 'alert' : 'status'}>
              <span className="proposal-banner-text">{banner.text}</span>
              <button type="button" className="proposal-banner-close" aria-label="关闭提示" onClick={() => setBanner(null)}>
                <Icon name="xmark" size={11} />
              </button>
            </div>
          ) : null}
          {syncError ? (
            <div className="proposal-banner warning" role="status">
              <span className="proposal-banner-text">同步暂时中断：{syncError}</span>
              <button type="button" className="proposal-banner-action" onClick={() => void refreshProposal()}>重试</button>
            </div>
          ) : null}
        </div>
      ) : null}

      {proposal ? (
        <>
          <ProposalStatusDeck
            proposal={proposal}
            now={now}
            busy={busy}
            runAction={runAction}
            onOpenIssues={openIssues}
            overviewOpen={overviewOpen}
            onToggleOverview={toggleOverview}
          />
          <div className="proposal-tabs" role="tablist" aria-label="方案视图">
            <button type="button" role="tab" aria-selected={tab === 'body'} className={`proposal-tab${tab === 'body' ? ' on' : ''}`} onClick={() => selectTab('body')}>
              <Icon name="doc.text" size={13} />
              <span>正文</span>
            </button>
            <button type="button" role="tab" aria-selected={tab === 'issues'} className={`proposal-tab${tab === 'issues' ? ' on' : ''}`} onClick={() => selectTab('issues')}>
              <Icon name="bubble.left.and.bubble.right" size={13} />
              <span>分歧</span>
              {activeOpenIssues ? <span className="proposal-tab-badge">{activeOpenIssues}</span> : null}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'versions'} className={`proposal-tab${tab === 'versions' ? ' on' : ''}`} onClick={() => selectTab('versions')}>
              <Icon name="clock.arrow.circlepath" size={13} />
              <span>版本</span>
            </button>
          </div>
          <div className="proposal-scroll" ref={scrollRef} role="tabpanel" aria-label={tab === 'body' ? '方案正文' : tab === 'issues' ? '方案分歧' : '方案版本'}>
            {overviewOpen ? (
              <ProposalOverview
                proposal={proposal}
                members={members}
                now={now}
                busy={busy}
                runAction={runAction}
                askBots={askBots}
                onOpenIssues={openIssues}
              />
            ) : null}
            {tab === 'body' ? (
              <ProposalBody
                proposal={proposal}
                members={members}
                busy={busy}
                runAction={runAction}
                expandedSentenceId={expandedSentenceId}
                setExpandedSentenceId={setExpandedSentenceId}
                onOpenIssue={openIssues}
              />
            ) : tab === 'issues' ? (
              <ProposalIssues
                proposal={proposal}
                members={members}
                now={now}
                busy={busy}
                runAction={runAction}
                askBots={askBots}
                selectedIssueId={selectedIssueId}
                setSelectedIssueId={setSelectedIssueId}
              />
            ) : (
              <ProposalVersions proposal={proposal} members={members} />
            )}
          </div>
        </>
      ) : loading ? (
        <div className="proposal-loading">
          <Spinner size={18} />
          <span>正在读取本群方案…</span>
        </div>
      ) : loadError ? (
        <div className="proposal-load-error">
          <Icon name="exclamationmark.triangle" size={22} />
          <div className="proposal-empty-title">读取方案失败</div>
          <div className="proposal-copy proposal-copy-muted">{loadError}</div>
          <Button kind="secondary" onClick={() => setReloadKey((value) => value + 1)}>重试</Button>
        </div>
      ) : (
        <div className="proposal-scroll">
          <ProposalCreateForm groupName={group.name} members={members} busy={creating} onCreate={createProposal} />
        </div>
      )}
    </div>
  )
}
