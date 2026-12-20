import { useEffect, useState } from 'react'
import { Button, CardSection, Switch } from '../../components/Controls'
import { Text } from '../../components/Text'
import { errorText } from '../../lib/error-text'
import { useApp } from '../../store/context'
import {
  normalizeGroupSummarySettings,
  parseGroupSummaryRounds,
  type GroupSummaryModel,
  type GroupSummarySettings as SummarySettings,
} from '@shared/group-summary-settings'

interface EditableSummarySettings {
  enabled: boolean
  model_id: string | null
  recent_rounds: string
  batch_rounds: string
}

function toDraft(settings: SummarySettings): EditableSummarySettings {
  return {
    enabled: settings.enabled,
    model_id: settings.model_id,
    recent_rounds: String(settings.recent_rounds),
    batch_rounds: String(settings.batch_rounds),
  }
}

/** App-wide settings for the background group-chat summary worker. */
export function GroupSummarySettings() {
  const app = useApp()
  const [, setSettings] = useState<SummarySettings | null>(null)
  const [draft, setDraft] = useState<EditableSummarySettings | null>(null)
  const [models, setModels] = useState<GroupSummaryModel[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  async function hostCall<T>(method: string, body: Record<string, unknown> = {}) {
    const client = await app.local?.ready()
    if (!client) throw new Error('本机模型服务尚未连接')
    return client.call<T>(method, body)
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void Promise.all([
      hostCall<unknown>('groupSummarySettings'),
      hostCall<{ models?: GroupSummaryModel[] }>('listModels'),
    ]).then(([settingsResponse, modelResponse]) => {
      if (cancelled) return
      const next = normalizeGroupSummarySettings(settingsResponse)
      setSettings(next)
      setDraft(toDraft(next))
      setModels(Array.isArray(modelResponse.models) ? modelResponse.models.filter((model) => !model.demo) : [])
      setLoading(false)
    }).catch((reason: unknown) => {
      if (cancelled) return
      setError(errorText(reason))
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [app.local])

  async function save() {
    if (!draft) return
    const recent = parseGroupSummaryRounds(draft.recent_rounds, '保留轮数', 30)
    if ('error' in recent) return setError(recent.error)
    const batch = parseGroupSummaryRounds(draft.batch_rounds, '每批总结轮数', 50)
    if ('error' in batch) return setError(batch.error)
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const response = await hostCall<unknown>('updateGroupSummarySettings', {
        enabled: draft.enabled,
        model_id: draft.model_id,
        recent_rounds: recent.value,
        batch_rounds: batch.value,
      })
      const next = normalizeGroupSummarySettings(response)
      setSettings(next)
      setDraft(toDraft(next))
      setNotice('群聊自动总结设置已保存')
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setSaving(false)
    }
  }

  const unavailableModel = draft?.model_id && !models.some((model) => model.id === draft.model_id)
    ? draft.model_id
    : null

  return (
    <CardSection title="群聊自动总结" footer="由后台模型自动总结群聊并压缩记忆。关闭后暂停生成新摘要，已生成的摘要仍可回查。">
      {error ? <div className="group-summary-message danger" role="alert">{error}</div> : null}
      {notice ? <div className="group-summary-message success" role="status">{notice}</div> : null}
      {loading || !draft ? (
        <Text tone="secondary">{error ? '无法读取当前设置。' : '正在读取自动总结设置…'}</Text>
      ) : (
        <div className="group-summary-panel">
          <div className="group-summary-row">
            <div className="group-summary-copy">
              <Text tone="text">启用自动总结</Text>
              <Text size="caption" tone="secondary">暂停新任务不会删除已有摘要；已在生成中的摘要可正常完成。</Text>
            </div>
            <Switch
              on={draft.enabled}
              onChange={(enabled) => setDraft((current) => current ? { ...current, enabled } : current)}
              disabled={saving}
              label="启用群聊自动总结"
            />
          </div>
          <div className="group-summary-row">
            <div className="group-summary-copy">
              <Text tone="text">总结模型</Text>
              <Text size="caption" tone="secondary">选择已配置的非演示模型；自动选择会按群成员决定。</Text>
            </div>
            <select
              className="group-summary-select"
              aria-label="群聊总结模型"
              value={draft.model_id ?? ''}
              onChange={(event) => setDraft((current) => current ? { ...current, model_id: event.target.value || null } : current)}
              disabled={saving}
            >
              <option value="">按群成员自动选择</option>
              {models.map((model) => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}
              {unavailableModel ? <option value={unavailableModel}>{unavailableModel}（当前不可用）</option> : null}
            </select>
          </div>
          <div className="group-summary-row group-summary-rounds">
            <div className="group-summary-copy">
              <Text tone="text">保留轮数</Text>
              <Text size="caption" tone="secondary">替代模型的短期窗口，1–30 轮。</Text>
            </div>
            <input
              className="group-summary-number"
              type="number"
              inputMode="numeric"
              min={1}
              max={30}
              step={1}
              aria-label="保留轮数"
              value={draft.recent_rounds}
              onChange={(event) => setDraft((current) => current ? { ...current, recent_rounds: event.target.value } : current)}
              disabled={saving}
            />
          </div>
          <div className="group-summary-row group-summary-rounds">
            <div className="group-summary-copy">
              <Text tone="text">每批总结轮数</Text>
              <Text size="caption" tone="secondary">归档时每批处理的轮数，1–50 轮。</Text>
            </div>
            <input
              className="group-summary-number"
              type="number"
              inputMode="numeric"
              min={1}
              max={50}
              step={1}
              aria-label="每批总结轮数"
              value={draft.batch_rounds}
              onChange={(event) => setDraft((current) => current ? { ...current, batch_rounds: event.target.value } : current)}
              disabled={saving}
            />
          </div>
          <div className="group-summary-actions">
            <Button onClick={() => void save()} disabled={saving || loading}>{saving ? '保存中…' : '保存设置'}</Button>
          </div>
        </div>
      )}
    </CardSection>
  )
}
