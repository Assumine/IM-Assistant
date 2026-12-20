import { useEffect, useState } from 'react'
import type { Bot } from '@shared/models'
import { BotAvatar } from '../../components/Avatar'
import { Button, Switch } from '../../components/Controls'
import type { CreateProposalInput } from './proposal-api'
import { rawBotId } from './ProposalActor'

export function ProposalCreateForm({ groupName, members, busy, onCreate }: {
  groupName: string
  members: Bot[]
  busy: boolean
  onCreate: (input: CreateProposalInput) => Promise<boolean>
}) {
  const memberKeys = members.map((member) => rawBotId(member))
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [constraints, setConstraints] = useState('')
  const [memberIds, setMemberIds] = useState<string[]>(memberKeys)
  const [writerId, setWriterId] = useState(memberKeys[0] ?? '')
  const [includeOwner, setIncludeOwner] = useState(false)
  const [phaseSeconds, setPhaseSeconds] = useState(120)
  const [draftParagraphs, setDraftParagraphs] = useState(3)
  const [touched, setTouched] = useState(false)

  const signature = memberKeys.join('|')
  useEffect(() => {
    setMemberIds((previous) => {
      const valid = previous.filter((id) => memberKeys.includes(id))
      return valid.length ? valid : memberKeys
    })
    setWriterId((previous) => (memberKeys.includes(previous) ? previous : memberKeys[0] ?? ''))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature])

  const selectedMembers = members.filter((member) => memberIds.includes(rawBotId(member)))
  const selectedWriter = selectedMembers.find((member) => rawBotId(member) === writerId) ?? null
  const titleMissing = !title.trim()
  const goalMissing = !goal.trim()
  const memberMissing = memberIds.length === 0
  const writerMissing = !writerId || !memberIds.includes(writerId)
  const secondsInvalid = !Number.isInteger(phaseSeconds) || phaseSeconds < 5 || phaseSeconds > 3600
  const paragraphsInvalid = !Number.isInteger(draftParagraphs) || draftParagraphs < 1 || draftParagraphs > 12
  const valid = !titleMissing && !goalMissing && !memberMissing && !writerMissing && !secondsInvalid && !paragraphsInvalid && !busy

  function toggleMember(id: string) {
    if (memberIds.includes(id)) {
      if (memberIds.length <= 1) return
      const next = memberIds.filter((value) => value !== id)
      setMemberIds(next)
      if (writerId === id) setWriterId(next[0] ?? '')
    } else {
      setMemberIds([...memberIds, id])
    }
  }

  async function submit() {
    setTouched(true)
    if (!valid) return
    await onCreate({
      title: title.trim(),
      goal: goal.trim(),
      ...(constraints.trim() ? { constraints: constraints.trim() } : {}),
      writer_id: writerId,
      member_ids: memberIds,
      include_owner: includeOwner,
      phase_seconds: phaseSeconds,
      draft_paragraphs: draftParagraphs,
    })
  }

  return (
    <div className="proposal-create">
      <div className="proposal-card proposal-create-intro">
        <div className="proposal-card-title">为本群创建方案</div>
        <p className="proposal-copy proposal-copy-muted">
          方案会保存在本群方案列表中，可随时新建并切换查看。主写 Bot 负责起草，正式成员参与评阅、讨论、表态与投票。
        </p>
      </div>

      <div className="proposal-card proposal-form-stack">
        <label className="proposal-field">
          <span className="proposal-field-label">
            <span>方案标题 <span className="proposal-required">*</span></span>
            <span className="proposal-field-count">{title.length}/160</span>
          </span>
          <input
            className="proposal-input"
            value={title}
            maxLength={160}
            placeholder={`例如：${groupName} 下一阶段上线方案`}
            onChange={(event) => setTitle(event.target.value)}
            aria-invalid={touched && titleMissing}
          />
          {touched && titleMissing ? <span className="proposal-field-error">请填写方案标题</span> : null}
        </label>

        <label className="proposal-field">
          <span className="proposal-field-label">
            <span>方案目标 <span className="proposal-required">*</span></span>
            <span className="proposal-field-count">{goal.length}/5000</span>
          </span>
          <textarea
            className="proposal-textarea"
            rows={4}
            value={goal}
            maxLength={5000}
            placeholder="要解决什么问题，最终希望得到什么结果？"
            onChange={(event) => setGoal(event.target.value)}
            aria-invalid={touched && goalMissing}
          />
          {touched && goalMissing ? <span className="proposal-field-error">请填写方案目标</span> : null}
        </label>

        <label className="proposal-field">
          <span className="proposal-field-label">
            <span>必要约束</span>
            <span className="proposal-field-count">{constraints.length}/5000</span>
          </span>
          <textarea
            className="proposal-textarea"
            rows={3}
            value={constraints}
            maxLength={5000}
            placeholder="可选。逐行写清预算、时间、技术、合规等不可突破的边界。"
            onChange={(event) => setConstraints(event.target.value)}
          />
        </label>
      </div>

      <div className="proposal-card proposal-form-stack">
        <div className="proposal-section-head">
          <div>
            <div className="proposal-card-title">主写 Bot 与正式成员</div>
            <p className="proposal-copy proposal-copy-muted">成员只能从当前群聊的 Bot 中选择，主写 Bot 必须在正式成员内。</p>
          </div>
          <span className="proposal-count-pill">{selectedMembers.length}/{members.length} 已选</span>
        </div>

        {members.length ? (
          <>
            <label className="proposal-field">
              <span className="proposal-field-label"><span>主写 Bot</span></span>
              <select
                className="proposal-select"
                value={writerId}
                onChange={(event) => setWriterId(event.target.value)}
              >
                {selectedMembers.map((member) => (
                  <option key={member.id} value={rawBotId(member)}>{member.name}</option>
                ))}
              </select>
              {selectedWriter ? (
                <span className="proposal-field-hint">由 {selectedWriter.name} 负责逐段起草与在讨论中拟定处理文本。</span>
              ) : null}
            </label>

            <div className="proposal-member-picker" role="group" aria-label="选择正式成员">
              {members.map((member) => {
                const id = rawBotId(member)
                const checked = memberIds.includes(id)
                const isWriter = writerId === id
                return (
                  <label key={member.id} className={`proposal-check-row${checked ? ' on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isWriter}
                      onChange={() => toggleMember(id)}
                    />
                    <BotAvatar bot={member} size={22} animated={false} />
                    <span className="proposal-check-name">{member.name}</span>
                    {isWriter ? <span className="proposal-tiny-badge accent">主写</span> : null}
                  </label>
                )
              })}
            </div>
            {touched && (memberMissing || writerMissing) ? <span className="proposal-field-error">至少选择一位正式成员，并保留主写 Bot</span> : null}
          </>
        ) : (
          <div className="proposal-empty-inline">当前群聊还没有可参与的 Bot，请先向群内添加 Bot。</div>
        )}

        <div className="proposal-setting-row">
          <div>
            <div className="proposal-setting-title">我也参加表态和投票</div>
            <div className="proposal-field-hint">开启后，“我”会计入全体同意门槛和投票过半分母；关闭时只负责流程管理。</div>
          </div>
          <Switch on={includeOwner} onChange={setIncludeOwner} label="我也参加表态和投票" />
        </div>
      </div>

      <div className="proposal-card proposal-form-stack">
        <div className="proposal-card-title">流程参数</div>
        <div className="proposal-form-grid">
          <label className="proposal-field">
            <span className="proposal-field-label"><span>阶段时限（秒）</span></span>
            <input
              className="proposal-input"
              type="number"
              min={5}
              max={3600}
              step={5}
              value={Number.isFinite(phaseSeconds) ? phaseSeconds : ''}
              onChange={(event) => setPhaseSeconds(event.target.value === '' ? Number.NaN : Number(event.target.value))}
              aria-invalid={touched && secondsInvalid}
            />
            <span className="proposal-field-hint">5–3600 秒，用于阅读、讨论、复核和投票窗口。</span>
          </label>
          <label className="proposal-field">
            <span className="proposal-field-label"><span>自动起草段数</span></span>
            <input
              className="proposal-input"
              type="number"
              min={1}
              max={12}
              step={1}
              value={Number.isFinite(draftParagraphs) ? draftParagraphs : ''}
              onChange={(event) => setDraftParagraphs(event.target.value === '' ? Number.NaN : Number(event.target.value))}
              aria-invalid={touched && paragraphsInvalid}
            />
            <span className="proposal-field-hint">1–12 段；每轮自动起草最多请求生成这么多段正文。</span>
          </label>
        </div>
        {touched && (secondsInvalid || paragraphsInvalid) ? <span className="proposal-field-error">请检查阶段时限和自动起草段数范围</span> : null}
      </div>

      <div className="proposal-create-footer">
        <p className="proposal-copy proposal-copy-muted">创建后默认在「起草」阶段，可以先手动写正文，也可以请求主写 Bot 自动起草。</p>
        <Button kind="primary" className="proposal-full-button" disabled={!valid} onClick={() => void submit()}>
          {busy ? '正在创建…' : '创建方案'}
        </Button>
      </div>
    </div>
  )
}
