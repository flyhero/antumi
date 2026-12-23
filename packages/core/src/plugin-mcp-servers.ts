import path from 'node:path'
import { PLUGIN_TOOLS_TRANSPORT, pluginToolsRecordName, type McpTransport, type PluginSkipped } from '@antumi/protocol'
import type { McpServerStore } from './mcp-servers'
import { PLUGIN_MCP_COMMAND } from './mcp-servers'
import type { ActivePlugin, PluginContributor } from './plugin-contributor'
import { packagePath } from './plugin-package'

// Takes a plugin's MCP servers in as user servers marked as the plugin's. A script in the package
// runs on Antumi's own Node, found when the server starts (McpServerStore.resolve), by the agent as
// any user server; a remote one is reached at its https address. The tools its backend gives agents (contributes.tools) are
// one more record, whose switch and agents PluginTools reads; no agent starts it. No plugin code runs here.
export class PluginMcpServers implements PluginContributor {
  readonly kind = 'mcpServer' as const
  readonly also = 'tool' as const

  constructor(private readonly store: McpServerStore) {}

  async apply(plugin: ActivePlugin): Promise<PluginSkipped[]> {
    const desired: { name: string; transport: McpTransport }[] = []
    const unusable: PluginSkipped[] = []
    for (const server of plugin.manifest.contributes.mcpServers ?? []) {
      try {
        desired.push({
          name: server.name,
          transport: 'url' in server
            ? { type: 'http', url: server.url, headerKeys: [] }
            : { type: 'stdio', command: PLUGIN_MCP_COMMAND, args: [packagePath(plugin.directory, server.main)], cwd: path.resolve(plugin.directory), envKeys: [] }
        })
      } catch (error) {
        unusable.push({ kind: this.kind, name: server.name, reason: error instanceof Error ? error.message : '路径无效' })
      }
    }
    const tools = plugin.manifest.contributes.tools ?? []
    const record = pluginToolsRecordName(plugin.id)
    if (tools.length > 0) desired.push({ name: record, transport: PLUGIN_TOOLS_TRANSPORT })
    const skipped = await this.store.applyPlugin(plugin.id, desired)
    return [...unusable, ...skipped.flatMap(({ name, reason }): PluginSkipped[] => name === record && tools.length > 0
      ? tools.map((tool) => ({ kind: this.also, name: tool.name, reason: `${reason}（${record}）` }))
      : [{ kind: this.kind, name, reason }])]
  }

  async suspend(pluginId: string): Promise<void> {
    await this.store.suspendPlugin(pluginId)
  }

  async remove(pluginId: string): Promise<void> {
    await this.store.applyPlugin(pluginId, [])
  }

  async retain(installed: ReadonlySet<string>, enabled: ReadonlySet<string>): Promise<void> {
    await this.store.retainPlugins(installed, enabled)
  }
}
