import type { Bot } from '@shared/models'
import {
  allSentences,
  asRecord,
  editKindLabel,
  findIssue,
  findVote,
  formatDateTime,
  historySummary,
  truncateText,
  type ProposalAnchor,
  type ProposalHistoryEvent,
  type ProposalSnapshot,
} from '@shared/proposal'
import { ActorTag } from './ProposalActor'

function anchorsOf(value: unknown): ProposalAnchor[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => {
    const row = asRecord(item)
    return {
      id: typeof row.id === 'string' ? row.id : '',
      text: typeof row.text === 'string' ? row.text : '',
      version: typeof row.version === 'number' ? row.version : 1,
    }
  })
}

function DiffBlock({ before, after }: { before: ProposalAnchor[]; after: ProposalAnchor[] }) {
  const afterById = new Map(after.map((row) => [row.id, row]))
  const beforeById = new Map(before.map((row) => [row.id, row]))
  const lines: { kind: 'same' | 'removed' | 'added'; version: string; text: string }[] = []
  for (const row of before) {
    const next = afterById.get(row.id)
    if (!next) {
      lines.push({ kind: 'removed', version: `v${row.version}`, text: row.text })
    } else if (next.text === row.text) {
      lines.push({
        kind: 'same',
        version: next.version !== row.version ? `v${row.version}→v${next.version}` : `v${row.version}`,
        text: row.text,
      })
    } else {
      lines.push({ kind: 'removed', version: `v${row.version}`, text: row.text })
    }
  }
  for (const row of after) {
    const previous = beforeById.get(row.id)
    if (!previous || previous.text !== row.text) {
      lines.push({ kind: 'added', version: `v${row.version}`, text: row.text })
    }
  }
  if (!lines.length) return <div className="proposal-empty-inline">没有可展示的正文差异。</div>
  return (
    <div className="proposal-diff" aria-label="正文修订差异">
      {lines.map((line, index) => (
        <div key={`${line.kind}-${index}`} className={`proposal-diff-line ${line.kind}`}>
          <span className="proposal-diff-sign">{line.kind === 'removed' ? '−' : line.kind === 'added' ? '+' : '='}</span>
          <span className="proposal-diff-version">{line.version}</span>
          <span className="proposal-diff-text">{line.text}</span>
        </div>
      ))}
    </div>
  )
}

export function ProposalVersions({ proposal, members }: { proposal: ProposalSnapshot; members: Bot[] }) {
  const sentences = allSentences(proposal)
  const activeCount = sentences.filter((sentence) => sentence.state === 'active').length
  const releaseHistory = proposal.history.filter((event) => event.action === 'publish')
  const releases = releaseHistory.map((event, index) => ({ event, number: index + 1 })).reverse()
  const revisions = proposal.history
    .filter((event) => event.action === 'replace_draft' || event.action === 'write_back')
    .map((event) => ({ event, index: proposal.history.indexOf(event) }))
    .reverse()
  const timeline = [...proposal.history].reverse()

  return (
    <div className="proposal-tab-content proposal-versions-tab">
      <div className="proposal-version-summary">
        <div className="proposal-metric">
          <div className="proposal-metric-label">方案修订</div>
          <div className="proposal-metric-value">r{proposal.revision}</div>
          <div className="proposal-metric-detail">完整快照编号，每次动作递增</div>
        </div>
        <div className="proposal-metric">
          <div className="proposal-metric-label">正文修订</div>
          <div className="proposal-metric-value">b{proposal.body_revision}</div>
          <div className="proposal-metric-detail">{activeCount} 个有效句子 / 共 {sentences.length} 个历史句子</div>
        </div>
        <div className="proposal-metric">
          <div className="proposal-metric-label">冻结正文</div>
          <div className="proposal-metric-value">{proposal.frozen_body_revision !== null ? `b${proposal.frozen_body_revision}` : '尚未冻结'}</div>
          <div className="proposal-metric-detail">集中复核结束写回后的正文版本</div>
        </div>
        <div className="proposal-metric">
          <div className="proposal-metric-label">发布时间</div>
          <div className="proposal-metric-value">{formatDateTime(proposal.published_at)}</div>
          <div className="proposal-metric-detail">{proposal.phase === 'published' ? '当前为已发布版本' : proposal.published_at ? '当前修订尚未再次发布' : '尚未发布'}</div>
        </div>
      </div>

      <section className="proposal-version-section">
        <div className="proposal-section-head">
          <div>
            <div className="proposal-card-title">发布记录</div>
            <div className="proposal-field-hint">来自已发布快照的正文与待决清单；每次发布单独保留。</div>
          </div>
          <span className="proposal-count-pill">{releases.length} 次</span>
        </div>
        {releases.length ? (
          <div className="proposal-release-list">
            {releases.map(({ event, number }, releaseIndex) => {
              const row = asRecord(event)
              const pendingIds = Array.isArray(row.pending)
                ? row.pending.filter((id): id is string => typeof id === 'string')
                : []
              const paragraphs = Array.isArray(row.paragraphs)
                ? row.paragraphs.map((paragraph) => {
                    const item = asRecord(paragraph)
                    const parts = Array.isArray(item.sentences)
                      ? item.sentences.map((sentence) => asRecord(sentence).text).filter((text): text is string => typeof text === 'string' && text.length > 0)
                      : []
                    return parts.join('')
                  }).filter(Boolean)
                : []
              return (
                <div key={`${String(event.at)}-${number}`} className="proposal-release-card">
                  <div className="proposal-release-head">
                    <div className="proposal-release-title">
                      第 {number} 次发布
                      {releaseIndex === 0 && proposal.phase === 'published' ? <span className="proposal-tiny-badge success">当前发布</span> : null}
                    </div>
                    <span className="proposal-annotation-time">{formatDateTime(event.at)}</span>
                  </div>
                  <div className="proposal-history-meta">
                    <ActorTag actorId={event.actor_id} members={members} size={16} />
                  </div>
                  <div className="proposal-release-pending">
                    <span className="proposal-meta-label">保留待决</span>
                    {pendingIds.length ? (
                      <div className="proposal-pending-chip-list">
                        {pendingIds.map((id) => {
                          const issue = findIssue(proposal, id)
                          return <span key={id} className="proposal-anchor-chip">{issue ? truncateText(issue.title, 30) : id.slice(0, 8)}</span>
                        })}
                      </div>
                    ) : <span className="proposal-field-hint">无保留待决事项</span>}
                  </div>
                  {paragraphs.length ? (
                    <details className="proposal-inline-disclosure">
                      <summary>发布正文快照（{paragraphs.length} 段）</summary>
                      <div className="proposal-release-body">
                        {paragraphs.map((text, index) => <p key={index}>{text}</p>)}
                      </div>
                    </details>
                  ) : <div className="proposal-field-hint">该发布记录未包含正文快照。</div>}
                </div>
              )
            })}
          </div>
        ) : (
          <div className="proposal-empty-inline">尚未发布。发布后这里会保存正文快照和保留的非阻断待决清单。</div>
        )}
      </section>

      <section className="proposal-version-section">
        <div className="proposal-section-head">
          <div>
            <div className="proposal-card-title">正文修订与写回</div>
            <div className="proposal-field-hint">后端操作记录中的修改前原文与修改后终稿。</div>
          </div>
          <span className="proposal-count-pill">{revisions.length} 次</span>
        </div>
        {revisions.length ? (
          <div className="proposal-revision-list">
            {revisions.map(({ event, index }) => {
              const row = asRecord(event)
              const before = anchorsOf(row.before)
              const after = anchorsOf(row.after)
              const issue = event.action === 'write_back' ? findIssue(proposal, typeof row.issue_id === 'string' ? row.issue_id : null) : null
              const vote = event.action === 'write_back' ? findVote(proposal, typeof row.vote_id === 'string' ? row.vote_id : null) : null
              return (
                <div key={`${String(event.at)}-${event.action}-${index}`} className="proposal-revision-card">
                  <div className="proposal-revision-head">
                    <div>
                      <div className="proposal-revision-title">
                        {event.action === 'write_back' ? '议题写回正文' : '草稿单句修改'}
                        {event.action === 'write_back' && typeof row.kind === 'string' ? <span className="proposal-tiny-badge accent">{editKindLabel(row.kind)}</span> : null}
                        {vote ? <span className="proposal-tiny-badge success">固定选项投票</span> : null}
                      </div>
                      <div className="proposal-history-meta">
                        <ActorTag actorId={event.actor_id} members={members} size={16} />
                        <span>{formatDateTime(event.at)}</span>
                      </div>
                    </div>
                    {issue ? <span className="proposal-revision-issue">{truncateText(issue.title, 32)}</span> : null}
                  </div>
                  {event.action === 'write_back' && typeof row.basis === 'string' && row.basis ? (
                    <div className="proposal-annotation-meta"><span className="proposal-meta-label">依据</span>{row.basis}</div>
                  ) : null}
                  <DiffBlock before={before} after={after} />
                </div>
              )
            })}
          </div>
        ) : (
          <div className="proposal-empty-inline">尚无正文修改或写回记录。</div>
        )}
      </section>

      <details className="proposal-disclosure proposal-sentence-versions">
        <summary>
          <span className="proposal-disclosure-title">句子版本</span>
          <span className="proposal-disclosure-meta">{activeCount} 有效 / {sentences.length} 总计</span>
        </summary>
        <div className="proposal-sentence-version-list">
          {proposal.paragraphs.map((paragraph, paragraphIndex) => (
            <div key={paragraph.id} className="proposal-sentence-version-group">
              <div className="proposal-field-label">第 {paragraphIndex + 1} 段</div>
              {paragraph.sentences.map((sentence) => (
                <div key={sentence.id} className={`proposal-sentence-version-row${sentence.state === 'active' ? '' : ' deleted'}`}>
                  <span className="proposal-anchor-version">v{sentence.version}</span>
                  <span className={`proposal-tiny-badge ${sentence.state === 'active' ? 'success' : 'muted'}`}>{sentence.state === 'active' ? '有效' : '已删除'}</span>
                  <span className="proposal-sentence-version-text">{sentence.text}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </details>

      <section className="proposal-version-section">
        <div className="proposal-section-head">
          <div className="proposal-card-title">完整操作记录</div>
          <span className="proposal-count-pill">{timeline.length} 条</span>
        </div>
        <div className="proposal-history-list">
          {timeline.map((event: ProposalHistoryEvent, index) => (
            <div key={`${String(event.at)}-${event.action}-${index}`} className="proposal-history-row">
              <div className="proposal-history-meta">
                <ActorTag actorId={event.actor_id} members={members} size={16} />
                <span>{formatDateTime(event.at)}</span>
              </div>
              <div className="proposal-history-summary">{historySummary(event, proposal)}</div>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
