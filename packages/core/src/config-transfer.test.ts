import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentProfileFields,
  ConfigTransferBundle,
  DiscussionPreset,
  DiscussionPresetFields,
  SquadFields,
  type AgentProfile as Profile,
  type ModelProvider,
  type Squad as Team
} from '@antumi/protocol'
import { ConfigImportStore, ConfigTransferService } from './config-transfer'
import { AgentProfileStore } from './agent-profile-store'
import { ChatCommandStore } from './chat-commands'
import { CredentialStore } from './credential-store'
import { DiscussionPresetStore } from './discussion-preset-store'
import { McpServerStore } from './mcp-servers'
import { ModelProviderStore } from './model-providers'
import { PlanUsageService } from './plan-usage/plan-usage-service'
import { externalPlanUsageReader } from './plan-usage/external-quota'
import { SquadStore } from './squad-store'
import { TaskStore } from './task-store'

const LEAD = '44444444-4444-4444-8444-444444444444'
const DEV = '55555555-5555-4555-8555-555555555555'
const API_KEY = 'sk-source-secret-key-1234'
const MCP_TOKEN = 'ghp_source_mcp_token_1234'
const HEADER_VALUE = 'source-header-value-1234'
const model = { id: 'model-one', label: 'Model One', contextWindow: null, maxOutput: null, efforts: [] }
const models = [model]

let harnesses: Array<{ dir: string; close: () => void }> = []

function harness(version = 'test', providersChanged?: () => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-config-portable-'))
  let clock = 1_000
  const now = () => clock++
  const registry = new ConfigImportStore(path.join(dir, 'config-imports.json'))
  const knownPaths = new Set<string>()
  const checkedPaths: string[] = []
  const database = path.join(dir, 'antumi.db')
  const tasks = new TaskStore(database)
  const commandStore = new ChatCommandStore(database, () => {}, now)
  const profileStore = new AgentProfileStore(database, now)
  const squadStore = new SquadStore(database, now)
  const presetStore = new DiscussionPresetStore(database, now)
  const credentials = new CredentialStore(path.join(dir, 'credentials.json'))
  let providerSeq = 0
  const providerPrefix = randomUUID().slice(0, 8)
  const providers = new ModelProviderStore(path.join(dir, 'model-providers.json'), credentials, () => providersChanged?.(), (kind) => `${kind}-${providerPrefix}-${++providerSeq}`)
  const mcp = new McpServerStore(path.join(dir, 'mcp-servers.json'), credentials)
  const profiles = {
    list: () => profileStore.list(),
    saved: (id: string) => profileStore.find(id),
    groups: () => profileStore.groups(),
    saveGroup: (name: string) => profileStore.saveGroup(name),
    save: (fields: AgentProfileFields, id?: string, groupId?: string | null, options: { createWithId?: boolean } = {}): Profile =>
      profileStore.save(fields, id, groupId ?? null, options)
  }
  const team = {
    list: () => squadStore.list(),
    create: async (fields: SquadFields, id?: string): Promise<Team> => squadStore.create(fields, id),
    update: async (id: string, fields: SquadFields): Promise<Team> => squadStore.update(id, fields)
  }
  const presetService = {
    list: () => presetStore.list(),
    save: (fields: DiscussionPresetFields, id?: string, options: { createWithId?: boolean } = {}): DiscussionPreset => presetStore.save(fields, id, options)
  }
  const service = new ConfigTransferService({
    profiles, squads: team, presets: presetService, chatCommands: commandStore, providers, mcp, registry,
    version, platform: 'test', now, isDirectory: (candidate) => {
      checkedPaths.push(candidate)
      return knownPaths.has(candidate)
    }
  })
  const close = () => { presetStore.close(); squadStore.close(); profileStore.close(); commandStore.close(); tasks.close() }
  const harness = {
    dir, close, registry, knownPaths, checkedPaths,
    get agents() { return profileStore.list() },
    get squads() { return squadStore.list() },
    get presets() { return presetStore.list() },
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
  vi.unstubAllEnvs()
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
    expect(preview.items.find((item) => item.category === 'mcpServers' && item.sourceId === 'github')).toMatchObject({ action: 'conflict' })
    const result = await target.service.import({ token: preview.token, conflicts: [{ category: 'mcpServers', sourceId: 'github', choice: 'overwrite' }] })
    expect(result.failed).toEqual([])
    expect(target.providers.resolve(local.id)).toBeNull()
    expect(target.providers.list()[0]?.hasKey).toBe(false)
    expect(target.mcp.resolve('github')?.transport).toEqual(expect.objectContaining({ env: {} }))
    expect(result.notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'credential-missing', message: expect.stringContaining('API Key') }),
      expect.objectContaining({ code: 'transport-disabled' })
    ]))
  })

  it('keeps local quota reader programs, arguments and trust out of exports and import-safe on merge', async () => {
    const secret = 'synthetic-reader-secret-654'
    const quotaReader = { enabled: true, command: '/usr/bin/synthetic-quota', args: ['--profile', 'a b', `--token=${secret}`] }
    const providerInput = {
      id: null, name: 'Loopback Relays', preset: 'custom' as const, apiKey: API_KEY, agents: ['claude' as const],
      anthropic: { baseUrl: 'https://relay.example.com/anthropic', auth: 'api_key' as const, env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one', quotaReader
    }
    const source = harness()
    const created = await source.providers.save(providerInput)
    await source.providers.authorizeQuotaReader(created.id, quotaReader.command, quotaReader.args)
    expect(source.providers.get(created.id)?.quotaReaderAuthorized).toBe(true)
    const exported = source.service.export(['modelProviders'])
    const exportedJson = JSON.stringify(exported)
    expect(exported.modelProviders[0]?.quotaReader).toBeUndefined()
    expect(exportedJson).not.toContain(secret)
    expect(exportedJson).not.toContain('/usr/bin/synthetic-quota')
    expect(exportedJson).not.toContain('quotaReaderAuthorized')
    expect(exported.notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'secret-excluded', message: expect.stringContaining('外部额度读取程序') })
    ]))

    // Importing a file that omits the reader keeps this computer's local program and approval.
    const target = harness()
    const local = await target.providers.save({ ...providerInput, name: 'Local Relay' })
    await target.providers.authorizeQuotaReader(local.id, quotaReader.command, quotaReader.args)
    const localTarget = target.providers.planUsageTargets().find((entry) => entry.provider.id === local.id)
    if (!localTarget) throw new Error('expected a local plan target')
    const reading: ModelProvider['planUsage'] = {
      status: 'ok', windows: [{ kind: 'session', model: null, usedPercent: 20, windowMinutes: 300, resetsAt: null, labelFromMinutes: true }],
      plan: 'Local', error: null, updatedAt: 1
    }
    target.providers.setPlanUsage(local.id, localTarget.identity, reading)
    const localEntry = { ...exported.modelProviders[0]!, sourceId: local.id, name: 'Local Relay' }
    const omitted = target.service.preview(JSON.stringify({ ...exported, modelProviders: [localEntry] }))
    expect(omitted.items.find((item) => item.category === 'modelProviders')?.notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('外部额度读取程序') })
    ]))
    const omittedResult = await target.service.import({ token: omitted.token })
    expect(omittedResult.failed).toEqual([])
    expect(target.providers.get(local.id)).toMatchObject({ name: 'Local Relay', quotaReader, quotaReaderAuthorized: true, planUsage: reading })

    // A file carrying a reader creates an unapproved program on this computer, never trusting it
    // or running it; importing the same program again also requires a fresh approval.
    const crafted = ConfigTransferBundle.parse({
      ...exported,
      modelProviders: [{ ...exported.modelProviders[0]!, quotaReader, quotaReaderAuthorized: true, quotaReaderApproval: 'spoofed' }]
    })
    expect('quotaReaderAuthorized' in (crafted.modelProviders[0] ?? {})).toBe(false)
    const craftedContent = JSON.stringify(crafted)
    const freshTarget = harness()
    const freshPreview = freshTarget.service.preview(craftedContent)
    expect(JSON.stringify(freshPreview)).not.toContain(secret)
    expect(freshPreview.items.find((item) => item.category === 'modelProviders')?.notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('外部额度读取程序') })
    ]))
    const freshResult = await freshTarget.service.import({ token: freshPreview.token })
    expect(JSON.stringify(freshResult)).not.toContain(secret)
    expect(freshResult.failed).toEqual([])
    expect(freshResult.notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('外部额度读取程序') })
    ]))
    const imported = freshTarget.providers.get(created.id)
    expect(imported?.quotaReader).toEqual(quotaReader)
    expect(imported?.quotaReaderAuthorized).toBe(false)
    expect(imported?.planUsage).toBeUndefined()

    const sameReader = ConfigTransferBundle.parse({ ...exported, modelProviders: [{ ...localEntry, quotaReader }] })
    const samePreview = target.service.preview(JSON.stringify(sameReader))
    await target.service.import({ token: samePreview.token })
    expect(target.providers.get(local.id)?.quotaReaderAuthorized).toBe(false)
    expect(target.providers.get(local.id)?.planUsage).toBeUndefined()

    // Changing the reader's execution identity on import never carries the old approval across.
    await target.providers.authorizeQuotaReader(local.id, quotaReader.command, quotaReader.args)
    const changedReader = { ...quotaReader, args: ['--profile', 'other', `--token=${secret}`] }
    const changedFile = ConfigTransferBundle.parse({ ...exported, modelProviders: [{ ...localEntry, quotaReader: changedReader }] })
    const changedPreview = target.service.preview(JSON.stringify(changedFile))
    await target.service.import({ token: changedPreview.token })
    expect(target.providers.get(local.id)).toMatchObject({ quotaReader: changedReader, quotaReaderAuthorized: false })
    expect(target.providers.get(local.id)?.planUsage).toBeUndefined()
  })

  it('keeps local reader trust only for the same provider and drops cache, trust and in-flight results when import changes its endpoints or preset', async () => {
    let planUsage: PlanUsageService | undefined
    const h = harness('test', () => planUsage?.sync())
    const statePath = path.join(h.dir, 'reader-state.json')
    const logPath = path.join(h.dir, 'reader-runs.log')
    const scriptPath = path.join(h.dir, 'synthetic-reader.mjs')
    writeFileSync(scriptPath, `
      import { appendFileSync, readFileSync } from 'node:fs'
      const [statePath, logPath] = process.argv.slice(-2)
      appendFileSync(logPath, 'run\\n')
      const state = JSON.parse(readFileSync(statePath, 'utf8'))
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs))
      process.stdout.write(JSON.stringify(state.output))
    `)
    const output = { plan: 'Imported Plan', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300, resetsAt: null }] }
    writeFileSync(statePath, JSON.stringify({ output }))
    const runs = () => existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).length : 0
    const reader = { enabled: true, command: process.execPath, args: [scriptPath, statePath, logPath] }
    try {
      const local = await h.providers.save({
        id: null, name: 'Local Relay', preset: 'custom', apiKey: null, agents: ['opencode'],
        anthropic: null, openai: { chatUrl: 'https://a.example.com/v1', responsesUrl: null }, gemini: null,
        models, defaultModel: 'model-one', smallModel: 'model-one', quotaReader: reader
      }, { allowMissingKey: true })
      await h.providers.authorizeQuotaReader(local.id, reader.command, reader.args)
      planUsage = new PlanUsageService({}, () => h.providers.planUsageTargets(), (id, identity, usage) => h.providers.setPlanUsage(id, identity, usage), () => Date.now(), externalPlanUsageReader)
      planUsage.start()
      await vi.waitFor(() => expect(planUsage?.get(local.id)).toMatchObject({ status: 'ok', plan: 'Imported Plan' }))
      expect(runs()).toBe(1)

      // Importing without a reader while the provider is unchanged keeps the local program,
      // authorization and cached reading without running it again.
      const exported = h.service.export(['modelProviders'])
      expect(exported.modelProviders[0]?.quotaReader).toBeUndefined()
      const entry = exported.modelProviders[0]
      if (!entry) throw new Error('expected an exported provider')
      const samePreview = h.service.preview(JSON.stringify(exported))
      expect(samePreview.items.find((item) => item.category === 'modelProviders')?.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('配置和授权') })
      ]))
      const sameResult = await h.service.import({ token: samePreview.token })
      expect(sameResult.failed).toEqual([])
      expect(sameResult.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('配置和授权') })
      ]))
      expect(h.providers.get(local.id)).toMatchObject({ quotaReader: reader, quotaReaderAuthorized: true, planUsage: { status: 'ok', plan: 'Imported Plan' } })
      expect(runs()).toBe(1)

      // An old delayed read is in flight when an import changes only the OpenAI address of this
      // keyless provider. The import invalidates trust and cache, starts no read, and the late
      // result is discarded.
      await h.providers.revokeQuotaReader(local.id)
      writeFileSync(statePath, JSON.stringify({ delayMs: 250, output: { ...output, plan: 'Late Plan' } }))
      await h.providers.authorizeQuotaReader(local.id, reader.command, reader.args)
      await vi.waitFor(() => expect(runs()).toBe(2))
      expect(planUsage?.get(local.id)).toBeUndefined()
      const changedOpenAi = { ...entry, anthropic: null, openai: { chatUrl: 'https://b.example.com/v1', responsesUrl: null }, gemini: null }
      const changedPreview = h.service.preview(JSON.stringify({ ...exported, modelProviders: [changedOpenAi] }))
      expect(changedPreview.items.find((item) => item.category === 'modelProviders')?.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('重新授权') })
      ]))
      expect(changedPreview.items.find((item) => item.category === 'modelProviders')?.notes).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('外部额度读取程序') })
      ]))
      const changedResult = await h.service.import({ token: changedPreview.token })
      expect(changedResult.failed).toEqual([])
      expect(changedResult.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('重新授权') })
      ]))
      expect(h.providers.get(local.id)).toMatchObject({ quotaReader: reader, quotaReaderAuthorized: false })
      expect(h.providers.get(local.id)?.planUsage).toBeUndefined()
      expect(planUsage?.get(local.id)).toBeUndefined()
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(runs()).toBe(2)
      expect(planUsage?.get(local.id)).toBeUndefined()

      // Changing only the Gemini address of a keyless provider does the same: old readings go,
      // authorization is dropped, and no read starts until this computer authorizes it again.
      writeFileSync(statePath, JSON.stringify({ output }))
      await h.providers.authorizeQuotaReader(local.id, reader.command, reader.args)
      await vi.waitFor(() => expect(planUsage?.get(local.id)).toMatchObject({ status: 'ok', plan: 'Imported Plan' }))
      expect(runs()).toBe(3)
      const changedGemini = { ...entry, anthropic: null, openai: null, gemini: { baseUrl: 'https://gemini.example.com' }, agents: ['antigravity'] }
      const geminiPreview = h.service.preview(JSON.stringify({ ...exported, modelProviders: [changedGemini] }))
      const geminiResult = await h.service.import({ token: geminiPreview.token })
      expect(geminiResult.failed).toEqual([])
      expect(h.providers.get(local.id)).toMatchObject({ quotaReader: reader, quotaReaderAuthorized: false, gemini: { baseUrl: 'https://gemini.example.com' } })
      expect(h.providers.get(local.id)?.planUsage).toBeUndefined()
      expect(planUsage?.get(local.id)).toBeUndefined()
      expect(runs()).toBe(3)

      // An explicit reader in the file still requires a fresh local confirmation and never runs on
      // import, even for the same program and arguments.
      await h.providers.authorizeQuotaReader(local.id, reader.command, reader.args)
      await vi.waitFor(() => expect(planUsage?.get(local.id)).toMatchObject({ status: 'ok' }))
      expect(runs()).toBe(4)
      const current = h.service.export(['modelProviders'])
      const currentEntry = current.modelProviders[0]
      if (!currentEntry) throw new Error('expected the current provider')
      const explicitPreview = h.service.preview(JSON.stringify({ ...current, modelProviders: [{ ...currentEntry, quotaReader: reader }] }))
      expect(explicitPreview.items.find((item) => item.category === 'modelProviders')?.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('确认') })
      ]))
      const explicitResult = await h.service.import({ token: explicitPreview.token })
      expect(explicitResult.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('确认') })
      ]))
      expect(h.providers.get(local.id)).toMatchObject({ quotaReader: reader, quotaReaderAuthorized: false })
      expect(planUsage?.get(local.id)).toBeUndefined()
      expect(runs()).toBe(4)

      // Switching to a preset clears the local reader and its trust without running it.
      const switched = { ...currentEntry, preset: 'minimax-cn' as const, agents: ['claude' as const] }
      const presetPreview = h.service.preview(JSON.stringify({ ...current, modelProviders: [switched] }))
      expect(presetPreview.items.find((item) => item.category === 'modelProviders')?.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'detail', message: expect.stringContaining('清除') })
      ]))
      const presetResult = await h.service.import({ token: presetPreview.token })
      expect(presetResult.failed).toEqual([])
      expect(h.providers.get(local.id)?.quotaReader).toBeUndefined()
      expect(h.providers.get(local.id)?.quotaReaderAuthorized).toBeUndefined()
      expect(planUsage?.get(local.id)).toBeUndefined()
      expect(runs()).toBe(4)
    } finally {
      await planUsage?.stop()
    }
  })

  it('keeps local reader trust, cache and import notes aligned when an import omits the reader and only clears a dead key or changes API auth', async () => {
    let planUsage: PlanUsageService | undefined
    const h = harness('test', () => planUsage?.sync())
    const statePath = path.join(h.dir, 'reader-state.json')
    const logPath = path.join(h.dir, 'reader-runs.log')
    const scriptPath = path.join(h.dir, 'synthetic-reader.mjs')
    writeFileSync(scriptPath, `
      import { appendFileSync, readFileSync } from 'node:fs'
      const [statePath, logPath] = process.argv.slice(-2)
      appendFileSync(logPath, 'run\\n')
      const state = JSON.parse(readFileSync(statePath, 'utf8'))
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs))
      process.stdout.write(JSON.stringify(state.output))
    `)
    const output = { plan: 'Imported Plan', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300, resetsAt: null }] }
    writeFileSync(statePath, JSON.stringify({ output }))
    const runs = () => existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).length : 0
    const reader = { enabled: true, command: process.execPath, args: [scriptPath, statePath, logPath] }
    try {
      const local = await h.providers.save({
        id: null, name: 'Local Relay', preset: 'custom', apiKey: 'sk-initial-key-654', agents: ['claude'],
        anthropic: { baseUrl: 'https://relay.example.com/anthropic', auth: 'auth_token', env: {} }, openai: null, gemini: null,
        models, defaultModel: 'model-one', smallModel: 'model-one', quotaReader: reader
      })
      await h.providers.authorizeQuotaReader(local.id, reader.command, reader.args)
      planUsage = new PlanUsageService({}, () => h.providers.planUsageTargets(), (id, identity, usage) => h.providers.setPlanUsage(id, identity, usage), () => Date.now(), externalPlanUsageReader)
      planUsage.start()
      await vi.waitFor(() => expect(planUsage?.get(local.id)).toMatchObject({ status: 'ok', plan: 'Imported Plan' }))
      expect(runs()).toBe(1)
      const before = h.providers.get(local.id)?.planUsage
      if (!before) throw new Error('expected a reading')
      const identity = h.providers.planUsageTargets().find((entry) => entry.provider.id === local.id)?.identity

      // An import without a reader that clears a keyRef whose credential is gone keeps the local
      // program, authorization and cached reading, and runs nothing new.
      const ref = h.credentials.instances('model-provider').find((entry) => entry.startsWith(`${local.id}.`))
      if (!ref) throw new Error('expected a saved model provider credential')
      await h.credentials.delete('model-provider', ref)
      expect(h.providers.get(local.id)?.hasKey).toBe(false)
      const exported = h.service.export(['modelProviders'])
      expect(exported.modelProviders[0]?.quotaReader).toBeUndefined()
      const entry = exported.modelProviders[0]
      if (!entry) throw new Error('expected an exported provider')
      const deadPreview = h.service.preview(JSON.stringify(exported))
      expect(deadPreview.items.find((item) => item.category === 'modelProviders')?.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('配置和授权') }),
        expect.objectContaining({ code: 'credential-missing', message: expect.stringContaining('API Key') })
      ]))
      const deadResult = await h.service.import({ token: deadPreview.token })
      expect(deadResult.failed).toEqual([])
      expect(deadResult.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('配置和授权') })
      ]))
      expect(h.providers.get(local.id)).toMatchObject({ hasKey: false, quotaReader: reader, quotaReaderAuthorized: true, planUsage: before })
      expect(planUsage.get(local.id)).toEqual(before)
      expect(h.providers.planUsageTargets().find((entry) => entry.provider.id === local.id)?.identity).toBe(identity)
      expect(runs()).toBe(1)

      // Changing only how the model API authenticates at the same URL keeps the reader's trust,
      // cache and timestamp; the preview, receipt and final state all say the same thing.
      const changedAuth = { ...entry, anthropic: { ...entry.anthropic!, auth: 'api_key' as const, env: { API_TIMEOUT_MS: '1500' } } }
      const authBundle = JSON.stringify({ ...exported, modelProviders: [changedAuth] })
      const authPreview = h.service.preview(authBundle)
      const authPreviewNotes = authPreview.items.find((item) => item.category === 'modelProviders')?.notes
      expect(authPreviewNotes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('配置和授权') })
      ]))
      expect(authPreviewNotes).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('外部额度读取程序') })
      ]))
      const authResult = await h.service.import({ token: authPreview.token })
      expect(authResult.failed).toEqual([])
      expect(authResult.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'credential-preserved', message: expect.stringContaining('配置和授权') })
      ]))
      expect(authResult.notes).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'needs-completion', message: expect.stringContaining('外部额度读取程序') })
      ]))
      expect(h.providers.get(local.id)).toMatchObject({
        anthropic: changedAuth.anthropic, quotaReader: reader, quotaReaderAuthorized: true, planUsage: before
      })
      expect(planUsage.get(local.id)).toEqual(before)
      expect(h.providers.planUsageTargets().find((entry) => entry.provider.id === local.id)?.identity).toBe(identity)
      expect(runs()).toBe(1)
    } finally {
      await planUsage?.stop()
    }
  })

  it('asks for an upgrade when a newer app wrote a value this one does not know', () => {
    const target = harness('0.23.1')
    const file = { schemaVersion: 1, kind: 'antumi-config', createdAt: 1, source: { appVersion: '0.24.0' }, agents: [{ sourceId: '00000000-0000-4000-8000-000000000001', groupName: null, fields: { name: 'New', agent: 'future-agent' } }] }
    expect(() => target.service.preview(JSON.stringify(file))).toThrow(expect.objectContaining({ reason: 'config-transfer-newer' }))
    const same = { ...file, source: { appVersion: '0.23.1' } }
    expect(() => target.service.preview(JSON.stringify(same))).toThrow(expect.objectContaining({ reason: 'config-transfer-invalid' }))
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

  it('keeps references to entries the file does not carry, found by their original ids', async () => {
    const source = harness()
    const seeded = await seedSource(source)
    const squadDocument = source.service.export(['squads'])
    const agentDocument = source.service.export(['agents'])
    // The same export without the agent the other one calls: a file that only names it.
    agentDocument.agents = agentDocument.agents.filter((agent) => agent.fields.name !== 'Dev')
    const target = harness()
    const provider = await target.providers.save({
      id: null, name: seeded.provider.name, preset: 'custom', apiKey: 'sk-target-key', agents: ['claude'],
      anthropic: seeded.provider.anthropic, openai: seeded.provider.openai, gemini: seeded.provider.gemini,
      models: seeded.provider.models, defaultModel: seeded.provider.defaultModel, smallModel: seeded.provider.smallModel,
      headers: seeded.provider.headers, smallJobs: seeded.provider.smallJobs
    }, { id: seeded.provider.id })
    const reviewer = source.profiles.list().find((profile) => profile.name === 'Reviewer')
    const dev = source.profiles.list().find((profile) => profile.name === 'Dev')
    const squad = source.squads[0]
    if (!reviewer || !dev || !squad) throw new Error('source seed is incomplete')
    const savedReviewer = target.profiles.save(AgentProfileFields.parse(reviewer), reviewer.id, null, { createWithId: true })
    const savedDev = target.profiles.save(AgentProfileFields.parse(dev), dev.id, null, { createWithId: true })
    const savedSquad = await target.team.create(SquadFields.parse(squad), squad.id)

    // Importing only the team: its members still name the agents and provider this home has.
    const preview = target.service.preview(JSON.stringify(squadDocument))
    const result = await target.service.import({ token: preview.token })
    expect(result.failed).toEqual([])
    const imported = target.squads.find((each) => each.id === savedSquad.id)
    expect(imported?.members.map((member) => [member.profileId, member.modelProvider])).toEqual([
      [savedReviewer.id, provider.id],
      [savedDev.id, undefined]
    ])

    // Importing only the agents: the provider, the callable agent and team stay as this home has them.
    const again = target.service.preview(JSON.stringify(agentDocument))
    const second = await target.service.import({ token: again.token })
    expect(second.failed).toEqual([])
    const importedReviewer = target.profiles.saved(savedReviewer.id)
    expect(importedReviewer).toMatchObject({
      modelProvider: provider.id,
      callableProfiles: [savedDev.id],
      callableSquads: [savedSquad.id]
    })
  })

  it('prefers an exact id to a saved overwrite mapping', async () => {
    const source = harness()
    const { content, provider } = await seedSource(source)
    const bundle = ConfigTransferBundle.parse(JSON.parse(content))
    const target = harness()
    const direct = await target.providers.save({
      id: null, name: 'A different local name', preset: 'custom', apiKey: 'sk-target-key', agents: ['claude'],
      anthropic: provider.anthropic, openai: provider.openai, gemini: provider.gemini,
      models: provider.models, defaultModel: provider.defaultModel, smallModel: provider.smallModel
    }, { id: provider.id })
    const other = await target.providers.save({
      id: null, name: 'Somewhere else', preset: 'custom', apiKey: 'sk-other-key', agents: ['claude'],
      anthropic: provider.anthropic, openai: provider.openai, gemini: provider.gemini,
      models: provider.models, defaultModel: provider.defaultModel, smallModel: provider.smallModel
    })
    // A mapping recorded by an older import must not beat the id the file itself names.
    target.registry.set('modelProviders', bundle.modelProviders[0]!.sourceId, other.id, other.name)
    const preview = target.service.preview(content)
    const item = preview.items.find((entry) => entry.category === 'modelProviders' && entry.sourceId === provider.id)
    expect(item).toMatchObject({ action: 'update', targetId: direct.id })
    const result = await target.service.import({ token: preview.token })
    expect(result.failed).toEqual([])
    expect(target.providers.list().find((entry) => entry.id === direct.id)?.name).toBe(provider.name)
    expect(target.providers.list().find((entry) => entry.id === other.id)?.name).toBe('Somewhere else')
  })

  it('refuses a file whose entries would write the same target', async () => {
    const source = harness()
    const first = await source.providers.save({
      id: null, name: 'First', preset: 'custom', apiKey: 'sk-first', agents: ['claude'],
      anthropic: { baseUrl: 'https://first.example.com', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    const second = await source.providers.save({
      id: null, name: 'Second', preset: 'custom', apiKey: 'sk-second', agents: ['claude'],
      anthropic: { baseUrl: 'https://second.example.com', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    const content = JSON.stringify(source.service.export(['modelProviders']))
    const target = harness()
    await target.providers.save({
      id: null, name: 'First here', preset: 'custom', apiKey: 'sk-local', agents: ['claude'],
      anthropic: { baseUrl: 'https://first.example.com', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    }, { id: first.id })
    target.registry.set('modelProviders', second.id, first.id, 'First here')
    expect(() => target.service.preview(content)).toThrow(expect.objectContaining({ reason: 'config-transfer-target-collision' }))
  })

  it('asks before an unmapped MCP folder replaces a local server, and clears its secrets only when overwritten', async () => {
    const source = harness()
    await source.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: '/source/mcp', env: [{ key: 'GITHUB_TOKEN', value: 'source-token' }] }
    })
    const content = JSON.stringify(source.service.export(['mcpServers']))
    const target = harness()
    await target.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: null, env: [{ key: 'GITHUB_TOKEN', value: 'local-token' }] }
    })
    await target.mcp.setEnabled('github', true)
    const preview = target.service.preview(content)
    expect(preview.items[0]).toMatchObject({ action: 'conflict' })
    expect(preview.items[0]?.notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'transport-disabled' }),
      expect.objectContaining({ code: 'conflict', message: expect.stringContaining('1 项值') })
    ]))
    const kept = await target.service.import({ token: preview.token })
    expect(kept.skipped).toEqual([expect.objectContaining({ category: 'mcpServers', reason: 'conflict-kept' })])
    expect(target.mcp.list().find((server) => server.name === 'github')?.enabled).toBe(true)
    expect(target.mcp.resolve('github')?.transport).toEqual(expect.objectContaining({ env: { GITHUB_TOKEN: 'local-token' } }))

    const again = target.service.preview(content)
    const result = await target.service.import({ token: again.token, conflicts: [{ category: 'mcpServers', sourceId: 'github', choice: 'overwrite' }] })
    expect(result.failed).toEqual([])
    expect(target.mcp.list().find((server) => server.name === 'github')?.enabled).toBe(false)
    expect(target.mcp.resolve('github')?.transport).toEqual(expect.objectContaining({ env: {} }))
  })

  it('keeps a local MCP secret when the imported folder is mapped to where it already runs', async () => {
    const source = harness()
    await source.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: '/source/mcp', env: [{ key: 'GITHUB_TOKEN', value: 'source-token' }] }
    })
    const content = JSON.stringify(source.service.export(['mcpServers']))
    const target = harness()
    target.knownPaths.add('/target/mcp')
    await target.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: '/target/mcp', env: [{ key: 'GITHUB_TOKEN', value: 'local-token' }] }
    })
    await target.mcp.setEnabled('github', true)
    const pathMappings = [{ from: '/source/mcp', to: '/target/mcp' }]
    const preview = target.service.preview(content, { pathMappings })
    expect(preview.items[0]?.notes).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: 'transport-disabled' })]))
    const result = await target.service.import({ token: preview.token, pathMappings })
    expect(result.failed).toEqual([])
    expect(target.mcp.resolve('github')?.transport).toMatchObject({ cwd: '/target/mcp', env: { GITHUB_TOKEN: 'local-token' } })
    expect(target.mcp.list().find((server) => server.name === 'github')?.enabled).toBe(true)
  })

  it('reports a server that changes only its agents as one that will start disabled', async () => {
    const source = harness()
    await source.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['claude'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: null, env: [{ key: 'GITHUB_TOKEN', value: 'source-token' }] }
    })
    const content = JSON.stringify(source.service.export(['mcpServers']))
    const target = harness()
    await target.mcp.save({
      name: 'github', previousName: null, enabled: true, agents: ['codex'],
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], cwd: null, env: [{ key: 'GITHUB_TOKEN', value: 'local-token' }] }
    })
    await target.mcp.setEnabled('github', true)
    const preview = target.service.preview(content)
    expect(preview.items[0]?.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'transport-disabled' })]))
    const result = await target.service.import({ token: preview.token })
    expect(result.failed).toEqual([])
    expect(target.mcp.list().find((server) => server.name === 'github')?.enabled).toBe(false)
  })

  it('keeps two teams or providers that share a name under their own ids, with references whole', async () => {
    const source = harness()
    const first = await source.providers.save({
      id: null, name: 'Gateway', preset: 'custom', apiKey: 'sk-first', agents: ['claude'],
      anthropic: { baseUrl: 'https://first.example.com', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    const second = await source.providers.save({
      id: null, name: 'Gateway', preset: 'custom', apiKey: 'sk-second', agents: ['claude'],
      anthropic: { baseUrl: 'https://second.example.com', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one'
    })
    const agent = source.profiles.save({ name: 'Dev', agent: 'claude', capability: 'develop', modelProvider: second.id })
    await source.team.create({
      name: 'Team', leaderId: LEAD,
      members: [
        { id: LEAD, name: 'Lead', agent: 'claude', capability: 'readOnly', role: '', modelProvider: second.id },
        { id: DEV, profileId: agent.id, name: 'Developer', agent: 'claude', capability: 'develop', role: '', modelProvider: second.id }
      ]
    })
    await source.team.create({
      name: 'Team', leaderId: LEAD,
      members: [
        { id: LEAD, name: 'Lead', agent: 'claude', capability: 'readOnly', role: '' },
        { id: DEV, profileId: agent.id, name: 'Developer', agent: 'claude', capability: 'develop', role: '' }
      ]
    })
    const bundle = source.service.export()
    expect(bundle.modelProviders.map((provider) => provider.sourceId)).toEqual([first.id, second.id])
    expect(bundle.squads).toHaveLength(2)

    const target = harness()
    const preview = target.service.preview(JSON.stringify(bundle))
    expect(preview.items.filter((item) => item.action === 'create')).toHaveLength(preview.items.length)
    const result = await target.service.import({ token: preview.token })
    expect(result.failed).toEqual([])
    expect(target.providers.list().map((provider) => provider.id).sort()).toEqual([first.id, second.id].sort())
    expect(target.squads).toHaveLength(2)
    expect(target.profiles.list()[0]?.modelProvider).toBe(second.id)
    for (const squad of target.squads) expect(squad.members.find((member) => member.id === DEV)?.profileId).toBe(agent.id)
    expect(target.squads.filter((squad) => squad.members.every((member) => member.modelProvider === second.id))).toHaveLength(1)
  })

  it('reports only request headers this home is missing, comparing their names', async () => {
    const source = harness()
    await source.providers.save({
      id: null, name: 'Gateway', preset: 'custom', apiKey: 'sk-source', agents: ['claude'],
      anthropic: { baseUrl: 'https://gateway.example.com', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one',
      headers: { 'X-Client': 'source-value', 'X-Missing': 'source-value' }
    })
    const content = JSON.stringify(source.service.export(['modelProviders']))
    const target = harness()
    await target.providers.save({
      id: null, name: 'Gateway', preset: 'custom', apiKey: 'sk-target', agents: ['claude'],
      anthropic: { baseUrl: 'https://gateway.example.com', auth: 'api_key', env: {} }, openai: null,
      models, defaultModel: 'model-one', smallModel: 'model-one',
      headers: { 'X-Client': 'local-value', 'X-Other': 'local-value' }
    }, { id: source.providers.list()[0]!.id })
    const preview = target.service.preview(content)
    const headerNotes = preview.items[0]?.notes.filter((note) => note.code === 'credential-missing' && note.message.includes('请求头'))
    expect(headerNotes).toEqual([expect.objectContaining({ message: expect.stringContaining('1 项') })])
    const result = await target.service.import({ token: preview.token })
    const importNotes = result.notes.filter((note) => note.code === 'credential-missing' && note.message.includes('请求头需要'))
    expect(importNotes).toEqual([expect.objectContaining({ message: expect.stringContaining('1 项') })])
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
    expect(target.profiles.list()).toEqual([])
    expect(target.providers.list()).toEqual([])
    expect(target.squads).toEqual([])
  })

  it('round-trips an export larger than the old two megabyte file limit', async () => {
    const source = harness()
    source.commandStore.batch(() => {
      for (let index = 0; index < 150; index++) {
        source.commandStore.save({ name: `cmd-${index}`, description: '', prompt: 'a'.repeat(20_000), projectPath: null })
      }
    })
    const bundle = source.service.export(['chatCommands'])
    const content = JSON.stringify(bundle, null, 2)
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(2 * 1024 * 1024)

    const target = harness()
    const preview = target.service.preview(content)
    const result = await target.service.import({ token: preview.token })
    expect(result.failed).toEqual([])
    expect(result.imported).toHaveLength(150)
    expect(target.commands).toHaveLength(150)
  })

  it('reserves encoded space for the paths actually carried by the export', () => {
    const source = harness()
    const prompt = '\u0001'.repeat(20_000)
    source.commandStore.batch(() => {
      for (let index = 0; index < 140; index++) {
        source.commandStore.save({ name: `cmd-${index}`, description: '', prompt, projectPath: null })
      }
    })
    for (let index = 0; index < 500; index++) {
      const projectPaths = Array.from({ length: 4 }, (_, folder) => `/项目/${index}/${folder}`)
      source.profiles.save({ name: `agent-${index}`, agent: 'codex', projectPaths })
    }

    expect(source.service.export(['chatCommands']).chatCommands).toHaveLength(140)
    expect(() => source.service.export(['agents', 'chatCommands'])).toThrow(expect.objectContaining({ reason: 'config-transfer-too-large' }))
  })
})
