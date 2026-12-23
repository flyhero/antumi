import { agentDescriptor, isPluginToolsServer, pluginToolName, type AgentKind, type McpProbe, type McpServer, type PluginTool, type PluginToolArgs, type PluginToolSpec } from '@antumi/protocol'
import type { McpServerStore } from './mcp-servers'
import type { PluginService } from './plugin-service'

// What an agent may use of the plugins' tools: its kind, whether it only reads, and the MCP servers
// its saved agent picked by name (null: all the user shares with it).
export type PluginToolUse = { agent: AgentKind; readOnly: boolean; selected: readonly string[] | null }
type Offered = { pluginId: string; tool: PluginTool; name: string }
type Outcome = { text: string; isError: boolean }

const failed = (text: string): Outcome => ({ text, isError: true })

// The tools plugins give agents (contributes.tools), as the one MCP server that serves them all asks
// for them (mcp-plugin-tools.ts). Their records among the user's MCP servers say who gets them, read
// anew each time: what the user, a plugin's update or its switch changed counts from the next call.
export class PluginTools {
  constructor(
    private readonly servers: Pick<McpServerStore, 'list' | 'forAgent'>,
    private readonly plugins: Pick<PluginService, 'toolsOf' | 'tool'>,
    // What a conversation's agent may use now; null when it is given none (locked down, not running, gone).
    private readonly useOf: (conversationId: string) => PluginToolUse | null
  ) {}

  // The records an agent is given, as it would be the user's own servers.
  private records({ agent, selected }: PluginToolUse): McpServer[] {
    if (!agentDescriptor(agent).capabilities.userMcp) return []
    return this.servers.forAgent(agent).filter((server) => isPluginToolsServer(server) && (selected === null || selected.includes(server.name)))
  }

  private offered(use: PluginToolUse): Offered[] {
    const taken = new Set<string>()
    return this.records(use).flatMap(({ pluginId }) => pluginId === undefined ? [] : this.plugins.toolsOf(pluginId).flatMap((tool) => {
      const name = pluginToolName(pluginId, tool.name)
      if ((use.readOnly && !tool.readOnly) || taken.has(name)) return []
      taken.add(name)
      return [{ pluginId, tool, name }]
    }))
  }

  // Whether an agent starting so has any, so one that has none is started without the server.
  any(use: PluginToolUse): boolean { return this.offered(use).length > 0 }

  // The names of the records whose tools it gets, as a saved agent picks them.
  recordNames(use: PluginToolUse): string[] {
    const giving = new Set(this.offered(use).map(({ pluginId }) => pluginId))
    return this.records(use).filter(({ pluginId }) => pluginId !== undefined && giving.has(pluginId)).map(({ name }) => name)
  }

  list(conversationId: string): PluginToolSpec[] {
    const use = this.useOf(conversationId)
    return use ? this.offered(use).map(({ tool, name }) => ({ name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema, readOnly: tool.readOnly === true })) : []
  }

  // Never throws: what went wrong is the agent's to read. Checked against what it may use now, not
  // what it was listed.
  async call(conversationId: string, name: string, args: PluginToolArgs, signal: AbortSignal): Promise<Outcome> {
    const use = this.useOf(conversationId)
    if (!use) return failed('这个会话不能使用插件的工具')
    const found = this.offered(use).find((each) => each.name === name)
    if (!found) return failed(`工具 ${name} 现在不可用：它的插件可能已停用、卸载或更新，或者这个工具没有开放给当前会话。请不要重试，换别的办法或告诉用户`)
    try {
      const { text, isError } = await this.plugins.tool(found.pluginId, found.tool.name, args, conversationId, signal)
      return { text, isError: isError === true }
    } catch (error) { return failed(error instanceof Error ? error.message : String(error)) }
  }

  // What testing a record finds, from its plugin's manifest: nothing is started for it. Null for a
  // server that is not one.
  probe(name: string): McpProbe | null {
    const server = this.servers.list().find((each) => each.name === name && isPluginToolsServer(each))
    if (!server?.pluginId) return null
    const tools = this.plugins.toolsOf(server.pluginId).map((tool) => ({ name: tool.name, description: tool.description }))
    return { ok: tools.length > 0, tools, error: tools.length > 0 ? null : '插件现在没有提供工具，请查看插件是否正常或需要更新', stderr: null, at: Date.now() }
  }
}
