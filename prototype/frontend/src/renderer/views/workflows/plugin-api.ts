import type { HostClient } from '../../client/host-client'

export interface PluginSchema {
  type?: string
  [key: string]: unknown
}

export interface PluginAction {
  input?: PluginSchema
  output?: PluginSchema
  permissions: string[]
}

export interface PluginVersion {
  version: string
  commit: string
  sha256: string
  size: number
  kind: string
  permissions: string[]
  timeout_ms: number
  min_host: string
  deprecated: boolean
  installed: boolean
  compatible: boolean
  input?: PluginSchema
  output?: PluginSchema
  actions?: Record<string, PluginAction>
}

export interface PluginPackage {
  name: string
  description: string
  kind: string
  latest: string
  versions: PluginVersion[]
  superseded_by?: string
}

export interface PluginGrant {
  bot_id: string
  name: string
  version: string
  previous: string | null
  enabled: boolean
  permissions: string[]
  warning: string | null
}

export interface PluginBot {
  id: string
  name: string
}

export interface PluginCatalog {
  host_version: string
  plugins: PluginPackage[]
  grants: PluginGrant[]
  bots: PluginBot[]
  warnings: string[]
}

const catalog = (client: HostClient) => client.call<PluginCatalog>('pluginCatalog')

export const fetchPluginCatalog = catalog

export const refreshPluginCatalog = (client: HostClient) =>
  client.call<PluginCatalog>('refreshPlugins', {})

export const installPlugin = (client: HostClient, name: string, version: string) =>
  client.call<PluginCatalog>('installPlugin', { name, version })

export const configurePlugin = (client: HostClient, input: {
  bot_id: string
  name: string
  enabled: boolean
  version?: string
  confirmed?: true
  permissions?: string[]
}) => client.call<PluginCatalog>('configurePlugin', input)
