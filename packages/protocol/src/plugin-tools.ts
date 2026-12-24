import { z } from 'zod'
import { translationsOf } from './localization'
import type { McpServer } from './mcp'

// Tools a plugin's backend gives the user's agents (contributes.tools; docs/PLUGINS.md, 给 Agent 的工具).
// Each plugin with tools is one record among the user's MCP servers, which switches it and picks its
// agents; what an agent is handed is one server serving every plugin's tools (PLUGIN_TOOLS_SERVER_NAME).
export const MAX_PLUGIN_TOOLS = 16
export const MAX_PLUGIN_TOOL_SCHEMA_BYTES = 8 * 1024
export const MAX_PLUGIN_TOOL_ARGS_BYTES = 256 * 1024
export const PLUGIN_TOOL_TEXT_LIMIT = 50_000

const nestedWithin = (value: unknown, levels: number): boolean => typeof value !== 'object' || value === null
  || (levels > 0 && Object.values(value).every((each) => nestedWithin(each, levels - 1)))
// Held to its depth and size before it is read as JSON values, which recurses: what is nested deep
// enough would throw instead of failing.
function jsonObject(what: string, maxBytes: number) {
  return z.preprocess((value, context) => {
    const refusal = !nestedWithin(value, 32) ? `${what} nest at most 32 deep` : new TextEncoder().encode(JSON.stringify(value) ?? '').length > maxBytes ? `${what} are at most ${maxBytes} bytes of JSON` : null
    if (refusal) context.addIssue({ code: 'custom', message: refusal })
    return value
  }, z.record(z.string(), z.json()))
}
// No '-', which parts it from the plugin in the name an agent calls (pluginToolName).
export const PluginToolName = z.string().regex(/^[a-z][a-z0-9_]{0,23}$/)
const Title = z.string().min(1).max(64)
const Description = z.string().min(1).max(1000)
// Plain data an agent's model provider reads, never compiled here. What a provider refuses at the
// top fails every message of the conversation rather than the tool, so it is refused up front.
const PropertyName = /^[A-Za-z0-9_.-]{1,64}$/
const PluginToolSchema = jsonObject('inputSchema contents', MAX_PLUGIN_TOOL_SCHEMA_BYTES)
  .refine((schema) => schema.type === 'object', { message: 'An inputSchema is a JSON Schema of type object' })
  .refine((schema) => !['oneOf', 'anyOf', 'allOf', '$ref'].some((key) => key in schema), { message: 'An inputSchema takes no oneOf, anyOf, allOf or $ref at its top level' })
  .refine(({ properties }) => properties === undefined || (typeof properties === 'object' && properties !== null && !Array.isArray(properties)
    && Object.keys(properties).every((name) => PropertyName.test(name))), { message: 'An inputSchema names its properties with letters, digits, _, . and -' })
// readOnly: it changes nothing anywhere, so a read-only conversation or stage may use it too.
export const PluginTool = z.object({
  name: PluginToolName, title: Title, description: Description,
  translations: translationsOf(z.object({ title: Title.optional(), description: Description.optional() })).optional(),
  inputSchema: PluginToolSchema,
  readOnly: z.literal(true).optional()
})
export type PluginTool = z.infer<typeof PluginTool>

// Written by a model, and not checked against inputSchema by core: the backend checks what it takes.
export const PluginToolArgs = jsonObject('Tool arguments', MAX_PLUGIN_TOOL_ARGS_BYTES)
export type PluginToolArgs = z.infer<typeof PluginToolArgs>
// isError: the tool failed in a way the agent is to read in text, such as an issue that is not there.
export const PluginToolResult = z.object({ text: z.string().max(PLUGIN_TOOL_TEXT_LIMIT), isError: z.boolean().optional() })
export type PluginToolResult = z.infer<typeof PluginToolResult>

// The one server an agent is handed for every plugin's tools. Outside McpServerName's pattern, as
// CHANNEL_MCP_SERVER_NAME is, so no server of the user's or a plugin's can hold it.
export const PLUGIN_TOOLS_SERVER_NAME = 'antumiPlugins'
// A tool as that server lists it.
export const PluginToolSpec = z.object({ name: z.string().max(64), title: z.string(), description: z.string(), inputSchema: z.record(z.string(), z.json()), readOnly: z.boolean() })
export type PluginToolSpec = z.infer<typeof PluginToolSpec>

// Stable across versions and languages; two ids sharing one is as good as impossible, and core
// lists the first only.
function shortHash(text: string): string {
  let hash = 0x811c9dc5
  for (const character of text) hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 0x01000193) >>> 0
  return hash.toString(36).padStart(7, '0').slice(-6)
}
// The id with its dots as '_', or when that is too long its last part and a hash. Every id has a
// dot, so the first always holds a '_' and the second never does.
function idWithin(id: string, limit: number): string {
  const slug = id.replaceAll('.', '_')
  return slug.length <= limit ? slug : `${(id.split('.').at(-1) ?? id).slice(0, limit - 7).replace(/-+$/, '')}-${shortHash(id)}`
}
// The name of a plugin's tools among the MCP servers (McpServerName).
export const pluginToolsRecordName = (pluginId: string): string => idWithin(pluginId, 32)
// What an agent calls a tool: at most 44 characters, so with the server's name and the prefix agents
// put before it (mcp__antumiPlugins__) it stays within the 64 that model providers take.
export const pluginToolName = (pluginId: string, tool: string): string => `${idWithin(pluginId, 19)}-${tool}`

// How a plugin's tools are saved among the MCP servers: a stdio server like any other, because a core
// from before them drops the whole list over a transport it does not know. Such a core runs its own
// Node with these args, which Node refuses as an unknown option before running anything.
export const PLUGIN_TOOLS_TRANSPORT = { type: 'stdio' as const, command: 'antumi-plugin-tools', args: ['--antumi-plugin-tools'], cwd: null, envKeys: [] }
export function isPluginToolsServer(server: Pick<McpServer, 'pluginId' | 'transport'>): boolean {
  return server.pluginId !== undefined && server.transport.type === 'stdio' && server.transport.command === PLUGIN_TOOLS_TRANSPORT.command
}
