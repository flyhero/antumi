import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentProfile,
  AgentProfileFields,
  ChatCommandFields,
  DiscussionPreset,
  DiscussionPresetFields,
  SavedChatCommand,
  Squad,
  SquadFields,
  type AgentGroup,
  type AgentProfile as Profile,
  type ModelProvider,
  type Squad as Team
} from '@antumi/protocol'
import { ConfigImportStore, ConfigTransferService } from './config-transfer'
import { CredentialStore } from './credential-store'
import { McpServerStore } from './mcp-servers'
import { ModelProviderStore } from './model-providers'

const LEAD = '44444444-4444-4444-8444-444444444444'
const DEV = '55555555-5555-4555-8555-555555555555'
const SOURCE_KEY = 'sk-source-secret-key-1234'
const SOURCE_MCP_TOKEN = 'ghp_source_mcp_token_1234'
const SOURCE_HEADER_SECRET = 'Bearer abcdefghijklmnop'
// No keyword and no known prefix: only a structural rule, not a pattern, keeps this out.
const INERT = 'Zq7Rt0pLmW4xYb2NcV6hK8sDfG1jH5'

const models = [{ id: 'model-one', label: null, contextWindow: null, maxOutput: null, efforts: [] }]

type Harness = ReturnType<typeof harness>
let harnesses: Array<{ dir: string }> = []

function harness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-config-transfer-'))
  let clock = 1_000
  const now = () => clock++
  const registryFile = path.join(dir, 'config-imports.json')
  const registry = new ConfigImportStore(registryFile)
  const existingPaths = new Set<string>()
  const groups: AgentGroup[] = []
  const agents: Profile[] = []
  const squads: Team[] = []
  const presets: DiscussionPreset[] = []
  const commands: SavedChatCommand[] = []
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
  const commandStore = {
    list: () => commands,
    save: (fields: z.output<typeof ChatCommandFields> & { id?: string }): SavedChatCommand => {
      const { id, ...values } = fields
      const previous = id ? commands.find((command) => command.id === id) : undefined
      const command = SavedChatCommand.parse({ ...(previous ?? { id: randomUUID(), createdAt: now() }), ...values })
      if (previous) commands.splice(commands.indexOf(previous), 1, command)
      else commands.push(command)
      return command
    }
  }
  const service = new ConfigTransferService({
    profiles, squads: team, presets: presetService, chatCommands: commandStore, providers, mcp, registry,
    version: 'test', platform: 'test', now, isDirectory: (candidate) => existingPaths.has(candidate)
  })
  const harness = { dir, registryFile, registry, existingPaths, agents, squads, presets, commands, credentials, providers, mcp, profiles, team, presetService, commandStore, service }
  harnesses.push(harness)
  return harness
}

async function seedSource(h: Harness): Promise<{ content: string; provider: ModelProvider; reviewerId: string }> {
  const provider = await h.providers.save({
    id: null, name: 'Gateway', preset: 'custom', apiKey: SOURCE_KEY, agents: ['claude'],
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
  for (const h of harnesses) rmSync(h.dir, { recursive: true, force: true })
  harnesses = []
})

describe('config transfer', () => {
  it('exports settings without credentials and never runs or keeps a server whose command carries one', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    expect(content).not.toContain(SOURCE_KEY)
    expect(content).not.toContain(SOURCE_MCP_TOKEN)
    expect(content).not.toContain(SOURCE_HEADER_SECRET)
    const exportedProvider = JSON.parse(content).modelProviders[0]
    expect(exportedProvider.anthropic.env).toEqual({ API_TIMEOUT_MS: '30000' })
    expect(exportedProvider.headerKeys).toEqual(['X-Client', 'X-Trace'])
    const bundle = JSON.parse(content)
    expect(bundle.modelProviders[0].headerKeys).toEqual(['X-Client', 'X-Trace'])
    // A header name travels, its value never does, however harmless it looks.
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
    target.commandStore.save({ name: 'review', description: 'Local description', prompt: 'Local prompt stays', projectPath: null })

    const preview = target.service.preview(content)
    expect(preview.items).toHaveLength(7)
    const commandSource = preview.items.find((item) => item.category === 'chatCommands')
    expect(commandSource?.action).toBe('conflict')
    expect(preview.items.filter((item) => item.action === 'create')).toHaveLength(6)
    expect(new Set(preview.paths.map((entry) => entry.path))).toEqual(new Set(['/source/mcp', '/source/project']))
    const shownServer = preview.items.find((item) => item.category === 'mcpServers' && item.name === 'github')
    expect(shownServer?.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'detail', message: expect.stringContaining('npx') })]))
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

    const again = target.service.preview(content)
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
    const preview = target.service.preview(content)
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
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('Secretive') })]))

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
    expect(bundle.modelProviders[0].headerKeys).toEqual(['X-Client'])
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
    const preview = target.service.preview(content)
    await expect(target.service.import({
      token: preview.token,
      pathMappings: [{ from: '/source/project', to: '/not-a-folder' }, { from: '/source/mcp', to: '/not-a-folder' }]
    })).rejects.toMatchObject({ reason: 'config-transfer-path-invalid' })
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
    const withServers = filtered.service.preview(content)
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
    const preview = target.service.preview(content)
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
    const retry = target.service.preview(content)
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
    target.commands.push(SavedChatCommand.parse({ id: randomUUID(), name: 'other', description: '', prompt: 'Other', projectPath: null, createdAt: 2 }))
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
    expect(exportedProvider?.anthropic?.baseUrl).toBe('https://proxy.example.com')
    expect(exportedProvider?.needsCompletion).toBe(true)
    const exportedStdio = bundle.mcpServers.find((entry) => entry.name === 'stdio')
    expect(exportedStdio?.transport).toMatchObject({ type: 'stdio', args: [] })
    expect(exportedStdio?.needsCompletion).toBe(true)
    expect(bundle.mcpServers.find((entry) => entry.name === 'web')?.transport).toMatchObject({ type: 'http', url: 'https://mcp.example.com' })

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
    expect(target.providers.list()[0]?.hasKey).toBe(false)
    expect(target.mcp.list().find((entry) => entry.name === 'web')).toMatchObject({ enabled: false, transport: { type: 'http', url: 'https://mcp.example.com/' } })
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
})
