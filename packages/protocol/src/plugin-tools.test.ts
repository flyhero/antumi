import { describe, expect, it } from 'vitest'
import { MOBILE_METHODS } from './mobile-access'
import { CHANNEL_MCP_SERVER_NAME, McpServer, McpServerName, RESERVED_MCP_SERVER_NAME } from './mcp'
import { pluginContributions, PluginInfo, PluginManifest } from './plugin'
import { accessCovered, pluginAccessAdded } from './plugin-access'
import { isPluginToolsServer, MAX_PLUGIN_TOOL_SCHEMA_BYTES, PLUGIN_TOOLS_SERVER_NAME, PLUGIN_TOOLS_TRANSPORT, pluginToolName, pluginToolsRecordName } from './plugin-tools'
import { isRpcMethod } from './rpc'

const tool = { name: 'find_issue', title: '查询事项', description: '按编号查一个事项', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }
const manifest = { id: 'acme.tracker', version: '1.0.0', engines: { antumi: '*' }, contributes: { tools: [tool] }, entry: { runtime: 'node', main: 'main.mjs' } }
const accepts = (contributes: object, rest: object = {}) => PluginManifest.safeParse({ ...manifest, contributes, ...rest }).success

describe('tools in a manifest', () => {
  it('counts as something the plugin contributes, by name', () => {
    expect(pluginContributions(PluginManifest.parse(manifest))).toEqual([{ kind: 'tool', name: 'find_issue' }])
  })

  it('needs an entry, distinct names and no more than sixteen', () => {
    expect(accepts({ tools: [tool] }, { entry: undefined })).toBe(false)
    expect(accepts({ tools: [tool, tool] })).toBe(false)
    const many = (count: number) => Array.from({ length: count }, (_, index) => ({ ...tool, name: `tool_${index}` }))
    expect(accepts({ tools: many(16) })).toBe(true)
    expect(accepts({ tools: many(17) })).toBe(false)
  })

  it('refuses a name or a schema an agent could not be given', () => {
    for (const name of ['', 'Find', 'find-issue', 'find.issue', '1st', 'a'.repeat(25)]) expect(accepts({ tools: [{ ...tool, name }] }), name).toBe(false)
    const schema = (inputSchema: unknown) => accepts({ tools: [{ ...tool, inputSchema }] })
    expect(schema({ type: 'object' })).toBe(true)
    for (const bad of [undefined, [], 'object', {}, { type: 'string' }, { type: 'object', oneOf: [] }, { type: 'object', properties: [] }, { type: 'object', properties: { 'a b': {} } }]) expect(schema(bad), JSON.stringify(bad)).toBe(false)
    expect(schema({ type: 'object', description: 'x'.repeat(MAX_PLUGIN_TOOL_SCHEMA_BYTES) })).toBe(false)
    // Nested as deep as a manifest's own limit allows, it is refused rather than thrown out of core.
    let deep: object = { type: 'object' }
    for (let depth = 0; depth < 1000; depth++) deep = { type: 'object', properties: { a: deep } }
    expect(schema(deep)).toBe(false)
  })

  it('keeps a server of the plugin off the name its tools are listed under, and leaves them room', () => {
    const servers = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `s${index}`, url: 'https://mcp.example.com' }))
    expect(accepts({ tools: [tool], mcpServers: [{ name: 'acme_tracker', url: 'https://mcp.example.com' }] })).toBe(false)
    expect(accepts({ tools: [tool], mcpServers: servers(15) })).toBe(true)
    expect(accepts({ tools: [tool], mcpServers: servers(16) })).toBe(false)
  })
})

describe('the names tools go by', () => {
  const ids = ['a.b', 'acme.tracker', 'acme.tracker-x', 'acme-tracker.x', 'antumi.tracker-linear', 'antumi.tracker-linear-2', `long.${'company-'.repeat(12)}tools`, `long.${'company-'.repeat(12)}tools2`]

  it('stay apart between plugins, legible, and within what agents and providers take', () => {
    const names = ids.map((id) => pluginToolName(id, 'x'.repeat(24)))
    expect(new Set(names).size).toBe(ids.length)
    for (const name of names) expect(`mcp__${PLUGIN_TOOLS_SERVER_NAME}__${name}`).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(pluginToolName('acme.tracker', 'find_issue')).toBe('acme_tracker-find_issue')
    expect(pluginToolName('antumi.tracker-linear', 'find_issue')).toMatch(/^tracker-line-[a-z0-9]{6}-find_issue$/)
  })

  it('give each plugin a server name of its own that the list takes', () => {
    const names = ids.map(pluginToolsRecordName)
    expect(new Set(names).size).toBe(ids.length)
    for (const name of names) expect(McpServerName.safeParse(name).success, name).toBe(true)
  })

  it('serve them under a name no other server can hold', () => {
    expect(McpServerName.safeParse(PLUGIN_TOOLS_SERVER_NAME).success).toBe(false)
    expect([RESERVED_MCP_SERVER_NAME, CHANNEL_MCP_SERVER_NAME]).not.toContain(PLUGIN_TOOLS_SERVER_NAME)
  })
})

it('saves the record as a server a core from before tools reads, told apart by its plugin', () => {
  const record = McpServer.parse({ name: 'acme_tracker', enabled: true, agents: ['claude'], transport: PLUGIN_TOOLS_TRANSPORT, createdAt: 1, updatedAt: 1, pluginId: 'acme.tracker' })
  expect(isPluginToolsServer(record)).toBe(true)
  // A user's server that runs a command of that name is still theirs.
  expect(isPluginToolsServer({ transport: record.transport })).toBe(false)
  expect(isPluginToolsServer({ pluginId: 'acme.tracker', transport: { ...PLUGIN_TOOLS_TRANSPORT, command: 'node' } })).toBe(false)
})

describe('an update that brings tools', () => {
  const without = { id: 'acme.tracker', entry: {}, contributes: {} }
  const withTools = { ...without, contributes: { tools: [tool] } }

  it('asks once, as for a new MCP server, and not for more of them', () => {
    const added = pluginAccessAdded(without, withTools)
    expect(added?.mcpServers).toEqual([{ name: 'acme_tracker', tools: true }])
    expect(pluginAccessAdded(withTools, { ...without, contributes: { tools: [tool, { ...tool, name: 'other' }] } })).toBeNull()
    expect(pluginAccessAdded(withTools, without)).toBeNull()
  })

  it('takes the approval of a client from before tools, which drops the field', () => {
    const added = pluginAccessAdded(without, withTools)
    if (!added) throw new Error('nothing added')
    expect(accessCovered(added, { ...added, mcpServers: [{ name: 'acme_tracker' }] })).toBe(true)
    expect(accessCovered(added, { ...added, mcpServers: [] })).toBe(false)
  })
})

it('leaves out of a listing a tool a client cannot read, never the plugin', () => {
  const info = PluginInfo.parse({ id: 'acme.tracker', version: '1.0.0', enabled: true, sources: [], versions: ['1.0.0'], origin: { kind: 'bundled' }, problem: null, tools: [tool, { name: 'From-Later' }] })
  expect(info.tools).toEqual([{ name: tool.name, title: tool.title, description: tool.description }])
})

it('keeps the plugins\' tools off phones', () => {
  for (const method of ['pluginTools.list', 'pluginTools.call']) {
    expect(isRpcMethod(method)).toBe(true)
    expect(Object.keys(MOBILE_METHODS)).not.toContain(method)
  }
})
