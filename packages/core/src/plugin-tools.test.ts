import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PLUGIN_TOOLS_TRANSPORT, type AgentKind, type PluginInfo, type PluginManifest, type PluginViewTarget } from '@antumi/protocol'
import { McpServerStore } from './mcp-servers'
import { backendService, pluginFixture } from './plugin-fixtures'
import { PluginMcpServers } from './plugin-mcp-servers'
import { memoryFixture } from './memory-fixtures'
import type { PluginSendTarget } from './plugin-conversations'
import { PluginTools, type PluginToolUse } from './plugin-tools'

const SCHEMA = { type: 'object', properties: { key: { type: 'string' } } }
const TOOLS = [
  { name: 'find_issue', title: '查询事项', description: '按编号查一个事项', inputSchema: SCHEMA, readOnly: true },
  { name: 'add_note', title: '添加备注', description: '给事项加一条备注', inputSchema: SCHEMA }
]
const chat = 'c1'
const silent = () => new AbortController().signal

// Each call is a process of its own, slow to start where the machine is busy.
describe('tools plugins give agents, through a real plugin process', { timeout: 20_000 }, () => {
  let root: string
  let backend: Awaited<ReturnType<typeof backendService>>
  let servers: McpServerStore
  let use: PluginToolUse | null
  let tools: PluginTools
  // The plugin reads conversation c1, and only with conversations:read.
  const targets = (manifest: PluginManifest, target: PluginViewTarget) => !manifest.access?.antumi.some((grant) => grant.scope === 'conversations:read') ? 'access-denied' : target.id === chat ? null : 'not-found'
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-tools-'))
    backend = await backendService(root, { targets }, undefined, '0.23.4-beta.4')
    servers = new McpServerStore(path.join(root, 'mcp-servers.json'), backend.credentials)
    await servers.load()
    backend.plugins.addContributor(new PluginMcpServers(servers))
    use = { agent: 'claude', readOnly: false, selected: null }
    tools = new PluginTools(servers, backend.plugins, () => use)
  })
  afterEach(async () => { await backend.close(); await rm(root, { recursive: true, force: true }) })

  const install = async (id: string, behavior: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, version = '1.0.0'): Promise<PluginInfo> => {
    const from = path.join(root, `input-${id}-${version}`)
    const { contributes, ...rest } = extra
    await pluginFixture(from, { id, version, source: null, behavior: { features: ['tool'], ...behavior }, extra: { ...rest, contributes: { tools: TOOLS, ...(typeof contributes === 'object' ? contributes : {}) } } })
    return backend.plugins.install({ kind: 'local', path: from })
  }
  const calls = async (id: string) => (await readFile(path.join(root, 'plugins', id, '1.0.0', 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line): { params: Record<string, unknown> } => JSON.parse(line))
  const names = () => tools.list(chat).map(({ name }) => name)
  const setServer = async (name: string, choice: { enabled?: boolean; agents?: AgentKind[] }) => {
    const { command, args, cwd } = PLUGIN_TOOLS_TRANSPORT
    await servers.save({ name, previousName: name, enabled: true, agents: ['claude'], ...choice, transport: { type: 'stdio', command, args, cwd, env: [] } })
  }

  it('lists each plugin as one server among the user\'s, and all their tools together', async () => {
    const info = await install('acme.tracker')
    await install('other.tracker')
    expect(info.contributions).toEqual([{ kind: 'tool', name: 'find_issue' }, { kind: 'tool', name: 'add_note' }])
    expect(info.tools?.map(({ title }) => title)).toEqual(['查询事项', '添加备注'])
    expect(info.skipped).toBeUndefined()
    expect(servers.list().map(({ name, pluginId, enabled }) => ({ name, pluginId, enabled }))).toEqual([{ name: 'acme_tracker', pluginId: 'acme.tracker', enabled: true }, { name: 'other_tracker', pluginId: 'other.tracker', enabled: true }])
    expect(names()).toEqual(['acme_tracker-find_issue', 'acme_tracker-add_note', 'other_tracker-find_issue', 'other_tracker-add_note'])
    expect(tools.list(chat)[0]).toEqual({ name: 'acme_tracker-find_issue', title: '查询事项', description: '按编号查一个事项', inputSchema: SCHEMA, readOnly: true })
    expect(tools.probe('acme_tracker')).toMatchObject({ ok: true, tools: [{ name: 'find_issue', description: '按编号查一个事项' }, { name: 'add_note' }] })
    expect(await calls('acme.tracker')).toEqual([])
  })

  it('runs a call with its arguments and context, telling the plugin the conversation only when it may read it', async () => {
    await install('acme.tracker', {}, { access: { antumi: [{ scope: 'conversations:read' }] } })
    await install('other.tracker')
    await expect(tools.call(chat, 'acme_tracker-find_issue', { key: 'ABC-1' }, silent())).resolves.toEqual({ text: 'find_issue: {"key":"ABC-1"}', isError: false })
    await expect(tools.call(chat, 'other_tracker-find_issue', {}, silent())).resolves.toMatchObject({ isError: false })
    const [readable] = await calls('acme.tracker')
    expect(readable?.params).toMatchObject({ name: 'find_issue', args: { key: 'ABC-1' }, conversationId: chat, context: { dataDir: expect.any(String) } })
    expect((await calls('other.tracker'))[0]?.params).not.toHaveProperty('conversationId')
    expect(backend.plugins.runs('acme.tracker').runs[0]).toMatchObject({ kind: 'tool', name: 'find_issue', outcome: 'ok' })
  })

  it('serves the host inside a call', async () => {
    await install('acme.tracker', { hostCalls: [{ method: 'storage.set', params: { key: 'q', value: 1 } }, { method: 'storage.get', params: { key: 'q' } }] }, { access: {} })
    const { text } = await tools.call(chat, 'acme_tracker-find_issue', {}, silent())
    expect(JSON.parse(text)).toEqual([expect.objectContaining({ result: {} }), expect.objectContaining({ result: { value: 1 } })])
  })

  it('gives a conversation that only reads the read-only tools, listed and called', async () => {
    await install('acme.tracker')
    use = { agent: 'claude', readOnly: true, selected: null }
    expect(names()).toEqual(['acme_tracker-find_issue'])
    await expect(tools.call(chat, 'acme_tracker-add_note', {}, silent())).resolves.toMatchObject({ isError: true })
    await expect(tools.call(chat, 'acme_tracker-find_issue', {}, silent())).resolves.toMatchObject({ isError: false })
    expect((await calls('acme.tracker')).map(({ params }) => params.name)).toEqual(['find_issue'])
  })

  it('gives a saved agent the tools of the plugins it picked by name, and no others', async () => {
    await install('acme.tracker')
    await install('other.tracker')
    use = { agent: 'claude', readOnly: false, selected: ['other_tracker'] }
    expect(names()).toEqual(['other_tracker-find_issue', 'other_tracker-add_note'])
    await expect(tools.call(chat, 'acme_tracker-find_issue', {}, silent())).resolves.toMatchObject({ isError: true })
    expect(tools.recordNames({ ...use, selected: ['acme_tracker', 'docs'] })).toEqual(['acme_tracker'])
    use = { ...use, selected: [] }
    expect(names()).toEqual([])
    expect(tools.any(chat, use)).toBe(false)
  })

  it('follows the switch and the agents picked in settings at the next call, and answers no conversation that has none', async () => {
    await install('acme.tracker')
    const refused = async () => { await expect(tools.call(chat, 'acme_tracker-find_issue', {}, silent())).resolves.toMatchObject({ isError: true }); expect(names()).toEqual([]) }
    await setServer('acme_tracker', { enabled: false })
    await refused()
    await setServer('acme_tracker', { agents: ['codex'] })
    await refused()
    await setServer('acme_tracker', {})
    expect(names()).toHaveLength(2)
    use = null
    await refused()
    expect(await calls('acme.tracker')).toEqual([])
  })

  const colleague = { channelId: '0b5c3a1e-7f2d-4c8e-9a61-2d4f8e7c1b30', platform: 'slack' as const, asker: 'u', place: 'p', open: true }
  it.each<[string, Partial<PluginSendTarget>]>([
    ['a chat platform\'s asker who is not the owner', { channel: colleague }],
    ['an automatic source run', { autoInvestigationId: 'a' }],
    ['a member either handed work to', { parentConversationId: 'above' }]
  ])('keeps a memory store\'s tools from %s, listed and called', async (_name, fields) => {
    const plain = { channel: null, helperOf: null, taskId: null, archivedAt: null }
    let conversation: PluginSendTarget = plain
    const { memory } = memoryFixture({ conversation: (id) => id === 'above' ? { ...plain, channel: colleague } : conversation })
    await install('acme.mem', { features: ['tool', 'memoryRecall'] }, { engines: { antumi: '>=0.23.4-beta.4' }, access: { antumi: [{ scope: 'conversations:content' }, { scope: 'conversations:send' }] }, contributes: { memory: { label: 'Mem' } } })
    await install('other.tracker')
    // Until the judge is there, nothing of the store's is given out.
    expect(names()).toEqual(['other_tracker-find_issue', 'other_tracker-add_note'])
    tools.setServesOthers((id) => memory.servesOthers(id))
    expect(names()).toEqual(['acme_mem-find_issue', 'acme_mem-add_note', 'other_tracker-find_issue', 'other_tracker-add_note'])
    await expect(tools.call(chat, 'acme_mem-find_issue', {}, silent())).resolves.toMatchObject({ isError: false })
    conversation = { ...plain, ...fields }
    expect(names()).toEqual(['other_tracker-find_issue', 'other_tracker-add_note'])
    await expect(tools.call(chat, 'acme_mem-find_issue', {}, silent())).resolves.toMatchObject({ isError: true })
    expect(await calls('acme.mem')).toHaveLength(1)
    expect(tools.any(chat, { agent: 'claude', readOnly: false, selected: ['acme_mem'] })).toBe(false)
    conversation = { ...plain, channel: { ...colleague, owner: true } }
    expect(names()).toHaveLength(4)
  })

  it('answers with an error once the plugin is off, back when it is on, and by the new version after an update', async () => {
    const info = await install('acme.tracker')
    await setServer('acme_tracker', { agents: ['claude', 'codex'] })
    await backend.plugins.setEnabled(info.id, false)
    const off = await tools.call(chat, 'acme_tracker-find_issue', {}, silent())
    expect(off).toMatchObject({ isError: true, text: expect.stringContaining('现在不可用') })
    expect(servers.list()).toEqual([])
    await backend.plugins.setEnabled(info.id, true)
    expect(servers.list()[0]?.agents).toEqual(['claude', 'codex'])
    await expect(tools.call(chat, 'acme_tracker-find_issue', {}, silent())).resolves.toMatchObject({ isError: false })
    await install('acme.tracker', {}, { contributes: { tools: TOOLS.slice(1) } }, '1.1.0')
    await expect(tools.call(chat, 'acme_tracker-find_issue', {}, silent())).resolves.toMatchObject({ isError: true })
    await expect(tools.call(chat, 'acme_tracker-add_note', {}, silent())).resolves.toMatchObject({ isError: false })
  })

  it('asks before an update that brings the first tools', async () => {
    await install('acme.tracker', {}, { contributes: { tools: undefined, commands: [{ id: 'go', title: 'Go' }] } })
    await expect(install('acme.tracker', {}, {}, '1.1.0')).rejects.toMatchObject({ reason: 'plugin-access-widened', payload: { added: { mcpServers: [{ name: 'acme_tracker', tools: true }] } } })
  })

  it('hands the agent what went wrong, without the secrets the call carried', async () => {
    const info = await install('acme.tracker', { replyError: 'GET https://x.test/?token=hunter2-token refused' }, { contributes: { settings: [{ type: 'secret', key: 'token', label: 'Token', required: true }] } })
    await backend.plugins.saveSettings(info.id, { token: 'hunter2-token' })
    await expect(tools.call(chat, 'acme_tracker-find_issue', {}, silent())).resolves.toEqual({ text: 'GET https://x.test/?token=••• refused', isError: true })
    await install('acme.said', { tool: { text: 'No such issue', isError: true } })
    await expect(tools.call(chat, 'acme_said-find_issue', {}, silent())).resolves.toEqual({ text: 'No such issue', isError: true })
    await install('acme.endless', { tool: { text: 'x'.repeat(50_001) } })
    await expect(tools.call(chat, 'acme_endless-find_issue', {}, silent())).resolves.toMatchObject({ isError: true, text: expect.not.stringContaining('xxx') })
  })

  it('leaves out a plugin whose SDK does not answer tools once that is known', async () => {
    await install('acme.old', { features: ['command'] })
    await expect(tools.call(chat, 'acme_old-find_issue', {}, silent())).resolves.toMatchObject({ isError: true })
    expect(names()).toEqual([])
    expect(tools.probe('acme_old')).toMatchObject({ ok: false, error: expect.stringContaining('更新') })
  })

  it('runs two calls of a plugin at once, the rest waiting, and drops one whose caller went away', async () => {
    await install('acme.tracker', { replyDelay: 500 })
    const gone = new AbortController()
    const answers = [1, 2, 3].map((n) => tools.call(chat, 'acme_tracker-find_issue', { n }, silent()))
    const dropped = tools.call(chat, 'acme_tracker-find_issue', { n: 4 }, gone.signal)
    gone.abort()
    await expect(dropped).resolves.toMatchObject({ isError: true })
    expect((await Promise.all(answers)).map(({ isError }) => isError)).toEqual([false, false, false])
    expect(await calls('acme.tracker')).toHaveLength(3)
  })

  it('says why its tools could not be taken in when the user already has a server of that name', async () => {
    await servers.save({ name: 'acme_tracker', previousName: null, enabled: true, agents: ['claude'], transport: { type: 'stdio', command: 'mine', args: [], cwd: null, env: [] } })
    await install('acme.tracker')
    const [info] = backend.plugins.list()
    expect(info?.skipped).toEqual(['find_issue', 'add_note'].map((name) => ({ kind: 'tool', name, reason: expect.stringMatching(/同名.*acme_tracker/) })))
    expect(names()).toEqual([])
    expect(tools.probe('acme_tracker')).toBeNull()
  })

  it('fails at once, running nothing, in a core from before tools that starts its record as a plugin\'s script', async () => {
    await install('acme.tracker')
    const transport = servers.resolve('acme_tracker')?.transport
    if (transport?.type !== 'stdio') throw new Error('not stdio')
    const run = spawnSync(transport.command, transport.args, { env: { ...process.env, ...transport.env }, input: '', timeout: 10_000, encoding: 'utf8' })
    expect(run.status).toBe(9)
    expect(run.stdout).toBe('')
    expect(run.stderr).toContain('bad option')
  })
})
