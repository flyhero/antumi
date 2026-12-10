import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentProfile,
  AgentProfileFields,
  ConfigTransferBundle,
  DiscussionPreset,
  DiscussionPresetFields,
  Squad,
  SquadFields,
  type AgentGroup,
  type AgentProfile as Profile,
  type ModelProvider,
  type Squad as Team
} from '@antumi/protocol'
import { ConfigImportStore, ConfigTransferService } from './config-transfer'
import { ChatCommandStore } from './chat-commands'
import { CredentialStore } from './credential-store'
import { McpServerStore } from './mcp-servers'
import { ModelProviderStore } from './model-providers'
import { TaskStore } from './task-store'

const LEAD = '44444444-4444-4444-8444-444444444444'
const DEV = '55555555-5555-4555-8555-555555555555'
const SOURCE_KEY = 'sk-source-secret-key-1234'
const SOURCE_MCP_TOKEN = 'ghp_source_mcp_token_1234'
const SOURCE_HEADER_SECRET = 'Bearer abcdefghijklmnop'
// No keyword and no known prefix: only a structural rule, not a pattern, keeps this out.
const INERT = 'Zq7Rt0pLmW4xYb2NcV6hK8sDfG1jH5'

const model = { id: 'model-one', label: null, contextWindow: null, maxOutput: null, efforts: [] }
const models = [model]

type Harness = ReturnType<typeof harness>
let harnesses: Array<{ dir: string; close: () => void }> = []

function harness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-config-transfer-'))
  let clock = 1_000
  const now = () => clock++
  const registryFile = path.join(dir, 'config-imports.json')
  const registry = new ConfigImportStore(registryFile)
  const existingPaths = new Set<string>()
  const checkedPaths: string[] = []
  const groups: AgentGroup[] = []
  const agents: Profile[] = []
  const squads: Team[] = []
  const presets: DiscussionPreset[] = []
  const database = path.join(dir, 'antumi.db')
  const tasks = new TaskStore(database)
  const commandStore = new ChatCommandStore(database, () => {}, now)
  const credentials = new CredentialStore(path.join(dir, 'credentials.json'))
  let providerSeq = 0
  const providers = new ModelProviderStore(path.join(dir, 'model-providers.json'), credentials, () => {}, (kind) => `${kind}-${++providerSeq}`)
  const mcp = new McpServerStore(path.join(dir, 'mcp-servers.json'), credentials)
  const profiles = {
    list: () => agents,
    saved: (id: string) => agents.find((profile) => profile.id === id) ?? null,
    groups: () => groups,
    saveGroup: (name: string) => {
      const group: AgentGroup = { id: randomUUID(), name, createdAt: now(), updatedAt: now() }
      groups.push(group)
      return group
    },
    save: (fields: AgentProfileFields, id?: string, groupId?: string | null): Profile => {
      const at = now()
      const previous = id ? agents.find((profile) => profile.id === id) : undefined
      const profile = AgentProfile.parse({
        ...(previous ?? { id: randomUUID(), archivedAt: null, createdAt: at }),
        ...AgentProfileFields.parse(fields),
        ...(groupId ? { groupId } : {}),
        updatedAt: at
      })
      if (previous) agents.splice(agents.indexOf(previous), 1, profile)
      else agents.push(profile)
      return profile
    }
  }
  const team = {
    list: () => squads,
    create: async (fields: SquadFields): Promise<Team> => {
      const at = now()
      const squad = Squad.parse({ ...SquadFields.parse(fields), id: randomUUID(), archivedAt: null, createdAt: at, updatedAt: at })
      squads.push(squad)
      return squad
    },
    update: async (id: string, fields: SquadFields): Promise<Team> => {
      const previous = squads.find((squad) => squad.id === id)
      if (!previous) throw new Error('squad not found')
      const squad = Squad.parse({ ...previous, ...SquadFields.parse(fields), updatedAt: now() })
      squads.splice(squads.indexOf(previous), 1, squad)
      return squad
    }
  }
  const presetService = {
    list: () => presets,
    save: (fields: DiscussionPresetFields, id?: string): DiscussionPreset => {
      const at = now()
      const previous = id ? presets.find((preset) => preset.id === id) : undefined
      const preset = DiscussionPreset.parse({ ...(previous ?? { id: randomUUID(), createdAt: at }), ...DiscussionPresetFields.parse(fields), updatedAt: at })
      if (previous) presets.splice(presets.indexOf(previous), 1, preset)
      else presets.push(preset)
      return preset
    }
  }
  const service = new ConfigTransferService({
    profiles, squads: team, presets: presetService, chatCommands: commandStore, providers, mcp, registry,
    version: 'test', platform: 'test', now, isDirectory: (candidate) => {
      checkedPaths.push(candidate)
      return existingPaths.has(candidate)
    }
  })
  const close = () => { commandStore.close(); tasks.close() }
  const harness = { dir, close, registryFile, registry, existingPaths, checkedPaths, agents, squads, presets, get commands() { return commandStore.list() }, credentials, providers, mcp, profiles, team, presetService, commandStore, service }
  harnesses.push(harness)
  return harness
}

async function seedSource(h: Harness): Promise<{ content: string; provider: ModelProvider; reviewerId: string }> {
  const provider = await h.providers.save({
    id: null, name: 'Gateway', preset: 'deepseek', apiKey: SOURCE_KEY, agents: ['claude'],
    anthropic: { baseUrl: 'http://127.0.0.1:4000', auth: 'auth_token', env: { API_TIMEOUT_MS: '30000', ENABLE_TOOL_SEARCH: 'Bearer abcdefghijklmnop' } }, openai: null,
    models, defaultModel: 'model-one', smallModel: 'model-one',
    headers: { 'X-Client': 'antumi', 'X-Trace': SOURCE_HEADER_SECRET }, smallJobs: 'off'
  })
  await h.mcp.save({
    name: 'github', previousName: null, enabled: true, agents: ['claude'],
    transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: '/source/mcp', env: [{ key: 'GITHUB_TOKEN', value: SOURCE_MCP_TOKEN }] }
  })
  await h.mcp.save({
    name: 'leaky', previousName: null, enabled: true, agents: ['claude'],
    transport: { type: 'stdio', command: 'server', args: ['--token=abcdef123456'], cwd: null, env: [] }
  })
  const reviewer = h.profiles.save({ name: 'Reviewer', agent: 'claude', capability: 'readOnly', modelProvider: provider.id, mcpServers: ['github'], projectPaths: ['/source/project'], skills: [{ repo: 'repo-one', skill: 'skill-one' }] })
  const dev = h.profiles.save({ name: 'Dev', agent: 'claude', capability: 'develop', callableProfiles: [reviewer.id] })
  const squad = await h.team.create({
    name: 'Team', description: '', instructions: '', leaderId: LEAD,
    members: [
      { id: LEAD, profileId: reviewer.id, name: 'Lead', agent: 'claude', capability: 'readOnly', role: '', modelProvider: provider.id },
      { id: DEV, profileId: dev.id, name: 'Developer', agent: 'claude', capability: 'develop', role: '' }
    ]
  })
  h.profiles.save({ name: 'Reviewer', agent: 'claude', capability: 'readOnly', modelProvider: provider.id, mcpServers: ['github'], projectPaths: ['/source/project'], skills: [{ repo: 'repo-one', skill: 'skill-one' }], callableProfiles: [dev.id], callableSquads: [squad.id] }, reviewer.id)
  h.presetService.save({
    name: 'Round', description: '', chair: 0,
    members: [
      { profileId: reviewer.id, agent: 'claude', name: 'Lead' },
      { profileId: dev.id, agent: 'claude', name: 'Developer' }
    ]
  })
  h.commandStore.save({ name: 'review', description: '', prompt: 'Review $ARGUMENTS', projectPath: '/source/project' })
  const bundle = h.service.export()
  return { content: JSON.stringify(bundle), provider, reviewerId: reviewer.id }
}

function targetPaths(h: Harness): void {
  h.existingPaths.add('/target/project')
  h.existingPaths.add('/target/mcp')
}

afterEach(() => {
  for (const h of harnesses) { h.close(); rmSync(h.dir, { recursive: true, force: true }) }
  harnesses = []
})

describe('config transfer', () => {
  it('warns about enabled agent permissions before creating or overwriting profiles', () => {
    const source = harness()
    const privileged = source.profiles.save({
      name: 'Privileged', agent: 'codex', capability: 'develop',
      permissions: { mode: 'bypass', unattendedDelegation: true, memory: 'direct' }
    })
    const legacy = source.profiles.save({ name: 'Legacy', agent: 'codex', delegationMode: 'bypass' })
    const restricted = source.profiles.save({
      name: 'Restricted', agent: 'codex', delegationMode: 'bypass',
      permissions: { mode: 'ask', unattendedDelegation: false, memory: 'confirm' }
    })
    const target = harness()
    target.profiles.save({ name: 'Privileged', agent: 'codex' })
    const preview = target.service.preview(JSON.stringify(source.service.export(['agents'])))
    const item = (id: string) => preview.items.find((entry) => entry.sourceId === id)
    const warnings = (id: string) => item(id)?.notes.filter((note) => note.code === 'permission-change').map((note) => note.message)
    expect(item(privileged.id)?.action).toBe('conflict')
    expect(warnings(privileged.id)).toEqual([
      expect.stringContaining('完全访问'),
      expect.stringContaining('无人值守委派'),
      expect.stringContaining('直接写入记忆')
    ])
    expect(item(legacy.id)?.action).toBe('create')
    expect(warnings(legacy.id)).toEqual([expect.stringContaining('完全访问')])
    expect(warnings(restricted.id)).toEqual([])
  })

  it('warns about full-access member settings in teams and group chat presets', async () => {
    const source = harness()
    await seedSource(source)
    const [team] = source.squads
    const [preset] = source.presets
    if (!team || !preset) throw new Error('missing test team or preset')
    await source.team.update(team.id, {
      ...team, members: team.members.map((member) => ({ ...member, permissionMode: member.id === DEV ? 'bypass' : 'ask' }))
    })
    source.presetService.save({
      ...preset, members: preset.members.map((member) => ({ ...member, permissionMode: member.name === 'Developer' ? 'bypass' : 'ask' }))
    }, preset.id)
    const target = harness()
    const preview = target.service.preview(JSON.stringify(source.service.export(['squads', 'discussionPresets'])))
    for (const id of [team.id, preset.id]) {
      const warnings = preview.items.find((item) => item.sourceId === id)?.notes.filter((note) => note.code === 'permission-change')
      expect(warnings).toEqual([{ code: 'permission-change', message: expect.stringMatching(/1 名成员.*完全访问/) }])
    }
  })

  it('matches a command against the chosen project, with its own local prompt and explicit overwrite', async () => {
    const source = harness()
    const command = source.commandStore.save({ name: 'review', description: '', prompt: 'Source prompt', projectPath: '/source' })
    const content = JSON.stringify(source.service.export(['chatCommands']))
    const target = harness()
    const other = target.commandStore.save({ ...command, id: undefined, projectPath: '/other', prompt: 'Other prompt' })
    const same = target.commandStore.save({ ...command, id: undefined, projectPath: '/chosen', prompt: 'Same project prompt' })
    target.existingPaths.add('/chosen')
    const unmapped = target.service.preview(content)
    expect(unmapped.items[0]).toMatchObject({ action: 'create', targetId: null, needsPrompt: false, skipReason: 'path-missing' })
    const pathMappings = [{ from: '/source', to: '/chosen' }]
    await expect(target.service.import({ token: unmapped.token, pathMappings })).rejects.toMatchObject({ reason: 'config-transfer-preview-stale' })
    const mapped = target.service.preview(content, { pathMappings })
    expect(mapped.items[0]).toMatchObject({ action: 'conflict', targetId: same.id, needsPrompt: false })
    const result = await target.service.import({ token: mapped.token, pathMappings, conflicts: [{ category: 'chatCommands', sourceId: command.id, choice: 'overwrite' }] })
    expect(result.imported).toEqual([{ category: 'chatCommands', sourceId: command.id, targetId: same.id, action: 'updated' }])
    expect(target.commands).toEqual([other, same])
    expect(target.service.preview(content).items[0]).toMatchObject({ action: 'update', targetId: same.id, needsPrompt: false })
  })

  it('refuses mappings that give two commands the same final scope or the same saved command', async () => {
    const source = harness()
    const first = source.commandStore.save({ name: 'review', description: '', prompt: 'Prompt A', projectPath: '/source/a' })
    const second = source.commandStore.save({ name: 'review', description: '', prompt: 'Prompt B', projectPath: '/source/b' })
    const content = JSON.stringify(source.service.export(['chatCommands']))
    const target = harness()
    target.existingPaths.add('/target')
    const pathMappings = [{ from: '/source/a', to: '/target' }, { from: '/source/b', to: '/target' }]
    const mapped = target.service.preview(content, { pathMappings })
    expect(mapped.items.map((item) => item.notes.some((note) => note.code === 'path-conflict'))).toEqual([true, true])
    await expect(target.service.import({ token: mapped.token, pathMappings })).rejects.toMatchObject({ reason: 'config-transfer-path-conflict' })
    expect(target.commands).toEqual([])

    const saved = target.commandStore.save({ name: 'review', description: '', prompt: 'Local prompt', projectPath: '/target' })
    target.registry.set('chatCommands', first.id, saved.id, saved.name)
    target.registry.set('chatCommands', second.id, saved.id, saved.name)
    const changed = [{ from: '/source/a', to: '/target' }, { from: '/source/b', to: '/elsewhere' }]
    target.existingPaths.add('/elsewhere')
    const duplicateTarget = target.service.preview(content, { pathMappings: changed })
    expect(duplicateTarget.items.map((item) => item.notes.some((note) => note.code === 'path-conflict'))).toEqual([true, true])
    await expect(target.service.import({ token: duplicateTarget.token, pathMappings: changed })).rejects.toMatchObject({ reason: 'config-transfer-path-conflict' })
    expect(target.commands).toEqual([saved])
  })

  it('keeps a local role with its confirmed profile when a different profile has the same member name', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    await target.service.import({ token: target.service.preview(content).token })
    const preset = target.presets[0]
    if (!preset) throw new Error('initial target preset missing')
    target.presetService.save({ ...preset, members: preset.members.map((member) => ({ ...member, role: `Role for ${member.name}` })) }, preset.id)
    const replacement = source.profiles.save({ name: 'Replacement', agent: 'claude' })
    const original = source.presets[0]
    const other = original?.members[1]
    if (!original || !other) throw new Error('source preset or unchanged member missing')
    source.presetService.save({ ...original, members: [{ profileId: replacement.id, agent: 'claude', name: 'Lead' }, other] }, original.id)

    const preview = target.service.preview(JSON.stringify(source.service.export()))
    await target.service.import({ token: preview.token })
    expect(target.presets[0]?.members.map(({ name, role }) => [name, role])).toEqual([['Lead', ''], ['Developer', 'Role for Developer']])
    expect(target.presets[0]?.members[0]?.profileId).toBe(target.agents.find((agent) => agent.name === 'Replacement')?.id)
  })

  it('omits opaque labels, header names and hosts from the actual export file and import reports', async () => {
    const source = harness()
    await source.providers.save({
      id: null, preset: 'custom', name: 'Gateway', apiKey: SOURCE_KEY, agents: ['claude'],
      anthropic: { baseUrl: `https://${INERT}.invalid/api`, auth: 'api_key', env: {} }, openai: null,
      models: [{ ...model, label: INERT }], defaultModel: 'model-one', smallModel: 'model-one',
      headers: { [INERT]: SOURCE_HEADER_SECRET }
    })
    await source.mcp.save({
      name: 'remote', previousName: null, enabled: false, agents: ['claude'],
      transport: { type: 'http', url: `https://${INERT}.invalid/mcp`, headers: [{ key: INERT, value: SOURCE_HEADER_SECRET }] }
    })
    const exported = path.join(source.dir, 'export.json')
    writeFileSync(exported, JSON.stringify(source.service.export(), null, 2))
    const content = readFileSync(exported, 'utf8')
    expect(content).not.toMatch(new RegExp(INERT, 'i'))
    const target = harness()
    const preview = target.service.preview(content)
    const result = await target.service.import({ token: preview.token })
    expect(JSON.stringify([preview, result])).not.toMatch(new RegExp(INERT, 'i'))
    expect(result.skipped).toHaveLength(2)
    expect(target.providers.list()).toEqual([])
    expect(target.mcp.list()).toEqual([])

    const modified = JSON.parse(content)
    modified.modelProviders[0].anthropic = { baseUrl: `https://${INERT}.invalid/api`, auth: 'api_key', env: {} }
    modified.modelProviders[0].models[0].label = INERT
    modified.modelProviders[0].headerKeys = [INERT]
    modified.mcpServers[0].transport = { type: 'http', url: `https://${INERT}.invalid/mcp`, headerKeys: [INERT] }
    modified.notes = [{ code: 'detail', message: INERT }]
    const sanitized = target.service.preview(JSON.stringify(modified))
    expect(JSON.stringify(sanitized)).not.toMatch(new RegExp(INERT, 'i'))
    expect(JSON.stringify(await target.service.import({ token: sanitized.token }))).not.toMatch(new RegExp(INERT, 'i'))
  })

  it('does not look up file paths during preview or confirm and only checks a chosen target', async () => {
    const source = harness()
    for (const [name, projectPath] of [['remote', '//unused.invalid/share'], ['device', '//?/C:/unused'], ['linked', '/inert/source/link']] as const) {
      source.commandStore.save({ name, description: '', projectPath, prompt: 'Inert source prompt' })
    }
    const content = JSON.stringify(source.service.export(['chatCommands']))
    const target = harness()
    const pathMappings = [{ from: '//unused.invalid/share', to: '/chosen' }]
    target.existingPaths.add('/chosen')
    const preview = target.service.preview(content, { pathMappings })
    expect(target.checkedPaths).toEqual([])
    const result = await target.service.import({
      token: preview.token, pathMappings, completions: preview.items.map((item) => ({ sourceId: item.sourceId, prompt: 'Inert local prompt' }))
    })
    expect(target.checkedPaths).toEqual(['/chosen'])
    expect(result.imported).toHaveLength(1)
    expect(result.skipped).toHaveLength(2)
    expect(target.commands.map((command) => command.projectPath)).toEqual(['/chosen'])
  })

  it('does not apply a second confirmation while the same local settings are being imported', async () => {
    const source = harness()
    await source.mcp.save({ name: 'tool', previousName: null, enabled: false, agents: ['claude'], transport: { type: 'stdio', command: 'inert', args: [], cwd: null, env: [] } })
    const content = JSON.stringify(source.service.export(['mcpServers']))
    const target = harness()
    const first = target.service.preview(content)
    const second = target.service.preview(content)
    const writing = target.service.import({ token: first.token })
    const concurrent = target.service.import({ token: second.token })
    const outcomes = await Promise.allSettled([writing, concurrent])
    expect(outcomes).toMatchObject([
      { status: 'fulfilled', value: { imported: [{ category: 'mcpServers', action: 'created' }] } },
      { status: 'rejected', reason: { reason: 'config-transfer-preview-stale' } }
    ])
    expect(target.mcp.list()).toHaveLength(1)
  })

  it.each(['new', 'changed'] as const)('keeps persisted credentials when a %s MCP settings write fails and allows a retry', async (kind) => {
    const source = harness()
    await source.mcp.save({ name: 'tool', previousName: null, enabled: true, agents: ['claude'], transport: { type: 'stdio', command: 'inert-new', args: [], cwd: null, env: [{ key: 'DEMO', value: 'Source value' }] } })
    const content = JSON.stringify(source.service.export(['mcpServers']))
    const target = harness()
    const settingsFile = path.join(target.dir, 'mcp-servers.json')
    const savedFile = path.join(target.dir, 'saved-mcp-servers.json')
    const credentialFile = path.join(target.dir, 'credentials.json')
    if (kind === 'changed') {
      await target.mcp.save({ name: 'tool', previousName: null, enabled: true, agents: ['claude'], transport: { type: 'stdio', command: 'inert-old', args: [], cwd: null, env: [{ key: 'DEMO', value: 'Local value' }] } })
      renameSync(settingsFile, savedFile)
    } else {
      await target.credentials.set('mcp', 'tool', { kind: 'mcp', payload: { 'env:DEMO': 'Old unbound value' }, account: null, updatedAt: 1 })
    }
    const before = target.mcp.list()
    mkdirSync(settingsFile)
    const importFrom = async () => {
      const preview = target.service.preview(content)
      return target.service.import({ token: preview.token, conflicts: [{ category: 'mcpServers', sourceId: 'tool', choice: 'overwrite' }] })
    }
    const failed = await importFrom()
    expect(failed.failed).toEqual([{ category: 'mcpServers', sourceId: 'tool', name: 'tool', error: 'unexpected' }])
    expect(target.mcp.list()).toEqual(before)
    expect(target.registry.get('mcpServers', 'tool')).toBeNull()
    const reloadedCredentials = new CredentialStore(credentialFile)
    await reloadedCredentials.load()
    expect(reloadedCredentials.get('mcp', 'tool')?.payload).toEqual({ 'env:DEMO': kind === 'changed' ? 'Local value' : 'Old unbound value' })
    rmdirSync(settingsFile)
    if (kind === 'changed') renameSync(savedFile, settingsFile)
    const retried = await importFrom()
    expect(retried.failed).toEqual([])
    expect(retried.imported[0]?.action).toBe(kind === 'changed' ? 'updated' : 'created')
    expect(JSON.parse(readFileSync(settingsFile, 'utf8')).servers[0]).toMatchObject({ name: 'tool', enabled: false, transport: { command: 'inert-new' } })
    expect(target.mcp.resolve('tool')?.transport).toMatchObject({ env: {} })
    await reloadedCredentials.load()
    expect(reloadedCredentials.get('mcp', 'tool')).toBeNull()
  })
  it('exports settings without credentials and never runs or keeps a server whose command carries one', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    expect(content).not.toContain(SOURCE_KEY)
    expect(content).not.toContain(SOURCE_MCP_TOKEN)
    expect(content).not.toContain(SOURCE_HEADER_SECRET)
    const exportedProvider = JSON.parse(content).modelProviders[0]
    expect(exportedProvider.anthropic.baseUrl).toBe('https://api.deepseek.com/anthropic')
    expect(exportedProvider.headerCount).toBe(2)
    const bundle = JSON.parse(content)
    expect(content).not.toContain('X-Trace')
    // Header names and values stay on the source computer.
    expect(content).not.toContain('"antumi"')
    expect(bundle.mcpServers.map((server: { name: string }) => server.name)).toEqual(['github'])
    // Positional arguments are opaque and never travel; the server asks to be completed instead.
    expect(bundle.mcpServers[0].transport).toMatchObject({ command: 'npx', args: [], envKeys: ['GITHUB_TOKEN'] })
    expect(bundle.mcpServers[0].needsCompletion).toBe(true)
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'secret-excluded' })]))
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion' })]))
    expect(content).not.toContain('server-github')
    const exportedReviewer = bundle.agents.find((agent: { fields: { name: string } }) => agent.fields.name === 'Reviewer')
    expect(exportedReviewer.fields.skills).toBeUndefined()
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unsupported', message: expect.stringContaining('技能引用') })]))
  })

  it('previews, remaps ids and paths, keeps the target credentials out, and updates on a second import', async () => {
    const source = harness()
    const target = harness()
    targetPaths(target)
    const { content } = await seedSource(source)
    // A prompt never travels; a command new to this home cannot be created from the file, so seed
    // the same name here and check the update keeps this home's prompt.
    target.commandStore.save({ name: 'review', description: 'Local description', prompt: 'Local prompt stays', projectPath: '/target/project' })

    const preview = target.service.preview(content, { pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }] })
    expect(preview.items).toHaveLength(7)
    const commandSource = preview.items.find((item) => item.category === 'chatCommands')
    expect(commandSource?.action).toBe('conflict')
    expect(preview.items.filter((item) => item.action === 'create')).toHaveLength(6)
    expect(new Set(preview.paths.map((entry) => entry.path))).toEqual(new Set(['/source/mcp', '/source/project']))
    const shownServer = preview.items.find((item) => item.category === 'mcpServers' && item.name === 'github')
    expect(shownServer?.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion' })]))

    const result = await target.service.import({
      token: preview.token,
      conflicts: commandSource ? [{ category: 'chatCommands' as const, sourceId: commandSource.sourceId, choice: 'overwrite' as const }] : [],
      pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    })
    expect(result.failed).toEqual([])
    expect(result.imported).toHaveLength(7)

    const reviewer = target.profiles.list().find((profile) => profile.name === 'Reviewer')
    const dev = target.profiles.list().find((profile) => profile.name === 'Dev')
    const provider = target.providers.list()[0]
    const squad = target.squads[0]
    const preset = target.presets[0]
    const command = target.commands[0]
    expect(reviewer).toBeDefined()
    expect(dev).toBeDefined()
    expect(provider).toBeDefined()
    expect(squad).toBeDefined()
    expect(preset).toBeDefined()
    expect(command).toBeDefined()
    if (!provider || !squad || !preset || !command) throw new Error('import did not create every setting')

    expect(reviewer?.projectPaths).toEqual(['/target/project'])
    expect(reviewer?.skills).toBeNull()
    expect(reviewer?.mcpServers).toEqual(['github'])
    expect(reviewer?.modelProvider).toBe(provider.id)
    expect(reviewer?.callableProfiles).toEqual([dev?.id])
    expect(reviewer?.callableSquads).toEqual([squad.id])
    expect(dev?.callableProfiles).toEqual([reviewer?.id])

    const lead = squad.members.find((member) => member.profileId === reviewer?.id)
    expect(lead).toBeDefined()
    expect(squad.leaderId).toBe(lead?.id)
    expect(squad.members.map((member) => member.id)).not.toEqual(expect.arrayContaining([LEAD, DEV]))
    expect(preset.members.map((member) => member.profileId)).toEqual([reviewer?.id, dev?.id])
    // The command's prompt stayed here; only its structured fields came over.
    expect(command.projectPath).toBe('/target/project')
    expect(command.prompt).toBe('Local prompt stays')
    expect(command.description).toBe('Local description')
    expect(provider.hasKey).toBe(false)
    expect(target.mcp.list()[0]).toMatchObject({ name: 'github', enabled: false, transport: { type: 'stdio', args: [], envKeys: ['GITHUB_TOKEN'], cwd: '/target/mcp' } })
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ type: 'stdio', env: {} })
    expect(result.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'transport-disabled' })]))
    expect(existsSync(target.registryFile)).toBe(true)
    const memberIds = squad.members.map((member) => member.id).sort()

    // The user fills the provider key and the MCP token in here; a second import updates the
    // structured entries and adds no duplicates.
    await target.providers.save({
      id: provider.id, name: provider.name, preset: provider.preset, anthropic: provider.anthropic, openai: provider.openai,
      gemini: provider.gemini, models: provider.models, defaultModel: provider.defaultModel, smallModel: provider.smallModel,
      agents: provider.agents, apiKey: 'sk-target-secret-key-9999', headers: provider.headers, smallJobs: provider.smallJobs
    })
    await target.credentials.set('mcp', 'github', { kind: 'mcp', payload: { 'env:GITHUB_TOKEN': 'target-mcp-token-value' }, account: null, updatedAt: 1 })
    // The user checks it in the MCP settings and turns it on.
    await target.mcp.setEnabled('github', true)

    const again = target.service.preview(content, { pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }] })
    expect(again.items).toHaveLength(7)
    expect(again.items.every((item) => item.action === 'update')).toBe(true)
    const second = await target.service.import({
      token: again.token,
      pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    })
    expect(second.failed).toEqual([])
    expect(target.profiles.list()).toHaveLength(2)
    expect(target.squads).toHaveLength(1)
    expect(target.presets).toHaveLength(1)
    expect(target.commands).toHaveLength(1)
    expect(target.providers.list()).toHaveLength(1)
    expect(target.mcp.list()).toHaveLength(1)
    const updatedSquad = target.squads[0]
    if (!updatedSquad) throw new Error('squad missing after re-import')
    expect(updatedSquad.members.map((member) => member.id).sort()).toEqual(memberIds)
    expect(target.providers.resolve(provider.id)?.apiKey).toBe('sk-target-secret-key-9999')
    expect(target.commands[0]?.prompt).toBe('Local prompt stays')
    // The file's transport is incomplete, so the local MCP and its token stand as they are.
    expect(second.skipped).toContainEqual(expect.objectContaining({ category: 'mcpServers', sourceId: 'github', reason: 'needs-completion' }))
    expect(target.mcp.list()[0]?.enabled).toBe(true)
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ type: 'stdio', env: { GITHUB_TOKEN: 'target-mcp-token-value' } })
    expect(second.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion' })]))
  })

  it('keeps the local MCP and its secret when an overwrite would omit the file\'s arguments', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    targetPaths(target)
    const localToken = 'target-http-token-value'
    await target.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'http', url: 'https://local.example', headers: [{ key: 'X-Api-Key', value: localToken }] }
    })
    const preview = target.service.preview(content, { pathMappings: [{ from: '/source/mcp', to: '/target/mcp' }] })
    expect(preview.items.find((item) => item.category === 'mcpServers' && item.sourceId === 'github')?.action).toBe('conflict')
    const result = await target.service.import({
      token: preview.token,
      conflicts: [{ category: 'mcpServers', sourceId: 'github', choice: 'overwrite' }],
      pathMappings: [{ from: '/source/mcp', to: '/target/mcp' }]
    })
    expect(result.failed).toEqual([])
    // The file omitted the command's arguments, so overwriting would wipe this home's transport and
    // the header saved for it. The local entry and its secret stand; the file only points at it.
    expect(result.skipped).toContainEqual(expect.objectContaining({ category: 'mcpServers', sourceId: 'github', reason: 'needs-completion' }))
    expect(target.mcp.list()).toHaveLength(1)
    expect(target.mcp.list()[0]).toMatchObject({ name: 'github', enabled: true, transport: { type: 'http', url: 'https://local.example/', headerKeys: ['X-Api-Key'] } })
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ type: 'http', headers: { 'X-Api-Key': localToken } })
    expect(result.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion' })]))
  })

  it('does not hand a stored MCP secret to a changed transport under the same name', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    targetPaths(target)
    const localToken = 'target-args-token-value'
    await target.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'another-server'], cwd: '/target/mcp', env: [{ key: 'GITHUB_TOKEN', value: localToken }] }
    })
    // A complete file transport (no omitted arguments) that differs from this home's.
    const raw = JSON.parse(content)
    raw.mcpServers = [{ sourceId: 'github', name: 'github', enabled: true, agents: ['claude'], transport: { type: 'stdio', command: 'npx', args: [], cwd: null, envKeys: ['GITHUB_TOKEN'] }, needsCompletion: false }]
    const preview = target.service.preview(JSON.stringify(raw))
    await target.service.import({
      token: preview.token,
      conflicts: [{ category: 'mcpServers', sourceId: 'github', choice: 'overwrite' }]
    })
    const saved = target.mcp.resolve('github')
    expect(saved?.transport).toMatchObject({ type: 'stdio', args: [], env: {} })
    expect(JSON.stringify(saved)).not.toContain(localToken)
    expect(target.mcp.list()[0]?.enabled).toBe(false)
  })

  it('keeps or overwrites a same-named entry as the user chooses', async () => {
    const source = harness()
    const { content, reviewerId } = await seedSource(source)

    const keeping = harness()
    const local = keeping.profiles.save({ name: 'Reviewer', agent: 'codex', capability: 'readOnly' })
    const preview = keeping.service.preview(content)
    const conflicting = preview.items.find((item) => item.category === 'agents' && item.sourceId === reviewerId)
    expect(conflicting?.action).toBe('conflict')
    const kept = await keeping.service.import({ token: preview.token, conflicts: [{ category: 'agents', sourceId: reviewerId, choice: 'keep' }] })
    expect(kept.skipped).toContainEqual(expect.objectContaining({ category: 'agents', sourceId: reviewerId, reason: 'conflict-kept' }))
    expect(keeping.profiles.saved(local.id)?.agent).toBe('codex')
    // Keeping today's entry is a choice for this import, not a binding of the file's agent.
    const afterKeep = keeping.service.preview(content)
    expect(afterKeep.items.find((item) => item.category === 'agents' && item.sourceId === reviewerId)?.action).toBe('conflict')

    const overwriting = harness()
    const replaced = overwriting.profiles.save({ name: 'Reviewer', agent: 'codex', capability: 'readOnly' })
    const next = overwriting.service.preview(content)
    await overwriting.service.import({ token: next.token, conflicts: [{ category: 'agents', sourceId: reviewerId, choice: 'overwrite' }] })
    expect(overwriting.profiles.saved(replaced.id)?.agent).toBe('claude')
    expect(overwriting.profiles.list().filter((profile) => profile.name === 'Reviewer')).toHaveLength(1)
    const afterOverwrite = overwriting.service.preview(content)
    expect(afterOverwrite.items.find((item) => item.category === 'agents' && item.sourceId === reviewerId)?.action).toBe('update')
  })

  it('keeps every free-text field out of the file, and an update keeps the local text', async () => {
    const source = harness()
    await seedSource(source)
    const secret = 'sk-abcdefghijklmnop1234'
    const secretive = source.profiles.save({ name: 'Secretive', agent: 'codex', description: 'Safe description', instructions: `Use ${secret} for the proxy` })
    const content = JSON.stringify(source.service.export())
    expect(content).not.toContain(secret)
    expect(content).not.toContain('Safe description')
    const bundle = JSON.parse(content)
    const exported = bundle.agents.find((agent: { sourceId: string }) => agent.sourceId === secretive.id)
    expect(exported.fields.instructions).toBeUndefined()
    expect(exported.fields.description).toBeUndefined()
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('说明和指令') })]))
    expect(JSON.stringify(bundle.notes)).not.toContain('Secretive')

    const target = harness()
    const local = target.profiles.save({ name: 'Secretive', agent: 'claude', description: 'Local description', instructions: 'Local instructions stay' })
    const preview = target.service.preview(content)
    expect(preview.items.find((item) => item.category === 'agents' && item.sourceId === secretive.id)?.action).toBe('conflict')
    await target.service.import({ token: preview.token, conflicts: [{ category: 'agents', sourceId: secretive.id, choice: 'overwrite' }] })
    const saved = target.profiles.saved(local.id)
    expect(saved?.instructions).toBe('Local instructions stay')
    expect(saved?.description).toBe('Local description')
  })

  it('carries no opaque header or environment value, and never carries a command prompt', async () => {
    const source = harness()
    await seedSource(source)
    const provider = source.providers.list()[0]
    if (!provider) throw new Error('seed provider missing')
    await source.providers.save({
      id: provider.id, name: provider.name, preset: provider.preset, anthropic: provider.anthropic, openai: provider.openai,
      gemini: provider.gemini, models: provider.models, defaultModel: provider.defaultModel, smallModel: provider.smallModel,
      agents: provider.agents, apiKey: null, headers: { 'X-Client': 'token-value-in-a-header' }, smallJobs: provider.smallJobs
    })
    const prompt = 'Authorization: Bearer abcdefghijklmnop'
    source.commandStore.save({ name: 'leak', description: '', prompt, projectPath: null })
    const content = JSON.stringify(source.service.export())
    const bundle = JSON.parse(content)
    expect(bundle.modelProviders[0].headerCount).toBe(1)
    expect(content).not.toContain('X-Client')
    expect(content).not.toContain('token-value-in-a-header')
    expect(content).not.toContain(prompt)
    expect(content).not.toContain('Authorization')
    expect(bundle.chatCommands.map((command: { fields: { name: string } }) => command.fields.name)).toContain('leak')
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'secret-excluded' })]))
  })

  it('drops an MCP address that is not a plain http(s) URL, reaching nothing', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    const raw = JSON.parse(content)
    raw.mcpServers.push({ sourceId: 'query', name: 'query', enabled: true, agents: ['claude'], transport: { type: 'http', url: 'https://example.com/mcp?mode=1', headerKeys: [] } })
    raw.mcpServers.push({ sourceId: 'local-file', name: 'local-file', enabled: true, agents: ['claude'], transport: { type: 'http', url: 'file:///etc/passwd', headerKeys: [] } })
    raw.mcpServers.push({ sourceId: 'userinfo', name: 'userinfo', enabled: true, agents: ['claude'], transport: { type: 'http', url: 'https://user:pass@example.com/mcp', headerKeys: [] } })
    const preview = target.service.preview(JSON.stringify(raw))
    expect(preview.items.some((item) => ['query', 'local-file', 'userinfo'].includes(item.name))).toBe(false)
    expect(preview.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unsupported' }), expect.objectContaining({ code: 'secret-excluded' })]))
    expect(target.mcp.list()).toEqual([])
  })

  it('checks a chosen folder again when importing, and keeps the preview for another try', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    const pathMappings = [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    targetPaths(target)
    const preview = target.service.preview(content, { pathMappings })
    target.existingPaths.delete('/target/project')
    await expect(target.service.import({ token: preview.token, pathMappings })).rejects.toMatchObject({ reason: 'config-transfer-path-invalid' })
    expect(target.profiles.list()).toEqual([])
    expect(target.providers.list()).toEqual([])
    targetPaths(target)
    const result = await target.service.import({
      token: preview.token,
      pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    })
    expect(result.failed).toEqual([])
    // The chat command has no prompt to carry; a command new to this home is skipped, not faked.
    expect(result.imported).toHaveLength(6)
    expect(result.skipped).toContainEqual(expect.objectContaining({ category: 'chatCommands', reason: 'needs-completion' }))
  })

  it('does not take a same-named MCP this home has for one the file did not bring in', async () => {
    const source = harness()
    await seedSource(source)
    source.profiles.save({ name: 'LeakyFan', agent: 'claude', mcpServers: ['github', 'leaky'] })
    const content = JSON.stringify(source.service.export())
    const target = harness()
    await target.mcp.save({
      name: 'leaky', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'local-leaky'], cwd: null, env: [] }
    })
    // Only agents travel: neither github nor leaky has a source binding here.
    const agentsOnly = JSON.stringify({ ...JSON.parse(content), mcpServers: [] })
    const preview = target.service.preview(agentsOnly)
    const result = await target.service.import({ token: preview.token })
    const imported = target.profiles.list().find((profile) => profile.name === 'LeakyFan')
    expect(imported).toBeDefined()
    expect(imported?.mcpServers).toEqual([])
    expect(result.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'dependency-missing' })]))

    // The file did bring github but filtered leaky as unsafe; the local leaky is still not taken.
    const filtered = harness()
    targetPaths(filtered)
    await filtered.mcp.save({
      name: 'leaky', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'local-leaky'], cwd: null, env: [] }
    })
    const withServers = filtered.service.preview(content, { pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }] })
    const second = await filtered.service.import({
      token: withServers.token,
      pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    })
    const fan = filtered.profiles.list().find((profile) => profile.name === 'LeakyFan')
    expect(fan?.mcpServers).toEqual(['github'])
    expect(fan?.mcpServers).not.toContain('leaky')
    expect(second.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'dependency-missing' })]))
  })

  it('keeps a dependency out of an entry that failed, and takes it in on a retry', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    targetPaths(target)
    const original = target.mcp.importServer.bind(target.mcp)
    target.mcp.importServer = async () => { throw new Error('disk full') }
    const preview = target.service.preview(content, { pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }] })
    const first = await target.service.import({
      token: preview.token,
      pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    })
    expect(first.failed).toContainEqual(expect.objectContaining({ category: 'mcpServers', sourceId: 'github' }))
    const reviewer = target.profiles.list().find((profile) => profile.name === 'Reviewer')
    expect(reviewer).toBeDefined()
    expect(reviewer?.mcpServers).toEqual([])
    expect(first.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'dependency-missing' })]))

    target.mcp.importServer = original
    const retry = target.service.preview(content, { pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }] })
    const second = await target.service.import({
      token: retry.token,
      pathMappings: [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    })
    expect(second.failed).toEqual([])
    expect(target.profiles.saved(reviewer?.id ?? '')?.mcpServers).toEqual(['github'])
  })

  it('keeps each team member\'s local id as the file\'s members move, appear or go', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    const first = target.service.preview(content)
    await target.service.import({ token: first.token })
    const firstSquad = target.squads[0]
    if (!firstSquad) throw new Error('squad missing')
    const ids = new Map(firstSquad.members.map((member) => [member.name, member.id]))
    expect(ids.size).toBe(2)

    // Reversed: the same two members, in another order.
    let squad = source.squads[0]
    if (!squad) throw new Error('source squad missing')
    await source.team.update(squad.id, { ...squad, members: [...squad.members].reverse() })
    const reordered = target.service.preview(JSON.stringify(source.service.export()))
    await target.service.import({ token: reordered.token })
    const afterReorder = target.squads[0]
    if (!afterReorder) throw new Error('squad missing after reorder')
    expect(new Map(afterReorder.members.map((member) => [member.name, member.id]))).toEqual(ids)

    // A new member joins; the two already here keep their ids, and the leader names the same one.
    const writer = source.profiles.save({ name: 'Writer', agent: 'claude', capability: 'develop' })
    squad = source.squads[0]
    if (!squad) throw new Error('source squad missing')
    await source.team.update(squad.id, {
      name: squad.name, description: squad.description, instructions: squad.instructions, leaderId: squad.leaderId,
      members: [...squad.members, { id: randomUUID(), profileId: writer.id, name: 'Writer', agent: 'claude', capability: 'develop', role: '' }]
    })
    const added = target.service.preview(JSON.stringify(source.service.export()))
    await target.service.import({ token: added.token })
    const afterAdd = target.squads[0]
    if (!afterAdd) throw new Error('squad missing after add')
    for (const [name, id] of ids) expect(afterAdd.members.find((member) => member.name === name)?.id).toBe(id)
    const lead = afterAdd.members.find((member) => member.name === 'Lead')
    expect(lead).toBeDefined()
    expect(afterAdd.leaderId).toBe(lead?.id)

    // One leaves; those left keep their ids and the leader is still the same member.
    squad = source.squads[0]
    if (!squad) throw new Error('source squad missing')
    await source.team.update(squad.id, { ...squad, members: squad.members.filter((member) => member.name !== 'Developer') })
    const removed = target.service.preview(JSON.stringify(source.service.export()))
    await target.service.import({ token: removed.token })
    const afterRemove = target.squads[0]
    if (!afterRemove) throw new Error('squad missing after remove')
    expect(afterRemove.members.some((member) => member.name === 'Developer')).toBe(false)
    expect(afterRemove.members.find((member) => member.name === 'Lead')?.id).toBe(ids.get('Lead'))
    expect(afterRemove.members.find((member) => member.name === 'Writer')?.id).toBe(afterAdd.members.find((member) => member.name === 'Writer')?.id)
    expect(afterRemove.leaderId).toBe(afterRemove.members.find((member) => member.name === 'Lead')?.id)
  })

  it('refuses an invalid file, another schema version, and a preview whose target changed', async () => {
    const source = harness()
    const content = (await seedSource(source)).content
    const target = harness()

    const reason = (run: () => unknown): unknown => {
      try { run() } catch (error) { return (error as { reason?: unknown }).reason }
      return undefined
    }
    expect(reason(() => target.service.preview('{'))).toBe('config-transfer-invalid')
    const wrong = JSON.parse(content)
    wrong.schemaVersion = 2
    expect(reason(() => target.service.preview(JSON.stringify(wrong)))).toBe('config-transfer-version')

    const preview = target.service.preview(content)
    target.commandStore.save({ name: 'other', description: '', prompt: 'Other', projectPath: null })
    await expect(target.service.import({ token: preview.token })).rejects.toMatchObject({ reason: 'config-transfer-preview-stale' })
  })

  it('writes nothing before the user confirms, so cancelling a preview leaves the home as it was', async () => {
    const source = harness()
    const content = (await seedSource(source)).content
    const target = harness()
    target.service.preview(content)
    expect(target.profiles.list()).toEqual([])
    expect(target.providers.list()).toEqual([])
    expect(target.mcp.list()).toEqual([])
    expect(existsSync(target.registryFile)).toBe(false)
  })

  it('keeps a keyword-less inert value out of the export, diagnostics and imported state', async () => {
    const source = harness()
    const provider = await source.providers.save({
      id: null, name: 'Proxy', preset: 'custom', apiKey: 'sk-provider-key-12345678', agents: ['claude'],
      anthropic: { baseUrl: `https://proxy.example.com/${INERT}/v1`, auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    await source.mcp.save({
      name: 'stdio', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', `package-${INERT}`], cwd: null, env: [{ key: 'TOKEN', value: 'value' }] }
    })
    await source.mcp.save({
      name: 'web', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'http', url: `https://mcp.example.com/${INERT}/sse`, headers: [] }
    })
    const lead = source.profiles.save({ name: 'Lead', agent: 'claude', capability: 'readOnly', description: INERT, instructions: INERT })
    const dev = source.profiles.save({ name: 'Dev', agent: 'claude', capability: 'develop', description: INERT, instructions: INERT })
    await source.team.create({
      name: 'Team', description: INERT, instructions: INERT, leaderId: LEAD,
      members: [
        { id: LEAD, profileId: lead.id, name: 'Lead', agent: 'claude', capability: 'readOnly', role: INERT },
        { id: DEV, profileId: dev.id, name: 'Developer', agent: 'claude', capability: 'develop', role: INERT }
      ]
    })
    source.presetService.save({
      name: 'Preset', description: INERT, requirements: INERT, chair: 0,
      members: [
        { profileId: lead.id, agent: 'claude', name: 'Lead', role: INERT },
        { profileId: dev.id, agent: 'claude', name: 'Developer', role: INERT }
      ]
    })
    source.commandStore.save({ name: 'command', description: INERT, prompt: INERT, projectPath: null })

    const bundle = source.service.export()
    const content = JSON.stringify(bundle)
    expect(content).not.toContain(INERT)
    expect(JSON.stringify(bundle.notes)).not.toContain(INERT)
    expect(provider.hasKey).toBe(true)
    const exportedProvider = bundle.modelProviders.find((entry) => entry.name === 'Proxy')
    expect(exportedProvider?.anthropic).toBeNull()
    expect(exportedProvider?.needsCompletion).toBe(true)
    const exportedStdio = bundle.mcpServers.find((entry) => entry.name === 'stdio')
    expect(exportedStdio?.transport).toMatchObject({ type: 'stdio', args: [] })
    expect(exportedStdio?.needsCompletion).toBe(true)
    expect(bundle.mcpServers.find((entry) => entry.name === 'web')?.transport).toMatchObject({ type: 'http', url: null })

    const target = harness()
    const preview = target.service.preview(content)
    expect(JSON.stringify(preview)).not.toContain(INERT)
    expect(preview.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion' })]))
    const result = await target.service.import({ token: preview.token })
    expect(JSON.stringify(result.notes)).not.toContain(INERT)
    expect(JSON.stringify({
      profiles: target.profiles.list(), squads: target.squads, presets: target.presets,
      commands: target.commands, providers: target.providers.list(), mcp: target.mcp.list()
    })).not.toContain(INERT)
    expect(target.commands).toHaveLength(0)
    expect(result.skipped).toContainEqual(expect.objectContaining({ category: 'chatCommands', reason: 'needs-completion' }))
    expect(target.providers.list()).toEqual([])
    expect(target.mcp.list().find((entry) => entry.name === 'web')).toBeUndefined()
    // A new entry is created for the user to fill in, not with the omitted text left blank silently.
    expect(target.profiles.list()).toHaveLength(2)
    expect(target.profiles.list().every((profile) => profile.description === '' && profile.instructions === '')).toBe(true)
    expect(target.squads).toHaveLength(1)
    expect(target.squads[0]?.description).toBe('')
    expect(target.squads[0]?.instructions).toBe('')
    expect(target.squads[0]?.members.every((member) => member.role === '')).toBe(true)
    expect(target.presets).toHaveLength(1)
    expect(target.presets[0]?.description).toBe('')
    expect(target.presets[0]?.requirements).not.toBe(INERT)
    expect(result.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion' })]))
  })

  it('keeps an existing provider and its key when the file omits the address path', async () => {
    const source = harness()
    await source.providers.save({
      id: null, name: 'Proxy', preset: 'custom', apiKey: 'sk-source-key-12345678', agents: ['claude'],
      anthropic: { baseUrl: `https://proxy.example.com/${INERT}/v1`, auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    const content = JSON.stringify(source.service.export())
    const sourceId = JSON.parse(content).modelProviders[0].sourceId

    const target = harness()
    const local = await target.providers.save({
      id: null, name: 'Proxy', preset: 'custom', apiKey: 'sk-target-key-99999999', agents: ['claude'],
      anthropic: { baseUrl: 'https://proxy.example.com/kept/v1', auth: 'api_key', env: { API_TIMEOUT_MS: '40000' } }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    const preview = target.service.preview(content)
    const result = await target.service.import({
      token: preview.token,
      conflicts: [{ category: 'modelProviders', sourceId, choice: 'overwrite' }]
    })
    expect(result.skipped).toContainEqual(expect.objectContaining({ category: 'modelProviders', reason: 'needs-completion' }))
    expect(target.providers.list()).toHaveLength(1)
    expect(target.providers.list()[0]?.anthropic?.baseUrl).toBe('https://proxy.example.com/kept/v1')
    expect(target.providers.resolve(local.id)?.apiKey).toBe('sk-target-key-99999999')
    expect(JSON.stringify(result.notes)).not.toContain(INERT)
  })

  it('takes a preset provider\'s address from the app, and repeats only a source it knows', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const raw = JSON.parse(content)
    // A hand-edited file can claim a preset and put an opaque path in the address it names: the
    // preset table decides the address instead, and the tampered text is never shown or saved.
    raw.modelProviders[0].preset = 'deepseek'
    raw.modelProviders[0].anthropic = { baseUrl: `https://preset.example.com/${INERT}/v1`, auth: 'api_key', env: {} }
    raw.modelProviders[0].openai = null
    raw.modelProviders[0].gemini = null
    raw.source = { appVersion: INERT, platform: INERT }
    const target = harness()
    const preview = target.service.preview(JSON.stringify(raw))
    expect(JSON.stringify(preview)).not.toContain(INERT)
    const result = await target.service.import({ token: preview.token })
    expect(JSON.stringify(result)).not.toContain(INERT)
    expect(target.providers.list()[0]?.anthropic?.baseUrl).toBe('https://api.deepseek.com/anthropic')
  })

  it('asks for a new chat command’s prompt here, skips it blank, and keeps the typed one on a later import', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    targetPaths(target)
    const pathMappings = [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    const preview = target.service.preview(content, { pathMappings })
    const item = preview.items.find((each) => each.category === 'chatCommands')
    if (!item) throw new Error('command missing from the preview')
    expect(item).toMatchObject({ action: 'create', needsPrompt: true })
    // The source prompt never travels, and neither does a prompt typed after the preview.
    expect(JSON.stringify(preview)).not.toContain('Review $ARGUMENTS')
    const blank = await target.service.import({
      token: preview.token,
      pathMappings,
      // A completion naming another source cannot attach here; a blank one is no prompt at all.
      completions: [{ sourceId: randomUUID(), prompt: 'Elsewhere' }, { sourceId: item.sourceId, prompt: '   ' }]
    })
    expect(blank.skipped).toContainEqual(expect.objectContaining({ category: 'chatCommands', sourceId: item.sourceId, reason: 'needs-completion' }))
    expect(target.commands).toHaveLength(0)

    const typed = 'Review the working tree on this computer'
    const filledPreview = target.service.preview(content, { pathMappings })
    const filled = await target.service.import({
      token: filledPreview.token,
      pathMappings,
      completions: [{ sourceId: item.sourceId, prompt: typed }]
    })
    expect(filled.failed).toEqual([])
    expect(target.commands).toHaveLength(1)
    expect(target.commands[0]).toMatchObject({ name: 'review', prompt: typed, projectPath: '/target/project' })

    // The same file again finds this command here and updates it; the typed prompt stands.
    const again = target.service.preview(content, { pathMappings })
    expect(again.items.find((each) => each.category === 'chatCommands')).toMatchObject({ action: 'update', needsPrompt: false })
    const second = await target.service.import({
      token: again.token,
      pathMappings,
      completions: [{ sourceId: item.sourceId, prompt: 'Something else entirely' }]
    })
    expect(second.imported).toContainEqual(expect.objectContaining({ category: 'chatCommands', action: 'updated' }))
    expect(target.commands).toHaveLength(1)
    expect(target.commands[0]?.prompt).toBe(typed)
  })

  it('refuses repeated entries without writing anything or echoing a value from the file', async () => {
    const source = harness()
    await seedSource(source)
    const provider = (name: string, key: string) => source.providers.save({
      id: null, name, preset: 'custom', apiKey: key, agents: ['claude'],
      anthropic: { baseUrl: 'https://same.example', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    // Two local providers of one name are allowed; a file can hold only one, so the export keeps
    // the first and says how many it left behind.
    await provider('Same', 'sk-first-key-12345678')
    await provider('same', 'sk-second-key-12345678')
    // A command's project is part of its identity: the same name in two projects both travel.
    source.commandStore.save({ name: 'twin', description: '', prompt: 'One', projectPath: '/one' })
    source.commandStore.save({ name: 'twin', description: '', prompt: 'Two', projectPath: '/two' })
    const bundle = source.service.export()
    expect(bundle.modelProviders.filter((entry) => entry.name.toLowerCase() === 'same')).toHaveLength(1)
    expect(bundle.chatCommands.filter((entry) => entry.fields.name === 'twin')).toHaveLength(2)
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unsupported', message: expect.stringContaining('同名') })]))
    const content = JSON.stringify(bundle)
    // Its own export always comes back in, or a home would write a file it cannot preview.
    expect(ConfigTransferBundle.safeParse(JSON.parse(content)).success).toBe(true)

    const target = harness()
    const rejection = (text: string): Error => {
      try { target.service.preview(text) } catch (error) { return error as Error }
      throw new Error('the file was accepted')
    }
    const repeated = JSON.parse(content)
    repeated.chatCommands = [repeated.chatCommands[0], { ...repeated.chatCommands[0] }]
    expect(rejection(JSON.stringify(repeated))).toMatchObject({ reason: 'config-transfer-duplicate' })

    const secretId = 'sk-live-abcdefghijklmnop1234'
    const repeatedSecret = JSON.parse(content)
    repeatedSecret.agents = [
      { sourceId: randomUUID(), fields: { ...repeatedSecret.agents[0].fields, name: secretId } },
      { sourceId: randomUUID(), fields: { ...repeatedSecret.agents[0].fields, name: secretId } }
    ]
    const nameError = rejection(JSON.stringify(repeatedSecret))
    expect(nameError).toMatchObject({ reason: 'config-transfer-duplicate' })
    expect(JSON.stringify({ message: nameError.message, reason: (nameError as { reason?: string }).reason })).not.toContain(secretId)

    // A schema failure is reported by category only, never by the value that failed it.
    const broken = JSON.parse(content)
    broken.agents[0].sourceId = secretId
    const schemaError = rejection(JSON.stringify(broken))
    expect(schemaError).toMatchObject({ reason: 'config-transfer-invalid' })
    expect(JSON.stringify({ message: schemaError.message, reason: (schemaError as { reason?: string }).reason })).not.toContain(secretId)

    // Nothing was written while every one of these files was refused.
    expect(target.profiles.list()).toEqual([])
    expect(target.squads).toEqual([])
    expect(target.presets).toEqual([])
    expect(target.commands).toEqual([])
    expect(target.providers.list()).toEqual([])
    expect(target.mcp.list()).toEqual([])
  })

  it('keeps each group-chat member’s role with its identity as members move, join or leave', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    const first = target.service.preview(content)
    await target.service.import({ token: first.token })
    const initial = target.presets[0]
    if (!initial) throw new Error('preset missing after the first import')
    const presetId = initial.id
    const rolesOf = () => Object.fromEntries((target.presets.find((preset) => preset.id === presetId)?.members ?? []).map((member) => [member.name, member.role]))
    const namesOf = () => target.presets.find((preset) => preset.id === presetId)?.members.map((member) => member.name)
    const saveRoles = (roles: Record<string, string>) => {
      const current = target.presets.find((preset) => preset.id === presetId)
      if (!current) throw new Error('preset missing')
      target.presetService.save({
        ...current, description: 'Local text', requirements: 'Local requirements',
        members: current.members.map((member) => ({ ...member, role: roles[member.name] ?? '' }))
      }, presetId)
    }
    const importSource = async () => {
      const preview = target.service.preview(JSON.stringify(source.service.export()))
      return target.service.import({ token: preview.token })
    }
    saveRoles({ Lead: 'Lead role', Developer: 'Dev role' })

    // Reordered: roles follow the members, not their places.
    let preset = source.presets[0]
    if (!preset) throw new Error('source preset missing')
    source.presetService.save({ ...preset, members: [...preset.members].reverse() }, preset.id)
    await importSource()
    expect(namesOf()).toEqual(['Developer', 'Lead'])
    expect(rolesOf()).toEqual({ Lead: 'Lead role', Developer: 'Dev role' })

    // A member joins with no role here; the others keep theirs.
    const writer = source.profiles.save({ name: 'Writer', agent: 'claude', capability: 'develop' })
    preset = source.presets[0]
    if (!preset) throw new Error('source preset missing')
    source.presetService.save({ ...preset, members: [...preset.members, { profileId: writer.id, agent: 'claude', name: 'Writer', role: '' }] }, preset.id)
    const joined = await importSource()
    expect(rolesOf()).toEqual({ Lead: 'Lead role', Developer: 'Dev role', Writer: '' })
    expect(joined.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('角色') })]))
    saveRoles({ Lead: 'Lead role', Developer: 'Dev role', Writer: 'Writer role' })

    // One leaves: the survivors keep their roles.
    preset = source.presets[0]
    if (!preset) throw new Error('source preset missing')
    source.presetService.save({ ...preset, members: preset.members.filter((member) => member.name !== 'Developer') }, preset.id)
    await importSource()
    expect(namesOf()).toEqual(['Lead', 'Writer'])
    expect(rolesOf()).toEqual({ Lead: 'Lead role', Writer: 'Writer role' })
  })

  it('leaves a role empty when an existing member cannot be told apart', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    const first = target.service.preview(content)
    await target.service.import({ token: first.token })
    const preset = target.presets[0]
    if (!preset) throw new Error('preset missing after the first import')
    // Two members here share the name the file's member has: neither is the one it means.
    target.presetService.save({
      ...preset,
      members: [
        { agent: 'claude', name: 'Twin', role: 'First role' },
        { agent: 'claude', name: 'Twin', role: 'Second role' }
      ]
    }, preset.id)
    const sourcePreset = source.presets[0]
    if (!sourcePreset) throw new Error('source preset missing')
    source.presetService.save({
      ...sourcePreset,
      members: [
        { agent: 'claude', name: 'Twin', role: '' },
        { agent: 'claude', name: 'Solo', role: '' }
      ]
    }, sourcePreset.id)
    const preview = target.service.preview(JSON.stringify(source.service.export()))
    const result = await target.service.import({ token: preview.token })
    const saved = target.presets.find((entry) => entry.id === preset.id)
    expect(saved?.members.map((member) => member.role)).toEqual(['', ''])
    expect(result.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('角色') })]))
  })

  it('keeps a credential-looking display name out of the file and every diagnostic', async () => {
    const source = harness()
    const names = {
      agent: 'ghp_abcdefghijklmnop1234',
      provider: 'Bearer abcdefghijklmnop',
      group: 'api_key=Ea7Rt0pLmW4xYb2N',
      mcp: 'sk-abcdefghijklmnop1234',
      command: 'sk-abcdefghijklmnop1234'
    }
    const group = source.profiles.saveGroup(names.group)
    source.profiles.save({ name: 'Grouped', agent: 'claude' }, undefined, group.id)
    source.profiles.save({ name: names.agent, agent: 'claude' })
    await source.providers.save({
      id: null, name: names.provider, preset: 'custom', apiKey: 'sk-safe-key-12345678', agents: ['claude'],
      anthropic: { baseUrl: 'https://named.example', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    await source.mcp.save({
      name: names.mcp, previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: [], cwd: null, env: [] }
    })
    source.commandStore.save({ name: names.command, description: '', prompt: 'safe', projectPath: null })
    const lead = source.profiles.save({ name: 'Lead', agent: 'claude', capability: 'readOnly' })
    const dev = source.profiles.save({ name: 'Dev', agent: 'claude', capability: 'develop' })
    await source.team.create({
      name: 'Team', description: '', instructions: '', leaderId: LEAD,
      members: [
        { id: LEAD, profileId: lead.id, name: 'Lead', agent: 'claude', capability: 'readOnly', role: '' },
        { id: DEV, profileId: dev.id, name: names.agent, agent: 'claude', capability: 'develop', role: '' }
      ]
    })
    source.presetService.save({
      name: 'Preset', description: '', chair: 0,
      members: [
        { profileId: lead.id, agent: 'claude', name: 'Lead' },
        { profileId: dev.id, agent: 'claude', name: names.provider }
      ]
    })

    const bundle = source.service.export()
    const content = JSON.stringify(bundle)
    for (const name of Object.values(names)) expect(content).not.toContain(name)
    expect(JSON.stringify(bundle.notes)).not.toContain(names.agent)
    expect(JSON.stringify(bundle.notes)).not.toContain(names.provider)
    expect(bundle.agents.map((entry) => entry.fields.name)).toEqual(['Grouped', 'Lead', 'Dev'])
    expect(bundle.squads).toEqual([])
    expect(bundle.discussionPresets).toEqual([])
    expect(bundle.chatCommands).toEqual([])
    expect(bundle.modelProviders).toEqual([])
    expect(bundle.mcpServers).toEqual([])
    expect(bundle.notes.filter((note) => note.code === 'secret-excluded').length).toBeGreaterThanOrEqual(5)

    // A hand-edited file is treated the same way on the way in.
    const clean = harness()
    const { content: cleanContent } = await seedSource(clean)
    const raw = JSON.parse(cleanContent)
    raw.agents[0].fields.name = names.agent
    const target = harness()
    const preview = target.service.preview(JSON.stringify(raw))
    expect(JSON.stringify(preview)).not.toContain(names.agent)
    expect(preview.items.some((item) => item.name === names.agent)).toBe(false)
    const result = await target.service.import({ token: preview.token })
    expect(JSON.stringify(result)).not.toContain(names.agent)
    expect(target.profiles.list().some((profile) => profile.name === names.agent)).toBe(false)
  })

  it('says what an empty path does and never widens a command to every conversation', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    targetPaths(target)
    const preview = target.service.preview(content, { pathMappings: [{ from: '/source/mcp', to: '/target/mcp' }] })
    const commandPath = preview.paths.find((path) => path.category === 'chatCommands')
    expect(commandPath?.blankEffect).toContain('跳过')
    const agentPath = preview.paths.find((path) => path.category === 'agents')
    expect(agentPath?.blankEffect).toContain('已有')
    const mcpPath = preview.paths.find((path) => path.category === 'mcpServers')
    expect(mcpPath?.blankEffect).toContain('停用')

    // Only the MCP's folder is mapped: the command's is not, so the command is skipped rather than
    // becoming one for every conversation.
    const item = preview.items.find((entry) => entry.category === 'chatCommands')
    if (!item) throw new Error('command missing from the preview')
    const result = await target.service.import({
      token: preview.token,
      pathMappings: [{ from: '/source/mcp', to: '/target/mcp' }]
    })
    expect(result.skipped).toContainEqual(expect.objectContaining({ category: 'chatCommands', sourceId: item.sourceId, reason: 'path-missing' }))
    expect(target.commands).toEqual([])
    // A missing agent folder is dropped with a note, and the new agent still is not created with
    // the source machine's path; the MCP waits disabled on the folder that was mapped.
    expect(result.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'path-missing' })]))
    expect(target.profiles.list().find((profile) => profile.name === 'Reviewer')?.projectPaths).toEqual([])
    expect(target.mcp.list()[0]).toMatchObject({ name: 'github', enabled: false, transport: { type: 'stdio', cwd: '/target/mcp' } })
  })
})
