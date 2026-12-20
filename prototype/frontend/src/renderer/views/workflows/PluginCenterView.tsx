import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, CardSection, Pill, Spinner } from '../../components/Controls'
import { Icon } from '../../components/Icon'
import { Dialog } from '../../components/Overlay'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useStore } from '../../store/context'
import { configurePlugin, fetchPluginCatalog, installPlugin, refreshPluginCatalog, type PluginCatalog, type PluginGrant, type PluginPackage, type PluginVersion } from './plugin-api'
import './workflow-extensions.css'

type PluginView = 'repository' | 'configure'

interface EnableRequest {
  plugin: PluginPackage
  version: PluginVersion
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

function versionOrder(left: PluginVersion, right: PluginVersion) {
  return right.version.localeCompare(left.version, undefined, { numeric: true })
}

function PermissionList({ permissions }: { permissions: string[] }) {
  return permissions.length
    ? <HStack gap={5} wrap>{permissions.map((permission) => <Pill key={permission} outlined>{permission}</Pill>)}</HStack>
    : <Text size="caption" tone="secondary">无额外权限</Text>
}

function SchemaBlock({ title, schema }: { title: string; schema?: Record<string, unknown> }) {
  if (!schema) return null
  return (
    <details className="plugin-schema">
      <summary>{title}</summary>
      <pre>{JSON.stringify(schema, null, 2)}</pre>
    </details>
  )
}

function ActionList({ plugin, version }: { plugin: PluginPackage; version: PluginVersion }) {
  const actions = Object.entries(version.actions ?? {})
  if (!actions.length) return null
  return (
    <div className="plugin-actions">
      <VStack gap={2}>
        <Text size="caption" weight="semibold">动作（{actions.length}）</Text>
        <Text size="caption" tone="secondary">启用仍按整个插件包确认权限；运行单个动作时只使用该动作声明的权限。</Text>
      </VStack>
      <div className="plugin-action-list">
        {actions.map(([name, action]) => (
          <article className="plugin-action" key={name}>
            <HStack gap={8} wrap align="center">
              <Text weight="semibold">{name}</Text>
              <code className="plugin-action-ref">{plugin.name}@{version.version}/{name}</code>
            </HStack>
            <PermissionList permissions={action.permissions} />
            <SchemaBlock title="动作输入 Schema" schema={action.input} />
            <SchemaBlock title="动作输出 Schema" schema={action.output} />
          </article>
        ))}
      </div>
    </div>
  )
}

function LegacyGroup({ plugins, hint = '已被同类插件替代，仍可查看和管理已有授权', children }: { plugins: PluginPackage[]; hint?: string; children: ReactNode }) {
  if (!plugins.length) return null
  return (
    <details className="plugin-legacy-group">
      <summary className="plugin-legacy-summary">
        <span className="plugin-legacy-summary-content">
          <Text weight="semibold">旧插件</Text>
          <Pill outlined>{plugins.length}</Pill>
          <Text size="caption" tone="secondary">{hint}</Text>
        </span>
      </summary>
      <VStack gap={10} className="plugin-legacy-content">{children}</VStack>
    </details>
  )
}

export function PluginCenterView() {
  const store = useStore()
  const [view, setView] = useState<PluginView>('repository')
  const [catalog, setCatalog] = useState<PluginCatalog | null>(null)
  const [bot, setBot] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [enabling, setEnabling] = useState<EnableRequest | null>(null)

  useEffect(() => {
    let current = true
    void (async () => {
      try {
        const next = await fetchPluginCatalog(await store.ready())
        if (!current) return
        setCatalog(next)
        setBot((value) => value || next.bots[0]?.id || '')
      } catch (reason) {
        if (current) setError(errorText(reason))
      }
    })()
    return () => { current = false }
  }, [store])

  const selectedBot = catalog?.bots.find((item) => item.id === bot) ?? null
  const grants = useMemo(() => new Map((catalog?.grants ?? []).filter((grant) => grant.bot_id === bot).map((grant) => [grant.name, grant])), [bot, catalog?.grants])
  const currentPlugins = catalog?.plugins.filter((plugin) => !plugin.superseded_by) ?? []
  const legacyPlugins = catalog?.plugins.filter((plugin) => plugin.superseded_by) ?? []
  const legacyGrantCount = legacyPlugins.filter((plugin) => grants.has(plugin.name)).length

  async function run(label: string, operation: () => Promise<PluginCatalog>) {
    setBusy(label)
    setError(null)
    try {
      setCatalog(await operation())
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setBusy(null)
    }
  }

  function toggleVersions(name: string) {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  async function enable() {
    if (!enabling || !bot) return
    const request = enabling
    setEnabling(null)
    await run(`enable:${request.plugin.name}:${request.version.version}`, async () => configurePlugin(await store.ready(), {
      bot_id: bot,
      name: request.plugin.name,
      enabled: true,
      version: request.version.version,
      confirmed: true,
      permissions: request.version.permissions,
    }))
  }

  async function disable(grant: PluginGrant) {
    await run(`disable:${grant.name}`, async () => configurePlugin(await store.ready(), {
      bot_id: grant.bot_id,
      name: grant.name,
      enabled: false,
    }))
  }

  function renderRepositoryPlugin(plugin: PluginPackage) {
    const versions = [...plugin.versions].sort(versionOrder)
    const open = expanded.has(plugin.name)
    const actionCount = versions.reduce((count, version) => count + Object.keys(version.actions ?? {}).length, 0)
    return (
      <section className={`plugin-card${plugin.superseded_by ? ' legacy' : ''}`} key={plugin.name}>
        <button type="button" className="plugin-card-head" aria-expanded={open} onClick={() => toggleVersions(plugin.name)}>
          <VStack gap={2} grow>
            <HStack gap={7} wrap>
              <Text weight="semibold">{plugin.name}</Text>
              <Pill outlined>{plugin.kind}</Pill>
              {plugin.latest ? <Text size="caption" tone="secondary">最新 {plugin.latest}</Text> : null}
              {plugin.superseded_by ? <Pill outlined>由 {plugin.superseded_by} 替代</Pill> : null}
            </HStack>
            <Text size="caption" tone="secondary">{plugin.description || '未提供说明'}</Text>
          </VStack>
          <Text size="caption" tone="secondary">{plugin.versions.length} 个版本{actionCount ? ` · ${actionCount} 个动作` : ''} · {open ? '收起' : '展开'}</Text>
        </button>
        {open ? (
          <div className="plugin-version-list">
            {versions.map((version) => (
              <article className={`plugin-version${version.compatible ? '' : ' unavailable'}`} key={version.version}>
                <HStack gap={8} wrap align="center">
                  <Text weight="semibold">v{version.version}</Text>
                  {version.version === plugin.latest ? <Pill outlined>最新</Pill> : null}
                  {version.deprecated ? <Pill outlined>已弃用</Pill> : null}
                  {version.installed ? <Pill outlined>已部署</Pill> : null}
                  {!version.compatible ? <Pill outlined>不可用</Pill> : null}
                  <Text size="caption" tone="secondary">{(version.size / 1024).toFixed(1)} KB · 超时 {version.timeout_ms} ms · 宿主 ≥ {version.min_host}</Text>
                </HStack>
                <Text size="caption" tone="secondary" className="plugin-commit">{version.commit}</Text>
                <PermissionList permissions={version.permissions} />
                <ActionList plugin={plugin} version={version} />
                <SchemaBlock title="输入 Schema" schema={version.input} />
                <SchemaBlock title="输出 Schema" schema={version.output} />
                <HStack justify="flex-end" gap={8}>
                  <Button kind="secondary" disabled={!version.compatible || busy !== null}
                    onClick={() => void run(`install:${plugin.name}:${version.version}`, async () => installPlugin(await store.ready(), plugin.name, version.version))}>
                    {busy === `install:${plugin.name}:${version.version}` ? '部署中…' : version.installed ? '重新部署' : '部署到服务端'}
                  </Button>
                </HStack>
              </article>
            ))}
          </div>
        ) : null}
      </section>
    )
  }

  function renderConfigPlugin(plugin: PluginPackage) {
    const grant = grants.get(plugin.name) ?? null
    const installed = [...plugin.versions].filter((version) => version.installed && version.compatible).sort(versionOrder)
    const fallback = grant && installed.some((version) => version.version === grant.version) ? grant.version : installed[0]?.version ?? ''
    const selectedVersion = chosen[plugin.name] ?? fallback
    const version = installed.find((item) => item.version === selectedVersion) ?? null
    const previous = grant?.previous ? plugin.versions.find((item) => item.version === grant.previous && item.installed && item.compatible) ?? null : null
    return (
      <section className={`plugin-config-card${plugin.superseded_by ? ' legacy' : ''}`} key={plugin.name}>
        <HStack gap={8} wrap align="center">
          <VStack gap={1} grow>
            <HStack gap={7} wrap>
              <Text weight="semibold">{plugin.name}</Text>
              {plugin.superseded_by ? <Pill outlined>由 {plugin.superseded_by} 替代</Pill> : null}
              {grant?.enabled ? <Pill outlined>已启用</Pill> : grant ? <Pill outlined>已禁用</Pill> : null}
            </HStack>
            <Text size="caption" tone="secondary">{grant ? `当前 v${grant.version}` : '尚未为这个 Bot 启用'}</Text>
          </VStack>
          {installed.length ? (
            <select className="plugin-select plugin-version-select" value={selectedVersion} disabled={busy !== null || !version}
              onChange={(event) => setChosen((current) => ({ ...current, [plugin.name]: event.target.value }))}>
              {installed.map((item) => <option key={item.version} value={item.version}>v{item.version}</option>)}
            </select>
          ) : <Text size="caption" tone="attention">先从仓库部署兼容版本</Text>}
        </HStack>
        {grant ? <PermissionList permissions={grant.permissions} /> : version ? <PermissionList permissions={version.permissions} /> : null}
        {version ? <ActionList plugin={plugin} version={version} /> : null}
        {grant?.warning ? <Text size="caption" tone="attention" role="status">{grant.warning}</Text> : null}
        <HStack gap={8} wrap justify="flex-end">
          {grant?.enabled ? <Button kind="secondary" disabled={busy !== null} onClick={() => void disable(grant)}>禁用</Button> : null}
          {grant?.enabled && previous && previous.version !== grant.version ? (
            <Button kind="secondary" disabled={busy !== null} onClick={() => setEnabling({ plugin, version: previous })}>回滚到 v{previous.version}</Button>
          ) : null}
          {version && (!grant?.enabled || grant.version !== version.version) ? (
            <Button disabled={busy !== null} onClick={() => setEnabling({ plugin, version })}>
              {grant?.enabled ? `切换到 v${version.version}` : '确认并启用'}
            </Button>
          ) : null}
        </HStack>
      </section>
    )
  }

  if (!catalog) {
    return (
      <div className="plugin-center plugin-center-loading">
        {error ? <Text role="alert" tone="danger">{error}</Text> : <><Spinner /><Text tone="secondary">正在读取插件仓库…</Text></>}
      </div>
    )
  }

  return (
    <div className="plugin-center">
      <div className="workflow-extension-heading">
        <Icon name="shippingbox" size={24} weight="medium" />
        <VStack gap={2} grow>
          <Text size="title" weight="semibold">插件</Text>
          <Text size="caption" tone="secondary">仓库自动拉取；运行版本与 Bot 授权分别管理。宿主 v{catalog.host_version}</Text>
        </VStack>
        <div className="workflow-extension-tabs" role="tablist" aria-label="插件页面">
          <button type="button" role="tab" aria-selected={view === 'repository'} className={view === 'repository' ? 'selected' : ''} onClick={() => setView('repository')}>仓库目录</button>
          <button type="button" role="tab" aria-selected={view === 'configure'} className={view === 'configure' ? 'selected' : ''} onClick={() => setView('configure')}>Bot 配置</button>
        </div>
        <Button kind="secondary" disabled={busy !== null} onClick={() => void run('refresh', async () => refreshPluginCatalog(await store.ready()))}>
          {busy === 'refresh' ? '刷新中…' : '刷新仓库'}
        </Button>
      </div>

      <div className="workflow-extension-scroll">
        {error ? <div className="plugin-alert" role="alert"><Text tone="danger">{error}</Text></div> : null}
        {catalog.warnings.length ? <div className="plugin-alert" role="status">{catalog.warnings.map((warning) => <Text key={warning} size="caption">{warning}</Text>)}</div> : null}

        {view === 'repository' ? (
          <VStack gap={10}>
            {catalog.plugins.length === 0 ? (
              <CardSection title="暂无插件"><Text tone="secondary">刷新仓库后，这里会显示可安装版本。</Text></CardSection>
            ) : (
              <>
                {currentPlugins.map(renderRepositoryPlugin)}
                <LegacyGroup plugins={legacyPlugins}>{legacyPlugins.map(renderRepositoryPlugin)}</LegacyGroup>
              </>
            )}
          </VStack>
        ) : (
          <VStack gap={10}>
            <section className="plugin-bot-picker">
              <VStack gap={3}>
                <Text size="caption" tone="secondary">选择 Bot</Text>
                <select className="plugin-select" value={bot} disabled={busy !== null} onChange={(event) => { setBot(event.target.value); setChosen({}) }}>
                  {catalog.bots.length === 0 ? <option value="">暂无可用 Bot</option> : null}
                  {catalog.bots.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
                </select>
              </VStack>
              <Text size="caption" tone="secondary">权限按 Bot 单独保存。启用时确认整个插件包权限；单个动作运行时只使用该动作自身权限。切换本身不会运行；切换后首次执行失败时，后端会回退到上一版。</Text>
            </section>

            {!selectedBot ? <CardSection title="没有可配置的 Bot"><Text tone="secondary">先创建一个永久 Bot。</Text></CardSection> : (
              <>
                {currentPlugins.map(renderConfigPlugin)}
                <LegacyGroup plugins={legacyPlugins} hint={legacyGrantCount ? `当前 Bot 有 ${legacyGrantCount} 项旧授权，仍可查看和管理` : undefined}>
                  {legacyPlugins.map(renderConfigPlugin)}
                </LegacyGroup>
                {!catalog.plugins.length ? <CardSection title="暂无插件"><Text tone="secondary">先在仓库目录部署插件。</Text></CardSection> : null}
              </>
            )}
          </VStack>
        )}
      </div>

      <Dialog
        open={enabling !== null}
        title={enabling ? `为 ${selectedBot?.name ?? 'Bot'} 启用 ${enabling.plugin.name}@${enabling.version.version}？` : ''}
        message={enabling ? `插件将获得以下全部权限（按整个包确认）：\n${enabling.version.permissions.join('、') || '无额外权限'}\n\n确认后会按这个精确版本和整个包权限启用。运行单个动作时只使用该动作自身权限。` : null}
        cancel="取消"
        actions={[{ title: '确认启用', action: () => void enable() }]}
        onClose={() => setEnabling(null)}
      />
    </div>
  )
}
