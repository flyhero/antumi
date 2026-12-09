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
    version: 'test', platform: 'test', now, exists: (candidate) => existingPaths.has(candidate)
  })
  const harness = { dir, registryFile, registry, existingPaths, agents, squads, presets, commands, credentials, providers, mcp, profiles, team, presetService, commandStore, service }
  harnesses.push(harness)
  return harness
}

async function seedSource(h: Harness): Promise<{ content: string; provider: ModelProvider; reviewerId: string }> {
  const provider = await h.providers.save({
    id: null, name: 'Gateway', preset: 'custom', apiKey: SOURCE_KEY, agents: ['claude'],
    anthropic: { baseUrl: 'http://127.0.0.1:4000', auth: 'auth_token', env: {} }, openai: null,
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
    const bundle = JSON.parse(content)
    expect(bundle.modelProviders[0].headers).toEqual({ 'X-Client': 'antumi' })
    expect(bundle.mcpServers.map((server: { name: string }) => server.name)).toEqual(['github'])
    expect(bundle.mcpServers[0].transport).toMatchObject({ envKeys: ['GITHUB_TOKEN'] })
    expect(bundle.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'secret-excluded' })]))
    expect(bundle.agents.find((agent: { fields: { name: string } }) => agent.fields.name === 'Reviewer').fields.skills).toHaveLength(1)
  })

  it('previews, remaps ids and paths, keeps the target credentials out, and updates on a second import', async () => {
    const source = harness()
    const target = harness()
    targetPaths(target)
    const { content } = await seedSource(source)

    const preview = target.service.preview(content)
    expect(preview.items).toHaveLength(7)
    expect(preview.items.every((item) => item.action === 'create')).toBe(true)
    expect(new Set(preview.paths.map((entry) => entry.path))).toEqual(new Set(['/source/mcp', '/source/project']))
    const shownServer = preview.items.find((item) => item.category === 'mcpServers' && item.name === 'github')
    expect(shownServer?.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'detail', message: expect.stringContaining('npx -y server-github') })]))

    const result = await target.service.import({
      token: preview.token,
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
    expect(command.projectPath).toBe('/target/project')
    expect(provider.hasKey).toBe(false)
    expect(target.mcp.list()[0]).toMatchObject({ name: 'github', enabled: false, transport: { type: 'stdio', envKeys: ['GITHUB_TOKEN'], cwd: '/target/mcp' } })
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ type: 'stdio', env: {} })
    expect(existsSync(target.registryFile)).toBe(true)
    const memberIds = squad.members.map((member) => member.id).sort()

    // The user fills the key and the MCP token in here; a second import updates these entries and
    // keeps both values rather than adding duplicates.
    await target.providers.save({
      id: provider.id, name: provider.name, preset: provider.preset, anthropic: provider.anthropic, openai: provider.openai,
      gemini: provider.gemini, models: provider.models, defaultModel: provider.defaultModel, smallModel: provider.smallModel,
      agents: provider.agents, apiKey: 'sk-target-secret-key-9999', headers: provider.headers, smallJobs: provider.smallJobs
    })
    await target.credentials.set('mcp', 'github', { kind: 'mcp', payload: { 'env:GITHUB_TOKEN': 'target-mcp-token-value' }, account: null, updatedAt: 1 })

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
    expect(target.mcp.list()[0]?.enabled).toBe(true)
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ type: 'stdio', env: { GITHUB_TOKEN: 'target-mcp-token-value' } })
    expect(second.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'credential-preserved' })]))
  })

  it('never hands this home\'s MCP secret to a different command or address named in the file', async () => {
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
    expect(target.mcp.list()[0]).toMatchObject({ name: 'github', enabled: false, transport: { type: 'stdio', envKeys: ['GITHUB_TOKEN'] } })
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ type: 'stdio', env: {} })
    expect(JSON.stringify(target.mcp.resolve('github'))).not.toContain(localToken)
    expect(result.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'credential-missing' })]))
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

    const overwriting = harness()
    const replaced = overwriting.profiles.save({ name: 'Reviewer', agent: 'codex', capability: 'readOnly' })
    const next = overwriting.service.preview(content)
    await overwriting.service.import({ token: next.token, conflicts: [{ category: 'agents', sourceId: reviewerId, choice: 'overwrite' }] })
    expect(overwriting.profiles.saved(replaced.id)?.agent).toBe('claude')
    expect(overwriting.profiles.list().filter((profile) => profile.name === 'Reviewer')).toHaveLength(1)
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
})
