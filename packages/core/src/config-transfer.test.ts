import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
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
const API_KEY = 'sk-source-secret-key-1234'
const MCP_TOKEN = 'ghp_source_mcp_token_1234'
const HEADER_VALUE = 'source-header-value-1234'
const model = { id: 'model-one', label: 'Model One', contextWindow: null, maxOutput: null, efforts: [] }
const models = [model]

let harnesses: Array<{ dir: string; close: () => void }> = []

function harness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-config-portable-'))
  let clock = 1_000
  const now = () => clock++
  const registry = new ConfigImportStore(path.join(dir, 'config-imports.json'))
  const knownPaths = new Set<string>()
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
  const providerPrefix = randomUUID().slice(0, 8)
  const providers = new ModelProviderStore(path.join(dir, 'model-providers.json'), credentials, () => {}, (kind) => `${kind}-${providerPrefix}-${++providerSeq}`)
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
    save: (fields: AgentProfileFields, id?: string, groupId?: string | null, options: { createWithId?: boolean } = {}): Profile => {
      const at = now()
      const previous = id ? agents.find((profile) => profile.id === id) : undefined
      if (id && !previous && !options.createWithId) throw new Error('profile not found')
      const profile = AgentProfile.parse({
        ...(previous ?? { id: id ?? randomUUID(), archivedAt: null, createdAt: at }),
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
    create: async (fields: SquadFields, id?: string): Promise<Team> => {
      const at = now()
      const squad = Squad.parse({ ...SquadFields.parse(fields), id: id ?? randomUUID(), archivedAt: null, createdAt: at, updatedAt: at })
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
      const preset = DiscussionPreset.parse({ ...(previous ?? { id: id ?? randomUUID(), createdAt: at }), ...DiscussionPresetFields.parse(fields), updatedAt: at })
      if (previous) presets.splice(presets.indexOf(previous), 1, preset)
      else presets.push(preset)
      return preset
    }
  }
  const service = new ConfigTransferService({
    profiles, squads: team, presets: presetService, chatCommands: commandStore, providers, mcp, registry,
    version: 'test', platform: 'test', now, isDirectory: (candidate) => {
      checkedPaths.push(candidate)
      return knownPaths.has(candidate)
    }
  })
  const close = () => { commandStore.close(); tasks.close() }
  const harness = {
    dir, close, registry, knownPaths, checkedPaths, agents, squads, presets,
    get commands() { return commandStore.list() },
    credentials, providers, mcp, profiles, team, presetService, commandStore, service
  }
  harnesses.push(harness)
  return harness
}

type Harness = ReturnType<typeof harness>

async function seedSource(h: Harness): Promise<{ content: string; provider: ModelProvider; reviewerId: string; commandId: string }> {
  const provider = await h.providers.save({
    id: null, name: 'Gateway', preset: 'custom', apiKey: API_KEY, agents: ['claude'],
    anthropic: { baseUrl: 'https://gateway.example.com/anthropic', auth: 'api_key', env: {} }, openai: null,
    models, defaultModel: 'model-one', smallModel: 'model-one',
    headers: { 'X-Client': HEADER_VALUE }, smallJobs: 'off'
  })
  await h.mcp.save({
    name: 'github', previousName: null, enabled: true, agents: ['claude'],
    transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: '/source/mcp', env: [{ key: 'GITHUB_TOKEN', value: MCP_TOKEN }] }
  })
  await h.mcp.save({
    name: 'remote', previousName: null, enabled: true, agents: ['claude'],
    transport: {
      type: 'http',
      // Stored as accepted today: the export must drop the userinfo, not the address or its path.
      url: 'https://user:pass@remote.example.com/mcp?tenant=one',
      headers: [{ key: 'X-Token', value: HEADER_VALUE }]
    }
  })
  const reviewer = h.profiles.save({
    name: 'Reviewer', agent: 'claude', capability: 'readOnly', modelProvider: provider.id, mcpServers: ['github'],
    description: 'Reviews changes carefully.', instructions: 'Read every diff and cite the line.',
    projectPaths: ['/source/project'], skills: [{ repo: 'repo-one', skill: 'skill-one' }]
  })
  const dev = h.profiles.save({ name: 'Dev', agent: 'claude', capability: 'develop', instructions: 'Write the code.', callableProfiles: [reviewer.id] })
  const squad = await h.team.create({
    name: 'Team', description: 'A team that ships.', instructions: 'Review first, then develop.',
    leaderId: LEAD,
    members: [
      { id: LEAD, profileId: reviewer.id, name: 'Lead', agent: 'claude', capability: 'readOnly', role: 'Leads the review', modelProvider: provider.id },
      { id: DEV, profileId: dev.id, name: 'Developer', agent: 'claude', capability: 'develop', role: 'Writes the change' }
    ]
  })
  h.profiles.save({
    name: 'Reviewer', agent: 'claude', capability: 'readOnly', modelProvider: provider.id, mcpServers: ['github'],
    description: 'Reviews changes carefully.', instructions: 'Read every diff and cite the line.',
    projectPaths: ['/source/project'], skills: [{ repo: 'repo-one', skill: 'skill-one' }],
    callableProfiles: [dev.id], callableSquads: [squad.id]
  }, reviewer.id)
  h.presetService.save({
    name: 'Round', description: 'A review panel.', chair: 0,
    requirements: 'Quote the code you discuss.',
    members: [
      { profileId: reviewer.id, agent: 'claude', name: 'Lead', role: 'Chairs the panel' },
      { profileId: dev.id, agent: 'claude', name: 'Developer', role: 'Explains the change' }
    ]
  })
  const command = h.commandStore.save({ name: 'review', description: 'Review a patch', prompt: 'Review $ARGUMENTS', projectPath: '/source/project' })
  const bundle = h.service.export()
  return { content: JSON.stringify(bundle), provider, reviewerId: reviewer.id, commandId: command.id }
}

afterEach(() => {
  for (const h of harnesses) { h.close(); rmSync(h.dir, { recursive: true, force: true }) }
  harnesses = []
})

describe('portable config transfer', () => {
  it('exports the user text and settings, and never a credential value', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const bundle = ConfigTransferBundle.parse(JSON.parse(content))

    const reviewer = bundle.agents.find((agent) => agent.fields.name === 'Reviewer')
    expect(reviewer?.fields).toMatchObject({
      description: 'Reviews changes carefully.',
      instructions: 'Read every diff and cite the line.'
    })
    expect(bundle.squads[0]?.fields).toMatchObject({
      description: 'A team that ships.',
      instructions: 'Review first, then develop.'
    })
    expect(bundle.squads[0]?.fields.members.map((member) => member.role)).toEqual(['Leads the review', 'Writes the change'])
    expect(bundle.discussionPresets[0]?.fields).toMatchObject({
      description: 'A review panel.',
      requirements: 'Quote the code you discuss.'
    })
    expect(bundle.discussionPresets[0]?.fields.members.map((member) => member.role)).toEqual(['Chairs the panel', 'Explains the change'])
    expect(bundle.chatCommands[0]?.fields).toMatchObject({ description: 'Review a patch', prompt: 'Review $ARGUMENTS' })
    expect(bundle.modelProviders[0]?.anthropic?.baseUrl).toBe('https://gateway.example.com/anthropic')
    expect(bundle.modelProviders[0]?.models[0]?.label).toBe('Model One')
    expect(bundle.modelProviders[0]?.headers).toEqual(['X-Client'])
    expect(bundle.mcpServers.find((server) => server.name === 'github')?.transport).toEqual({
      type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: '/source/mcp', envKeys: ['GITHUB_TOKEN']
    })
    expect(bundle.mcpServers.find((server) => server.name === 'remote')?.transport).toEqual({
      type: 'http', url: 'https://remote.example.com/mcp?tenant=one', headerKeys: ['X-Token']
    })

    expect(content).not.toContain(API_KEY)
    expect(content).not.toContain(MCP_TOKEN)
    expect(content).not.toContain(HEADER_VALUE)
    expect(content).not.toContain('user:pass@')
  })

  it('imports under the same ids, keeps every reference, and updates on a second import', async () => {
    const source = harness()
    const { content, provider, reviewerId } = await seedSource(source)
    const bundle = ConfigTransferBundle.parse(JSON.parse(content))
    const target = harness()
    target.knownPaths.add('/target/project')
    target.knownPaths.add('/target/mcp')
    const pathMappings = [
      { from: '/source/project', to: '/target/project' },
      { from: '/source/mcp', to: '/target/mcp' }
    ]

    const preview = target.service.preview(content, { pathMappings })
    expect(preview.items.every((item) => item.action === 'create')).toBe(true)
    const result = await target.service.import({ token: preview.token, pathMappings })
    expect(result.failed).toEqual([])
    expect(result.skipped).toEqual([])

    const reviewer = target.profiles.list().find((profile) => profile.name === 'Reviewer')
    const dev = target.profiles.list().find((profile) => profile.name === 'Dev')
    const squad = target.squads[0]
    const preset = target.presets[0]
    const command = target.commands[0]
    expect(reviewer?.id).toBe(bundle.agents.find((agent) => agent.fields.name === 'Reviewer')?.sourceId)
    expect(reviewer?.description).toBe('Reviews changes carefully.')
    expect(reviewer?.instructions).toBe('Read every diff and cite the line.')
    expect(reviewer?.modelProvider).toBe(provider.id)
    expect(reviewer?.callableProfiles).toEqual([dev?.id])
    expect(reviewer?.callableSquads).toEqual([squad?.id])
    expect(reviewerId).toBe(reviewer?.id)
    expect(squad?.id).toBe(bundle.squads[0]?.sourceId)
    expect(squad?.leaderId).toBe(LEAD)
    expect(squad?.members.map((member) => [member.id, member.role, member.profileId])).toEqual([
      [LEAD, 'Leads the review', reviewer?.id],
      [DEV, 'Writes the change', dev?.id]
    ])
    expect(preset?.id).toBe(bundle.discussionPresets[0]?.sourceId)
    expect(preset?.members.map((member) => [member.role, member.profileId])).toEqual([
      ['Chairs the panel', reviewer?.id],
      ['Explains the change', dev?.id]
    ])
    expect(command?.id).toBe(bundle.chatCommands[0]?.sourceId)
    expect(command).toMatchObject({ prompt: 'Review $ARGUMENTS', description: 'Review a patch', projectPath: '/target/project' })
    expect(target.mcp.list().find((server) => server.name === 'github')?.transport).toMatchObject({ args: ['-y', 'server-github'], cwd: '/target/mcp' })

    const again = target.service.preview(content, { pathMappings })
    expect(again.items.every((item) => item.action === 'update')).toBe(true)
    const second = await target.service.import({ token: again.token, pathMappings })
    expect(second.failed).toEqual([])
    expect(target.profiles.list()).toHaveLength(2)
    expect(target.squads).toHaveLength(1)
    expect(target.presets).toHaveLength(1)
    expect(target.commands).toHaveLength(1)
    expect(target.providers.list()).toHaveLength(1)
    expect(target.mcp.list()).toHaveLength(2)
  })

  it('keeps a same-named entry with another id, or overwrites it and remaps the references', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    target.knownPaths.add('/target/project')
    target.knownPaths.add('/target/mcp')
    const pathMappings = [{ from: '/source/project', to: '/target/project' }, { from: '/source/mcp', to: '/target/mcp' }]
    const localProvider = await target.providers.save({
      id: null, name: 'Gateway', preset: 'custom', apiKey: 'sk-local-key-9999', agents: ['claude'],
      anthropic: { baseUrl: 'https://gateway.example.com/anthropic', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    const localReviewer = target.profiles.save({
      name: 'Reviewer', agent: 'claude', capability: 'readOnly', description: 'Local reviewer.', instructions: 'Local instructions.'
    })

    const kept = target.service.preview(content, { pathMappings })
    expect(kept.items.filter((item) => item.action === 'conflict').map((item) => item.name)).toEqual(expect.arrayContaining(['Gateway', 'Reviewer']))
    const keepResult = await target.service.import({
      token: kept.token,
      pathMappings,
      conflicts: kept.items.filter((item) => item.action === 'conflict').map((item) => ({ category: item.category, sourceId: item.sourceId, choice: 'keep' as const }))
    })
    expect(target.providers.list()[0]).toMatchObject({ id: localProvider.id, name: 'Gateway' })
    expect(target.profiles.saved(localReviewer.id)).toMatchObject({ description: 'Local reviewer.', instructions: 'Local instructions.' })
    expect(keepResult.imported.some((entry) => entry.category === 'agents' && entry.targetId === localReviewer.id)).toBe(false)

    const overwritten = target.service.preview(content, { pathMappings })
    const result = await target.service.import({
      token: overwritten.token,
      pathMappings,
      conflicts: overwritten.items.filter((item) => item.action === 'conflict').map((item) => ({ category: item.category, sourceId: item.sourceId, choice: 'overwrite' as const }))
    })
    expect(result.failed).toEqual([])
    expect(target.providers.list()).toHaveLength(1)
    expect(target.providers.list()[0]?.id).toBe(localProvider.id)
    expect(target.profiles.saved(localReviewer.id)?.description).toBe('Reviews changes carefully.')
    const agent = target.profiles.list().find((profile) => profile.name === 'Dev')
    expect(agent?.modelProvider).toBeNull()
    const linked = target.profiles.list().find((profile) => profile.description === 'Reviews changes carefully.')
    expect(linked?.modelProvider).toBe(localProvider.id)

    const again = target.service.preview(content, { pathMappings })
    expect(again.items.every((item) => item.action === 'update')).toBe(true)
  })

  it('keeps the local key only while the address is the same, and the MCP secret only while the destination is', async () => {
    const source = harness()
    const { content } = await seedSource(source)
    const target = harness()
    await target.service.import({ token: target.service.preview(JSON.stringify(source.service.export(['modelProviders']))).token })
    const local = target.providers.list()[0]
    if (!local) throw new Error('provider was not created')
    await target.providers.save({
      id: local.id, name: 'Gateway', preset: 'custom', apiKey: 'sk-target-key-9999', agents: ['claude'],
      anthropic: { baseUrl: 'https://gateway.example.com/anthropic', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    await target.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: '/source/mcp', env: [{ key: 'GITHUB_TOKEN', value: 'local-token-value' }] }
    })
    await target.mcp.setEnabled('github', true)
    const same = target.service.preview(content)
    const sameResult = await target.service.import({ token: same.token })
    expect(sameResult.failed).toEqual([])
    expect(target.providers.resolve(local.id)?.apiKey).toBe('sk-target-key-9999')
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ env: { GITHUB_TOKEN: 'local-token-value' } })
    expect(target.mcp.list().find((server) => server.name === 'github')?.enabled).toBe(true)

    const changed = ConfigTransferBundle.parse(JSON.parse(content))
    changed.modelProviders[0]!.anthropic = { baseUrl: 'https://changed.example.com/anthropic', auth: 'api_key', env: {} }
    const github = changed.mcpServers.find((server) => server.name === 'github')
    if (!github || github.transport.type !== 'stdio') throw new Error('github transport missing')
    github.transport.args = ['-y', 'server-github-v2']
    const changedContent = JSON.stringify(changed)
    const preview = target.service.preview(changedContent)
    const result = await target.service.import({ token: preview.token })
    expect(result.failed).toEqual([])
    expect(target.providers.resolve(local.id)).toBeNull()
    expect(target.providers.list()[0]?.hasKey).toBe(false)
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ env: {} })
    expect(result.notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'credential-missing', message: expect.stringContaining('API Key') }),
      expect.objectContaining({ code: 'transport-disabled' })
    ]))
  })

  it('warns about full-access members in teams and group chat presets', async () => {
    const source = harness()
    const reviewer = source.profiles.save({ name: 'Reviewer', agent: 'claude' })
    const team = await source.team.create({
      name: 'Team', description: '', instructions: '', leaderId: LEAD,
      members: [
        { id: LEAD, profileId: reviewer.id, name: 'Lead', agent: 'claude', capability: 'readOnly', role: '', permissionMode: 'ask' },
        { id: DEV, name: 'Dev', agent: 'claude', capability: 'develop', role: '', permissionMode: 'bypass' }
      ]
    })
    const preset = source.presetService.save({
      name: 'Panel', chair: 0,
      members: [
        { profileId: reviewer.id, agent: 'claude', name: 'Lead', permissionMode: 'ask' },
        { agent: 'claude', name: 'Dev', permissionMode: 'bypass' }
      ]
    })
    const target = harness()
    const preview = target.service.preview(JSON.stringify(source.service.export(['squads', 'discussionPresets'])))
    for (const id of [team.id, preset.id]) {
      const notes = preview.items.find((item) => item.sourceId === id)?.notes.filter((note) => note.code === 'permission-change')
      expect(notes).toEqual([{ code: 'permission-change', message: expect.stringMatching(/1 名成员.*完全访问/) }])
    }
  })

  it('warns before importing broad permissions and checks nothing on disk while previewing', () => {
    const source = harness()
    source.profiles.save({
      name: 'Privileged', agent: 'codex', capability: 'develop',
      permissions: { mode: 'bypass', unattendedDelegation: true, memory: 'direct' }
    })
    const content = JSON.stringify(source.service.export(['agents']))
    const target = harness()
    const preview = target.service.preview(content)
    const notes = preview.items[0]?.notes.filter((note) => note.code === 'permission-change')
    expect(notes).toEqual([
      expect.objectContaining({ message: expect.stringContaining('完全访问') }),
      expect.objectContaining({ message: expect.stringContaining('无人值守委派') }),
      expect.objectContaining({ message: expect.stringContaining('直接写入记忆') })
    ])
    expect(target.checkedPaths).toEqual([])
  })
})
