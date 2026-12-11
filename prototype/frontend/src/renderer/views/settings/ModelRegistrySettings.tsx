import { useEffect, useRef, useState } from 'react'
import { Button } from '../../components/Controls'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useApp } from '../../store/context'
import { AnchoredPanel } from '../bots/parts'
import { getLatestPrototypeState } from '../../demo/local-host'
import '../chat/prototype-inspector.css'

interface Model {
  id: string
  name: string
  demo?: boolean
  editable?: boolean
  base_url?: string
  model?: string
  has_api_key?: boolean
  api_key_env?: string
}

interface ModelDraft {
  id: string
  name: string
  base_url: string
  model: string
  api_key: string
  api_key_env: string
}

const EMPTY_MODEL: ModelDraft = { id: '', name: '', base_url: '', model: '', api_key: '', api_key_env: '' }

/** The models every Bot can choose from. Credentials stay on this server and are never shown again. */
export function ModelRegistrySettings() {
  const app = useApp()
  const [models, setModels] = useState<Model[]>(() => (getLatestPrototypeState() as { models?: Model[] } | null)?.models ?? [])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [draft, setDraft] = useState<ModelDraft>(EMPTY_MODEL)
  const [formOpen, setFormOpen] = useState(false)
  const [upstreamModels, setUpstreamModels] = useState<{ id: string; name: string }[]>([])
  const [upstreamOpen, setUpstreamOpen] = useState(false)
  const [upstreamWidth, setUpstreamWidth] = useState<number | undefined>(undefined)
  const upstreamAnchor = useRef<HTMLInputElement>(null)

  async function hostCall<T>(method: string, body: Record<string, unknown> = {}) {
    const client = await app.local?.ready()
    if (!client) throw new Error('本机模型服务尚未连接')
    return client.call<T>(method, body)
  }

  async function refresh() {
    try {
      const next = await hostCall<{ models: Model[] }>('listModels')
      setModels(next.models)
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  useEffect(() => { void refresh() }, [])

  async function run(label: string, operation: () => Promise<void>) {
    setBusy(label)
    setNotice(null)
    try {
      await operation()
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }

  function resetDraft() {
    setDraft(EMPTY_MODEL)
    setUpstreamModels([])
    setUpstreamOpen(false)
    setFormOpen(false)
  }

  function startCreate() {
    setDraft(EMPTY_MODEL)
    setUpstreamModels([])
    setUpstreamOpen(false)
    setFormOpen(true)
    setNotice(null)
    setError(null)
  }

  function editModel(model: Model) {
    if (!model.editable) return
    setFormOpen(true)
    setUpstreamModels([])
    setUpstreamOpen(false)
    setDraft({
      id: model.id,
      name: model.name,
      base_url: model.base_url ?? '',
      model: model.model ?? '',
      api_key: '',
      api_key_env: model.api_key_env ?? '',
    })
    setNotice(null)
    setError(null)
  }

  async function discoverUpstreamModels() {
    if (!draft.base_url.trim()) {
      setError('请先填写接口地址')
      return
    }
    await run('discover-models', async () => {
      const result = await hostCall<{ models: { id: string; name: string }[] }>('discoverModels', {
        ...(draft.id ? { id: draft.id } : {}),
        base_url: draft.base_url,
        api_key: draft.api_key,
        api_key_env: draft.api_key_env,
      })
      setUpstreamModels(result.models)
      if (!draft.model && result.models.length === 1) {
        setDraft((current) => ({ ...current, model: result.models[0].id }))
      }
    })
  }

  async function saveModel() {
    if (!draft.name.trim() || !draft.base_url.trim() || !draft.model.trim()) {
      setError('请填写模型名称、接口地址和上游模型 ID')
      return
    }
    await run('save-model', async () => {
      const payload = {
        name: draft.name,
        base_url: draft.base_url,
        model: draft.model,
        api_key: draft.api_key,
        api_key_env: draft.api_key_env,
      }
      if (draft.id) await hostCall('updateModel', { id: draft.id, ...payload })
      else await hostCall('createModel', payload)
      const wasEdit = Boolean(draft.id)
      resetDraft()
      setNotice(wasEdit ? '模型配置已更新' : '模型已添加')
    })
  }

  async function deleteModel(model: Model) {
    await run(`delete-model:${model.id}`, async () => {
      await hostCall('deleteModel', { id: model.id })
      if (draft.id === model.id) resetDraft()
      setNotice('模型配置已删除')
    })
  }

  async function testModel(model: Model) {
    await run(`test-model:${model.id}`, async () => {
      const result = await hostCall<{ ok: boolean; message: string }>('testModel', { id: model.id })
      setNotice(`模型连接成功：${result.message}`)
    })
  }

  return (
    <section className="prototype-inspector settings-model-registry" aria-label="系统模型列表">
      {error ? <div className="prototype-message danger">{error}</div> : null}
      {notice ? <div className="prototype-message success">{notice}</div> : null}
      <div className="prototype-card">
        <HStack align="center">
          <VStack gap={2} grow>
            <Text weight="medium">系统模型</Text>
            <Text size="caption" tone="tertiary">Bot 从这里选择一个模型；密钥仅保存在本机服务端</Text>
          </VStack>
          <Button kind="secondary" onClick={startCreate} disabled={formOpen}>新增模型</Button>
        </HStack>
        <div className="prototype-list">
          {models.map((item) => (
            <div className="prototype-model" key={item.id}>
              <span className={`model-dot ${item.has_api_key ? 'ready' : item.demo ? 'demo' : ''}`} />
              <VStack gap={3} grow className="prototype-model-copy">
                <Text size="callout" weight="medium" truncate title={item.name}>{item.name}</Text>
                <Text size="caption" tone="tertiary" truncate title={item.base_url} className="prototype-model-endpoint">{item.base_url}</Text>
                <Text size="caption" tone="tertiary" truncate>{item.model}</Text>
              </VStack>
              {item.editable ? (
                <HStack gap={6} wrap justify="flex-end" className="prototype-model-actions">
                  <Button kind="secondary" onClick={() => editModel(item)} disabled={busy !== null}>编辑</Button>
                  <Button kind="secondary" onClick={() => void testModel(item)} disabled={busy !== null}>{busy === `test-model:${item.id}` ? '测试中…' : '测试'}</Button>
                  <Button kind="secondary" onClick={() => void deleteModel(item)} disabled={busy !== null}>{busy === `delete-model:${item.id}` ? '删除中…' : '删除'}</Button>
                </HStack>
              ) : null}
            </div>
          ))}
          {models.length ? null : <Text size="caption" tone="tertiary">还没有系统模型。新增后，Bot 才能选择它。</Text>}
        </div>
        {formOpen ? (
          <div className="prototype-model-form">
            <label className="prototype-field">
              <span>模型名称</span>
              <input className="prototype-input" value={draft.name} placeholder="例如 DeepSeek V4" onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <label className="prototype-field">
              <span>接口地址</span>
              <input className="prototype-input" value={draft.base_url} placeholder="https://api.example.com/v1" onChange={(event) => setDraft({ ...draft, base_url: event.target.value })} />
            </label>
            <div className="prototype-field">
              <span>上游模型 ID</span>
              <input
                ref={upstreamAnchor}
                className="prototype-input"
                value={draft.model}
                placeholder="输入模型 ID 或从上游选择"
                onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                onFocus={() => {
                  setUpstreamWidth(upstreamAnchor.current?.getBoundingClientRect().width)
                  setUpstreamOpen(true)
                }}
                onClick={() => {
                  setUpstreamWidth(upstreamAnchor.current?.getBoundingClientRect().width)
                  setUpstreamOpen(true)
                }}
              />
            </div>
            <AnchoredPanel open={upstreamOpen} onClose={() => setUpstreamOpen(false)} anchor={upstreamAnchor}>
              <div className="prototype-upstream-panel" style={{ width: upstreamWidth }}>
                <div className="prototype-upstream-list" role="listbox" aria-label="上游模型">
                  {upstreamModels.map((model) => (
                    <button key={model.id} role="option" aria-selected={model.id === draft.model} className={model.id === draft.model ? 'on' : ''} onClick={() => {
                      setDraft((current) => ({ ...current, model: model.id }))
                      setUpstreamOpen(false)
                    }}>
                      <Text size="callout" truncate>{model.id}</Text>
                      {model.name !== model.id ? <Text size="caption" tone="tertiary" truncate>{model.name}</Text> : null}
                    </button>
                  ))}
                  {upstreamModels.length ? null : <div className="prototype-upstream-empty" />}
                </div>
                <div className="prototype-upstream-footer">
                  <Text size="caption" tone="tertiary">{upstreamModels.length ? `已获取 ${upstreamModels.length} 个模型` : '尚未获取模型'}</Text>
                  <Button kind="secondary" onClick={() => void discoverUpstreamModels()} disabled={busy !== null}>{busy === 'discover-models' ? '获取中…' : '从上游获取'}</Button>
                </div>
              </div>
            </AnchoredPanel>
            <label className="prototype-field">
              <span>API 密钥</span>
              <input className="prototype-input" type="password" autoComplete="off" value={draft.api_key} placeholder={draft.id ? '留空则保留现有密钥' : '可留空或改用环境变量'} onChange={(event) => setDraft({ ...draft, api_key: event.target.value })} />
            </label>
            <label className="prototype-field">
              <span>密钥环境变量</span>
              <input className="prototype-input" value={draft.api_key_env} placeholder="可选，例如 MODEL_API_KEY" onChange={(event) => setDraft({ ...draft, api_key_env: event.target.value })} />
            </label>
            <HStack gap={8}>
              <Button onClick={() => void saveModel()} disabled={busy !== null}>{busy === 'save-model' ? '保存中…' : draft.id ? '更新模型' : '添加模型'}</Button>
              <Button kind="secondary" onClick={resetDraft} disabled={busy !== null}>取消</Button>
            </HStack>
          </div>
        ) : null}
      </div>
    </section>
  )
}
