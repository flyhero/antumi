import { PLUGIN_TOOLS_SERVER_NAME, type AntumiToolGroup, type McpServer as UserMcpServer } from '@antumi/protocol'
import type { AgentMcpServer, McpServer } from './agent-command'
import { mcpCommand } from './mcp-command'

// The tools every conversation has (showing a file the agent wrote, the browser), acting for this
// one conversation, whose tabs are the only ones it reaches; and the user's history, where allowed.
// off: the groups of tools the user turned off, left out of the list.
export function antumiChatMcpServer(home: string, conversationId: string, { history = false, todos = true, fast = false, off = [] }: { history?: boolean; todos?: boolean; fast?: boolean; off?: readonly AntumiToolGroup[] } = {}): McpServer {
  return mcpCommand('--home', home, '--conversation', conversationId, ...(history ? ['--history'] : []), ...(todos ? [] : ['--no-todos']), ...(fast ? ['--fast'] : []), ...(off.length ? ['--off', off.join(',')] : []))
}

// For a conversation opened for a chat platform's asker: the tools it may read projects with, and
// none of the above.
export function antumiChannelMcpServer(home: string, conversationId: string): McpServer {
  return mcpCommand('--home', home, '--conversation', conversationId, '--tool-set', 'channel')
}

// Every plugin's tools the conversation may use, as one server beside Antumi's own. Agents treat it as
// one of the user's: none of its tools are allowed ahead of time.
export function pluginToolsMcpServer(home: string, conversationId: string): AgentMcpServer {
  return { name: PLUGIN_TOOLS_SERVER_NAME, type: 'stdio', ...mcpCommand('--home', home, '--conversation', conversationId, '--tool-set', 'plugins') }
}

// One of the user's MCP servers as an agent is handed it. Antumi's launcher (mcp-main --run) starts a
// command with its env, and carries a server's messages where it needs headers; a server that
// needs nothing is reached at its address by the agent itself. readOnly: always through the
// launcher, which hands on only the server's read-only tools. A server the user signed in to goes through the
// launcher as well, whichever agent it is handed to: the tokens stay in Antumi's files.
export function userMcpServer(home: string, server: UserMcpServer, readOnly = false): AgentMcpServer {
  const { transport } = server
  if (!readOnly && transport.type === 'http' && transport.headerKeys.length === 0 && !server.signedIn) return { name: server.name, type: 'http', url: transport.url }
  return { name: server.name, type: 'stdio', ...mcpCommand('--home', home, '--run', server.name, ...(readOnly ? ['--read-only'] : [])) }
}
