import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  ConfigTransferBundle,
  CONFIG_TRANSFER_KIND,
  CONFIG_TRANSFER_MAX_BYTES,
  CONFIG_TRANSFER_SCHEMA_VERSION,
  PROVIDER_CLAUDE_ENV,
  type AgentProfile,
  type AgentProfileFields,
  type AnthropicEndpoint,
  type ChatCommandFields,
  type ConfigTransferAction,
  type ConfigTransferAgent,
  type ConfigTransferCategory,
  type ConfigTransferChatCommand,
  type ConfigTransferConflictResolution,
  type ConfigTransferDiscussionPreset,
  type ConfigTransferImportResult,
  type ConfigTransferMcpServer,
  type ConfigTransferModelProvider,
  type ConfigTransferNote,
  type ConfigTransferPathMapping,
  type ConfigTransferPreview,
  type ConfigTransferPreviewItem,
  type ConfigTransferSquad,
  type DiscussionPreset,
  type DiscussionPresetFields,
  type McpServer,
  type ModelProvider,
  type ModelProviderInput,
  type SavedChatCommand,
  type Squad,
  type SquadFields
} from '@antumi/protocol'
import { writePrivateJson } from '@antumi/protocol/node'
import type { AgentProfileService } from './agent-profile-service'
import type { ChatCommandStore } from './chat-commands'
import type { DiscussionPresetService } from './discussion-preset-service'
import type { McpServerStore, ResolvedMcpServer } from './mcp-servers'
import type { ModelProviderStore } from './model-providers'
import { Rejection } from './rejection'
import type { SquadService } from './squad-service'

type Bundle = z.infer<typeof ConfigTransferBundle>
type AgentFields = z.output<typeof AgentProfileFields>
type SquadFieldValues = z.output<typeof SquadFields>
type PresetFieldValues = z.output<typeof DiscussionPresetFields>
type CommandFieldValues = z.output<typeof ChatCommandFields>

const TTL = 10 * 60_000
const PENDING_LIMIT = 5
const SECRET_NAME = /authorization|proxy-authorization|cookie|token|secret|passw|api[-_]?key|credential/i
const SECRET_TEXT: readonly RegExp[] = [
  /(^|\s)(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abposr]|AKIA)[-_]?[A-Za-z0-9]{12,}/,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|secret|password|passwd|pwd|client[-_]?secret)\s*[=:]\s*\S{6,}/i,
  /:\/\/[^/\s:@]+:[^/\s@]+@/
]

function looksSecret(value: string): boolean {
  return SECRET_TEXT.some((pattern) => pattern.test(value))
}

function urlCarriesSecret(value: string): boolean {
  try {
    const url = new URL(value)
    return [...url.searchParams.keys()].some((key) => SECRET_NAME.test(key))
  } catch {
    return false
  }
}

function transportCarriesSecret(server: ConfigTransferMcpServer): boolean {
  const transport = server.transport
  if (transport.type === 'stdio') {
    return [transport.command, ...transport.args, transport.cwd ?? ''].some((text) => looksSecret(text))
  }
  return looksSecret(transport.url) || urlCarriesSecret(transport.url)
}

function safeHeaders(headers: Record<string, string> | undefined, notes: ConfigTransferNote[]): Record<string, string> | undefined {
  if (!headers) return undefined
  const kept = Object.fromEntries(Object.entries(headers).filter(([name, value]) => !SECRET_NAME.test(name) && !looksSecret(value)))
  const dropped = Object.keys(headers).length - Object.keys(kept).length
  if (dropped > 0) notes.push({ code: 'secret-excluded', message: `服务商请求头里有 ${dropped} 项疑似凭据，已不写入导出文件。` })
  return kept
}

function safeEnv(env: AnthropicEndpoint['env'] | undefined, notes: ConfigTransferNote[]): AnthropicEndpoint['env'] | undefined {
  if (!env) return undefined
  const kept: AnthropicEndpoint['env'] = {}
  let dropped = 0
  for (const key of PROVIDER_CLAUDE_ENV) {
    const value = env[key]
    if (value === undefined) continue
    if (looksSecret(value)) dropped += 1
    else kept[key] = value
  }
  if (dropped > 0) notes.push({ code: 'secret-excluded', message: `服务商接口参数里有 ${dropped} 项疑似凭据，已不写入导出文件。` })
  return kept
}

function addressesOf(provider: Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'>): string {
  return JSON.stringify([provider.anthropic?.baseUrl ?? null, provider.openai?.chatUrl ?? null, provider.openai?.responsesUrl ?? null, provider.gemini?.baseUrl ?? null])
}

const Entry = z.object({ category: z.string(), targetId: z.string(), name: z.string() })
const ImportFile = z.object({ version: z.literal(1), entries: z.record(z.string(), Entry) })
type Entry = z.infer<typeof Entry>

const entryKey = (category: string, sourceId: string) => `${category}:${sourceId}`
const sameName = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase()
const detail = (text: string) => text.length > 480 ? `${text.slice(0, 477)}…` : text

// Which source entry became which target one, kept across imports so a second import of the same
// file updates what the first brought in instead of making a copy.
export class ConfigImportStore {
  private entries: Record<string, Entry> = {}
  constructor(private readonly file: string) {
    try {
      const parsed = ImportFile.safeParse(JSON.parse(readFileSync(this.file, 'utf8')))
      this.entries = parsed.success ? parsed.data.entries : {}
    } catch {
      this.entries = {}
    }
  }
  get(category: string, sourceId: string): Entry | null {
    return this.entries[entryKey(category, sourceId)] ?? null
  }
  set(category: string, sourceId: string, targetId: string, name: string): void {
    this.entries[entryKey(category, sourceId)] = { category, targetId, name }
  }
  snapshot(): string {
    return JSON.stringify(this.entries)
  }
  async flush(): Promise<void> {
    await writePrivateJson(this.file, { version: 1, entries: this.entries })
  }
}

export type ConfigTransferDeps = {
  profiles: Pick<AgentProfileService, 'list' | 'save' | 'saved' | 'groups' | 'saveGroup'>
  squads: Pick<SquadService, 'list' | 'create' | 'update'>
  presets: Pick<DiscussionPresetService, 'list' | 'save'>
  chatCommands: Pick<ChatCommandStore, 'list' | 'save'>
  providers: Pick<ModelProviderStore, 'list' | 'save'>
  mcp: Pick<McpServerStore, 'list' | 'resolve' | 'importServer'>
  registry: ConfigImportStore
  version?: string
  platform?: string
  now?: () => number
  exists?: (path: string) => boolean
}

type Match<T> = { action: ConfigTransferAction; target: T | null }
type Pending = { at: number; bundle: Bundle; signature: string }

const failure = (error: unknown) => error instanceof Rejection ? error.message : error instanceof Error ? error.message : String(error)

// Carries settings between two Antumi homes. Export projects only safe fields; preview parses and
// compares without running anything; import keeps the target's credentials and rewrites ids so one
// home's references point at this home's entries.
export class ConfigTransferService {
  private readonly pending = new Map<string, Pending>()
  constructor(private readonly deps: ConfigTransferDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private exists(path: string): boolean {
    const check = this.deps.exists ?? existsSync
    return check(path)
  }

  private prune(): void {
    for (const [token, pending] of this.pending) if (this.now() - pending.at > TTL) this.pending.delete(token)
    while (this.pending.size >= PENDING_LIMIT) this.pending.delete(this.pending.keys().next().value ?? '')
  }

  private signature(): string {
    return JSON.stringify({
      registry: this.deps.registry.snapshot(),
      agents: this.deps.profiles.list().map((profile) => [profile.id, profile.updatedAt]),
      squads: this.deps.squads.list().map((squad) => [squad.id, squad.updatedAt]),
      presets: this.deps.presets.list().map((preset) => [preset.id, preset.updatedAt]),
      chatCommands: this.deps.chatCommands.list().map((command) => [command.id, command.name, command.prompt, command.projectPath, command.pinnedAt ?? null]),
      providers: this.deps.providers.list().map((provider) => [provider.id, provider.revision, provider.updatedAt]),
      mcpServers: this.deps.mcp.list().map((server) => [server.name, server.updatedAt])
    })
  }

  export(categories?: readonly ConfigTransferCategory[]): Bundle {
    const wanted = new Set(categories ?? ['agents', 'squads', 'discussionPresets', 'chatCommands', 'modelProviders', 'mcpServers'])
    const notes: ConfigTransferNote[] = []
    const groups = new Map(this.deps.profiles.groups().map((group) => [group.id, group.name]))
    const agents = wanted.has('agents') ? this.deps.profiles.list().filter((profile) => profile.archivedAt === null).map((profile): ConfigTransferAgent => ({
      sourceId: profile.id,
      groupName: profile.groupId ? groups.get(profile.groupId) ?? null : null,
      fields: safeAgentFields(profile, notes)
    })) : []
    const squads = wanted.has('squads') ? this.deps.squads.list().filter((squad) => squad.archivedAt === null).map((squad): ConfigTransferSquad => ({ sourceId: squad.id, fields: squadFields(squad) })) : []
    const discussionPresets = wanted.has('discussionPresets') ? this.deps.presets.list().map((preset): ConfigTransferDiscussionPreset => ({ sourceId: preset.id, fields: presetFields(preset) })) : []
    const chatCommands = wanted.has('chatCommands') ? this.deps.chatCommands.list().map((command): ConfigTransferChatCommand => ({ sourceId: command.id, fields: commandFields(command) })) : []
    const modelProviders = wanted.has('modelProviders') ? this.deps.providers.list().map((provider): ConfigTransferModelProvider => ({
      sourceId: provider.id,
      name: provider.name,
      preset: provider.preset,
      anthropic: provider.anthropic ? { ...provider.anthropic, env: safeEnv(provider.anthropic.env, notes) ?? {} } : null,
      openai: provider.openai,
      gemini: provider.gemini ?? null,
      models: provider.models,
      defaultModel: provider.defaultModel,
      smallModel: provider.smallModel,
      agents: provider.agents,
      modelsFromPreset: provider.modelsFromPreset,
      headers: safeHeaders(provider.headers, notes),
      smallJobs: provider.smallJobs,
      newApiThreshold: provider.newApiThreshold
    })) : []
    const mcpServers = wanted.has('mcpServers') ? this.deps.mcp.list().flatMap((server): ConfigTransferMcpServer[] => {
      const item: ConfigTransferMcpServer = { sourceId: server.name, name: server.name, enabled: server.enabled, agents: server.agents, transport: server.transport }
      if (!transportCarriesSecret(item)) return [item]
      notes.push({ code: 'secret-excluded', message: `MCP 服务器「${server.name}」的命令或地址里疑似带凭据，整条未导出。` })
      return []
    }) : []
    // A skill reference names a repository this home installed; another home may not have it.
    const bundle = ConfigTransferBundle.parse({
      schemaVersion: CONFIG_TRANSFER_SCHEMA_VERSION,
      kind: CONFIG_TRANSFER_KIND,
      createdAt: this.now(),
      source: { ...(this.deps.version ? { appVersion: this.deps.version } : {}), ...(this.deps.platform ? { platform: this.deps.platform } : {}) },
      agents, squads, discussionPresets, chatCommands, modelProviders, mcpServers, notes
    })
    // Such a file must come back in: a file this home cannot preview is no export at all.
    if (Buffer.byteLength(JSON.stringify(bundle), 'utf8') > CONFIG_TRANSFER_MAX_BYTES) {
      throw new Rejection('config-transfer-too-large', '导出的配置超过 2 MB，请少选几个类别后再试')
    }
    return bundle
  }

  preview(content: string): ConfigTransferPreview {
    if (Buffer.byteLength(content, 'utf8') > CONFIG_TRANSFER_MAX_BYTES) throw new Rejection('config-transfer-too-large', '配置文件过大，无法导入')
    let raw: unknown
    try {
      raw = JSON.parse(content)
    } catch {
      throw new Rejection('config-transfer-invalid', '这不是有效的 Antumi 配置文件')
    }
    const parsedVersion = z.object({ schemaVersion: z.number() }).safeParse(raw)
    if (parsedVersion.success && parsedVersion.data.schemaVersion !== CONFIG_TRANSFER_SCHEMA_VERSION) throw new Rejection('config-transfer-version', '这个配置文件来自不同的 Antumi 版本，无法导入')
    const parsed = ConfigTransferBundle.safeParse(raw)
    if (!parsed.success) throw new Rejection('config-transfer-invalid', '配置文件内容不完整或已损坏')
    const bundle = this.sanitize(parsed.data)
    const items: ConfigTransferPreviewItem[] = []
    const notes: ConfigTransferNote[] = [...bundle.notes]
    for (const category of ['modelProviders', 'mcpServers', 'agents', 'squads', 'discussionPresets', 'chatCommands'] as const) {
      for (const item of this.itemsOf(bundle, category)) {
        const match = this.match(bundle, category, item.sourceId, item.name)
        items.push({ category, sourceId: item.sourceId, name: item.name, action: match.action, targetId: match.targetId, notes: this.actionNotes(bundle, category, item, match) })
      }
    }
    const paths = this.pathsOf(bundle)
    for (const path of paths) if (!path.exists) notes.push({ code: 'path-missing', message: `这台电脑上没有 ${path.path}，导入时可以重新选择。` })
    this.prune()
    const token = randomUUID()
    this.pending.set(token, { at: this.now(), bundle, signature: this.signature() })
    return {
      token, schemaVersion: bundle.schemaVersion, createdAt: bundle.createdAt, source: bundle.source,
      items, paths, notes: notes.slice(0, 500)
    }
  }

  async import(request: { token: string; conflicts?: ConfigTransferConflictResolution[]; pathMappings?: ConfigTransferPathMapping[] }): Promise<ConfigTransferImportResult> {
    const pending = this.pending.get(request.token)
    if (!pending) throw new Rejection('config-transfer-preview-gone', '预览已过期，请重新选择配置文件')
    this.pending.delete(request.token)
    if (this.now() - pending.at > TTL) throw new Rejection('config-transfer-preview-gone', '预览已过期，请重新选择配置文件')
    if (pending.signature !== this.signature()) throw new Rejection('config-transfer-preview-stale', '本机配置在预览后改过了，请重新预览再导入')
    const bundle = pending.bundle
    const choices = new Map((request.conflicts ?? []).map((entry) => [entryKey(entry.category, entry.sourceId), entry.choice]))
    const mappings = new Map((request.pathMappings ?? []).map((entry) => [entry.from, entry.to]))
    const result: ConfigTransferImportResult = { imported: [], skipped: [], failed: [], notes: [...bundle.notes] }
    const note = (code: ConfigTransferNote['code'], message: string) => { if (result.notes.length < 500) result.notes.push({ code, message }) }
    const move = (path: string): string | null => mappings.get(path) ?? (this.exists(path) ? path : null)
    const providerMap = new Map<string, string>()
    const mcpMap = new Map<string, string>()
    const agentMap = new Map<string, string>()
    const squadMap = new Map<string, string>()

    for (const provider of bundle.modelProviders) {
      const match = this.providerMatch(provider)
      const choice = choices.get(entryKey('modelProviders', provider.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, reason: 'conflict-kept' })
        if (match.target) { providerMap.set(provider.sourceId, match.target.id); this.deps.registry.set('modelProviders', provider.sourceId, match.target.id, match.target.name) }
        continue
      }
      try {
        const saved = await this.deps.providers.save(providerInput(provider, match.target?.id ?? null), { allowMissingKey: true })
        providerMap.set(provider.sourceId, saved.id)
        this.deps.registry.set('modelProviders', provider.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'modelProviders', sourceId: provider.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
        if (!saved.hasKey) note('credential-missing', `服务商「${saved.name}」需要在这台电脑上重新填写 API Key。`)
        else if (match.target && addressesOf(match.target) !== addressesOf(provider)) note('credential-missing', `服务商「${saved.name}」的地址变了，需要重新填写 API Key。`)
        else if (match.target) note('credential-preserved', `服务商「${saved.name}」沿用这台电脑上已保存的 API Key。`)
      } catch (error) {
        result.failed.push({ category: 'modelProviders', sourceId: provider.sourceId, error: failure(error) })
      }
    }

    for (const server of bundle.mcpServers) {
      const match = this.mcpMatch(server)
      const choice = choices.get(entryKey('mcpServers', server.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, reason: 'conflict-kept' })
        if (match.target) { mcpMap.set(server.sourceId, match.target.name); this.deps.registry.set('mcpServers', server.sourceId, match.target.name, match.target.name) }
        continue
      }
      try {
        const targetName = match.target?.name ?? server.name
        const transport = server.transport.type === 'stdio'
          ? { ...server.transport, cwd: server.transport.cwd === null ? null : move(server.transport.cwd) }
          : server.transport
        if (server.transport.type === 'stdio' && server.transport.cwd !== null && transport.type === 'stdio' && transport.cwd === null) {
          note('path-missing', `MCP 服务器「${server.name}」的工作目录没有映射，已改为不指定。`)
        }
        const saved: { server: McpServer; missing: string[] } = await this.deps.mcp.importServer({ name: targetName, enabled: server.enabled, agents: server.agents, transport })
        mcpMap.set(server.sourceId, saved.server.name)
        this.deps.registry.set('mcpServers', server.sourceId, saved.server.name, saved.server.name)
        result.imported.push({ category: 'mcpServers', sourceId: server.sourceId, targetId: saved.server.name, action: match.target ? 'updated' : 'created' })
        if (saved.missing.length) note('credential-missing', `MCP 服务器「${saved.server.name}」缺少 ${saved.missing.join('、')}，已先停用，请补上后再启用。`)
        else if (match.target) note('credential-preserved', `MCP 服务器「${saved.server.name}」沿用这台电脑上已保存的环境变量或请求头。`)
      } catch (error) {
        result.failed.push({ category: 'mcpServers', sourceId: server.sourceId, error: failure(error) })
      }
    }

    const createdAgents: Array<{ source: ConfigTransferAgent; targetId: string; fields: AgentFields }> = []
    for (const agent of bundle.agents) {
      const match = this.agentMatch(agent)
      const choice = choices.get(entryKey('agents', agent.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'agents', sourceId: agent.sourceId, reason: 'conflict-kept' })
        if (match.target) { agentMap.set(agent.sourceId, match.target.id); this.deps.registry.set('agents', agent.sourceId, match.target.id, match.target.name) }
        continue
      }
      const targetId = match.target?.id ?? null
      const groupId = targetId ? null : this.groupId(agent.groupName)
      const fields = this.agentFields(agent, providerMap, mcpMap, move, note, true)
      try {
        const saved = this.deps.profiles.save(fields, targetId ?? undefined, groupId)
        agentMap.set(agent.sourceId, saved.id)
        this.deps.registry.set('agents', agent.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'agents', sourceId: agent.sourceId, targetId: saved.id, action: targetId ? 'updated' : 'created' })
        createdAgents.push({ source: agent, targetId: saved.id, fields })
      } catch (error) {
        result.failed.push({ category: 'agents', sourceId: agent.sourceId, error: failure(error) })
      }
    }

    for (const squad of bundle.squads) {
      const match = this.squadMatch(squad)
      const choice = choices.get(entryKey('squads', squad.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'squads', sourceId: squad.sourceId, reason: 'conflict-kept' })
        if (match.target) { squadMap.set(squad.sourceId, match.target.id); this.deps.registry.set('squads', squad.sourceId, match.target.id, match.target.name) }
        continue
      }
      try {
        const fields = this.squadFields(squad, agentMap, providerMap, note, match.target)
        const saved = match.target ? await this.deps.squads.update(match.target.id, fields) : await this.deps.squads.create(fields)
        squadMap.set(squad.sourceId, saved.id)
        this.deps.registry.set('squads', squad.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'squads', sourceId: squad.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
      } catch (error) {
        result.failed.push({ category: 'squads', sourceId: squad.sourceId, error: failure(error) })
      }
    }

    // Now that every team exists, the agents' callables can name them; agents were saved with
    // their callables empty so neither side waits on the other.
    for (const { source, targetId, fields } of createdAgents) {
      const callableProfiles = remapProfiles(source.fields.callableProfiles ?? [], agentMap, targetId, note)
      const callableSquads = remapSquads(source.fields.callableSquads ?? [], squadMap, note)
      if (!(source.fields.callableProfiles?.length || source.fields.callableSquads?.length)) continue
      try {
        this.deps.profiles.save({ ...fields, callableProfiles: callableProfiles.ids, callableSquads: callableSquads.ids }, targetId)
      } catch (error) {
        result.failed.push({ category: 'agents', sourceId: source.sourceId, error: failure(error) })
      }
    }

    for (const preset of bundle.discussionPresets) {
      const match = this.presetMatch(preset)
      const choice = choices.get(entryKey('discussionPresets', preset.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'discussionPresets', sourceId: preset.sourceId, reason: 'conflict-kept' })
        if (match.target) this.deps.registry.set('discussionPresets', preset.sourceId, match.target.id, match.target.name)
        continue
      }
      try {
        const fields = this.presetFields(preset, agentMap, providerMap, note)
        const saved: DiscussionPreset = this.deps.presets.save(fields, match.target?.id)
        this.deps.registry.set('discussionPresets', preset.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'discussionPresets', sourceId: preset.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
      } catch (error) {
        result.failed.push({ category: 'discussionPresets', sourceId: preset.sourceId, error: failure(error) })
      }
    }

    for (const command of bundle.chatCommands) {
      const match = this.commandMatch(command)
      const choice = choices.get(entryKey('chatCommands', command.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, reason: 'conflict-kept' })
        if (match.target) this.deps.registry.set('chatCommands', command.sourceId, match.target.id, match.target.name)
        continue
      }
      const projectPath = command.fields.projectPath === null ? null : move(command.fields.projectPath)
      if (command.fields.projectPath !== null && projectPath === null) note('path-missing', `聊天命令 /${command.fields.name} 的项目目录没有映射，已改为在所有会话可用。`)
      try {
        const fields: CommandFieldValues & { id?: string } = { ...command.fields, projectPath, ...(match.target ? { id: match.target.id } : {}) }
        const saved: SavedChatCommand = this.deps.chatCommands.save(fields)
        this.deps.registry.set('chatCommands', command.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'chatCommands', sourceId: command.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
      } catch (error) {
        result.failed.push({ category: 'chatCommands', sourceId: command.sourceId, error: failure(error) })
      }
    }

    await this.deps.registry.flush()
    return result
  }

  // Re-checked on the importing side too: a hand-edited file is treated as untrusted.
  private sanitize(bundle: Bundle): Bundle {
    const notes = [...bundle.notes]
    const modelProviders = bundle.modelProviders.flatMap((provider): ConfigTransferModelProvider[] => {
      if (Object.entries(provider.headers ?? {}).some(([name, value]) => SECRET_NAME.test(name) || looksSecret(value))) {
        notes.push({ code: 'secret-excluded', message: `服务商「${provider.name}」的请求头里有疑似凭据，已忽略这些请求头。` })
      }
      const headers = provider.headers ? safeHeaders(provider.headers, notes) : undefined
      const env = provider.anthropic ? safeEnv(provider.anthropic.env, notes) : undefined
      return [{ ...provider, ...(provider.anthropic ? { anthropic: { ...provider.anthropic, env: env ?? {} } } : {}), headers }]
    })
    const mcpServers = bundle.mcpServers.flatMap((server): ConfigTransferMcpServer[] => {
      if (!transportCarriesSecret(server)) return [server]
      notes.push({ code: 'secret-excluded', message: `MCP 服务器「${server.name}」的命令或地址里疑似带凭据，已跳过。` })
      return []
    })
    return { ...bundle, modelProviders, mcpServers, notes: notes.slice(0, 500) }
  }

  private itemsOf(bundle: Bundle, category: ConfigTransferCategory): Array<{ sourceId: string; name: string }> {
    if (category === 'agents') return bundle.agents.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'squads') return bundle.squads.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'discussionPresets') return bundle.discussionPresets.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'chatCommands') return bundle.chatCommands.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'modelProviders') return bundle.modelProviders.map((item) => ({ sourceId: item.sourceId, name: item.name }))
    return bundle.mcpServers.map((item) => ({ sourceId: item.sourceId, name: item.name }))
  }

  private match(bundle: Bundle, category: ConfigTransferCategory, sourceId: string, name: string): { action: ConfigTransferAction; targetId: string | null } {
    const match = this.matches(category, sourceId, name)
    return { action: match.action, targetId: match.target?.id ?? match.target?.name ?? null }
  }

  private matches(category: ConfigTransferCategory, sourceId: string, name: string): { action: ConfigTransferAction; target?: { id: string; name: string } } {
    const entry = this.deps.registry.get(category, sourceId)
    if (entry) {
      const found = this.find(category, entry.targetId)
      if (found) return { action: 'update', target: found }
    }
    const found = this.findByName(category, name)
    return found ? { action: 'conflict', target: found } : { action: 'create' }
  }

  private find(category: ConfigTransferCategory, id: string): { id: string; name: string } | null {
    if (category === 'agents') return this.deps.profiles.saved(id)
    if (category === 'squads') return this.deps.squads.list().find((squad) => squad.id === id) ?? null
    if (category === 'discussionPresets') return this.deps.presets.list().find((preset) => preset.id === id) ?? null
    if (category === 'chatCommands') return this.deps.chatCommands.list().find((command) => command.id === id) ?? null
    if (category === 'modelProviders') return this.deps.providers.list().find((provider) => provider.id === id) ?? null
    const server = this.deps.mcp.list().find((each) => each.name === id)
    return server ? { id: server.name, name: server.name } : null
  }

  private findByName(category: ConfigTransferCategory, name: string): { id: string; name: string } | null {
    const named = <T extends { name: string }>(items: readonly T[]) => items.find((item) => sameName(item.name, name)) ?? null
    if (category === 'agents') return named(this.deps.profiles.list())
    if (category === 'squads') return named(this.deps.squads.list())
    if (category === 'discussionPresets') return named(this.deps.presets.list())
    if (category === 'chatCommands') return named(this.deps.chatCommands.list())
    if (category === 'modelProviders') return named(this.deps.providers.list())
    const server = this.deps.mcp.list().find((item) => sameName(item.name, name))
    return server ? { id: server.name, name: server.name } : null
  }

  private agentMatch(agent: ConfigTransferAgent): Match<AgentProfile> {
    const entry = this.deps.registry.get('agents', agent.sourceId)
    const mapped = entry ? this.deps.profiles.saved(entry.targetId) : null
    if (mapped) return { action: 'update', target: mapped }
    const natural = this.deps.profiles.list().find((profile) => sameName(profile.name, agent.fields.name)) ?? null
    return natural ? { action: 'conflict', target: natural } : { action: 'create', target: null }
  }

  private squadMatch(squad: ConfigTransferSquad): Match<Squad> {
    const entry = this.deps.registry.get('squads', squad.sourceId)
    const mapped = entry ? this.deps.squads.list().find((each) => each.id === entry.targetId) ?? null : null
    if (mapped) return { action: 'update', target: mapped }
    const natural = this.deps.squads.list().find((each) => sameName(each.name, squad.fields.name)) ?? null
    return natural ? { action: 'conflict', target: natural } : { action: 'create', target: null }
  }

  private presetMatch(preset: ConfigTransferDiscussionPreset): Match<DiscussionPreset> {
    const entry = this.deps.registry.get('discussionPresets', preset.sourceId)
    const mapped = entry ? this.deps.presets.list().find((each) => each.id === entry.targetId) ?? null : null
    if (mapped) return { action: 'update', target: mapped }
    const natural = this.deps.presets.list().find((each) => sameName(each.name, preset.fields.name)) ?? null
    return natural ? { action: 'conflict', target: natural } : { action: 'create', target: null }
  }

  private commandMatch(command: ConfigTransferChatCommand): Match<SavedChatCommand> {
    const entry = this.deps.registry.get('chatCommands', command.sourceId)
    const mapped = entry ? this.deps.chatCommands.list().find((each) => each.id === entry.targetId) ?? null : null
    if (mapped) return { action: 'update', target: mapped }
    const natural = this.deps.chatCommands.list().find((each) => sameName(each.name, command.fields.name)) ?? null
    return natural ? { action: 'conflict', target: natural } : { action: 'create', target: null }
  }

  private providerMatch(provider: ConfigTransferModelProvider): Match<ModelProvider> {
    const entry = this.deps.registry.get('modelProviders', provider.sourceId)
    const mapped = entry ? this.deps.providers.list().find((each) => each.id === entry.targetId) ?? null : null
    if (mapped) return { action: 'update', target: mapped }
    const natural = this.deps.providers.list().find((each) => sameName(each.name, provider.name)) ?? null
    return natural ? { action: 'conflict', target: natural } : { action: 'create', target: null }
  }

  private mcpMatch(server: ConfigTransferMcpServer): Match<McpServer> {
    const entry = this.deps.registry.get('mcpServers', server.sourceId)
    const mapped = entry ? this.deps.mcp.list().find((each) => each.name === entry.targetId) ?? null : null
    if (mapped) return { action: 'update', target: mapped }
    const natural = this.deps.mcp.list().find((each) => each.name === server.name) ?? null
    return natural ? { action: 'conflict', target: natural } : { action: 'create', target: null }
  }

  private actionNotes(bundle: Bundle, category: ConfigTransferCategory, item: { sourceId: string; name: string }, match: { action: ConfigTransferAction; targetId: string | null }): ConfigTransferNote[] {
    const notes: ConfigTransferNote[] = []
    if (match.action === 'update') notes.push({ code: 'conflict', message: '会更新这台电脑上已有的条目。' })
    if (match.action === 'conflict') notes.push({ code: 'conflict', message: '这台电脑上已有同名条目，可选择保留本机或导入覆盖。' })
    if (category === 'modelProviders') {
      const provider = bundle.modelProviders.find((entry) => entry.sourceId === item.sourceId)
      const target = match.targetId ? this.deps.providers.list().find((entry) => entry.id === match.targetId) : null
      if (provider) {
        const addresses = [provider.anthropic?.baseUrl, provider.openai?.chatUrl, provider.openai?.responsesUrl, provider.gemini?.baseUrl].filter((value): value is string => Boolean(value))
        if (addresses.length) notes.push({ code: 'detail', message: detail(`接口地址：${addresses.join('、')}`) })
      }
      if (provider && target?.hasKey && addressesOf(target) === addressesOf(provider)) notes.push({ code: 'credential-preserved', message: '沿用这台电脑上已保存的 API Key。' })
      else notes.push({ code: 'credential-missing', message: 'API Key 不会随配置文件过来，导入后要在这台电脑上填写。' })
    }
    if (category === 'mcpServers') {
      const server = bundle.mcpServers.find((entry) => entry.sourceId === item.sourceId)
      if (!server) return notes
      const keys = server.transport.type === 'stdio' ? server.transport.envKeys : server.transport.headerKeys
      notes.push({ code: 'detail', message: detail(server.transport.type === 'stdio' ? `命令：${[server.transport.command, ...server.transport.args].join(' ')}` : `地址：${server.transport.url}`) })
      const target = match.targetId ? this.deps.mcp.list().find((entry) => entry.name === match.targetId) : null
      const kept = target ? this.deps.mcp.resolve(target.name) : null
      if (keys.length && target && kept && keys.every((key) => keyPresent(kept, key))) notes.push({ code: 'credential-preserved', message: '沿用这台电脑上已保存的环境变量或请求头。' })
      else if (keys.length) notes.push({ code: 'credential-missing', message: '环境变量或请求头的值不会随配置文件过来，导入后会先停用，补上再启用。' })
    }
    if (category === 'agents') {
      const agent = bundle.agents.find((entry) => entry.sourceId === item.sourceId)
      if (!agent) return notes
      if (agent.fields.skills?.length) notes.push({ code: 'unsupported', message: '技能引用不会随智能体导入，需要在这台电脑上重新选择。' })
      const referenced = [
        ...(agent.fields.modelProvider ? [agent.fields.modelProvider] : []),
        ...(agent.fields.callableProfiles ?? []),
        ...(agent.fields.callableSquads ?? []),
        ...(agent.fields.mcpServers ?? [])
      ]
      if (referenced.length) notes.push({ code: 'dependency-missing', message: '导入时会检查它引用的服务商、智能体、团队和 MCP；缺失的引用会去掉。' })
      if (agent.fields.projectPaths?.length) notes.push({ code: 'path-missing', message: '它常用的项目目录可能需要在这台电脑上重新选择。' })
    }
    if (category === 'squads' || category === 'discussionPresets') notes.push({ code: 'dependency-missing', message: '成员的智能体和服务商会对应到本机的条目；找不到的会留空。' })
    if (category === 'chatCommands') notes.push({ code: 'path-missing', message: '若命令只在一个项目里出现，可在这台电脑上重新选择项目。' })
    return notes
  }

  private pathsOf(bundle: Bundle): ConfigTransferPreview['paths'] {
    const paths: ConfigTransferPreview['paths'] = []
    const add = (path: string, kind: 'project' | 'working-directory', category: ConfigTransferCategory, sourceId: string, ownerName: string) => {
      if (paths.some((entry) => entry.path === path && entry.category === category && entry.sourceId === sourceId)) return
      paths.push({ path, kind, category, sourceId, ownerName, exists: this.exists(path) })
    }
    for (const agent of bundle.agents) for (const path of agent.fields.projectPaths ?? []) add(path, 'project', 'agents', agent.sourceId, agent.fields.name)
    for (const command of bundle.chatCommands) if (command.fields.projectPath) add(command.fields.projectPath, 'project', 'chatCommands', command.sourceId, command.fields.name)
    for (const server of bundle.mcpServers) if (server.transport.type === 'stdio' && server.transport.cwd) add(server.transport.cwd, 'working-directory', 'mcpServers', server.sourceId, server.name)
    return paths
  }

  private groupId(name: string | null): string | null {
    if (!name) return null
    const existing = this.deps.profiles.groups().find((group) => group.name.trim().toLowerCase() === name.trim().toLowerCase())
    return existing?.id ?? this.deps.profiles.saveGroup(name).id
  }

  private agentFields(agent: ConfigTransferAgent, providers: Map<string, string>, mcp: Map<string, string>, move: (path: string) => string | null, note: (code: ConfigTransferNote['code'], message: string) => void, firstPass: boolean): AgentFields {
    const fields = { ...agent.fields }
    if (fields.modelProvider) {
      const mapped = providers.get(fields.modelProvider)
      if (mapped) fields.modelProvider = mapped
      else { fields.modelProvider = null; note('dependency-missing', `智能体「${fields.name}」的服务商没有对应条目，已改为自带账号。`) }
    }
    if (fields.mcpServers?.length) {
      const available = new Set(this.deps.mcp.list().map((server) => server.name))
      const kept = fields.mcpServers.flatMap((name) => { const target = mcp.get(name) ?? (available.has(name) ? name : null); return target ? [target] : [] })
      if (kept.length !== fields.mcpServers.length) note('dependency-missing', `智能体「${fields.name}」引用的部分 MCP 没有对应条目，已去掉。`)
      fields.mcpServers = kept
    }
    if (fields.projectPaths?.length) {
      const kept = fields.projectPaths.flatMap((path) => { const target = move(path); return target ? [target] : [] })
      if (kept.length !== fields.projectPaths.length) note('path-missing', `智能体「${fields.name}」的部分项目目录没有映射，已去掉。`)
      fields.projectPaths = kept
    }
    if (fields.skills?.length) {
      note('unsupported', `智能体「${fields.name}」的技能引用没有导入，请在这台电脑上重新选择。`)
      fields.skills = null
    }
    if (firstPass) {
      fields.callableProfiles = []
      fields.callableSquads = []
    }
    return fields
  }

  private squadFields(squad: ConfigTransferSquad, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void, previous: Squad | null): SquadFieldValues {
    // A second import keeps the member ids this home already gave, so a run in progress still names them.
    const ids = new Map(squad.fields.members.map((member, index) => [member.id, previous?.members[index]?.id ?? randomUUID()]))
    const members = squad.fields.members.map((member) => {
      const profileId = member.profileId ? agents.get(member.profileId) ?? null : null
      if (member.profileId && !profileId) note('dependency-missing', `团队「${squad.fields.name}」的成员「${member.name}」没有对应智能体，已改为独立成员。`)
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', `团队成员「${member.name}」的服务商没有对应条目，已改为自带账号。`)
      return { ...member, id: ids.get(member.id) ?? randomUUID(), profileId, ...(modelProvider ? { modelProvider } : { modelProvider: undefined }) }
    })
    return { ...squad.fields, members, leaderId: ids.get(squad.fields.leaderId) ?? members[0]?.id ?? squad.fields.leaderId }
  }

  private presetFields(preset: ConfigTransferDiscussionPreset, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void): PresetFieldValues {
    const members = preset.fields.members.map((member) => {
      const profileId = member.profileId ? agents.get(member.profileId) : undefined
      if (member.profileId && !profileId) note('dependency-missing', `群聊配置「${preset.fields.name}」的成员没有对应智能体，已改为独立成员。`)
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', `群聊配置「${preset.fields.name}」的成员服务商没有对应条目，已改为自带账号。`)
      return { ...member, ...(profileId ? { profileId } : { profileId: undefined }), ...(modelProvider ? { modelProvider } : { modelProvider: undefined }) }
    })
    return { ...preset.fields, members }
  }
}

function keyPresent(server: ResolvedMcpServer, key: string): boolean {
  return server.transport.type === 'stdio' ? server.transport.env[key] !== undefined : server.transport.headers[key] !== undefined
}

function safeAgentFields(profile: AgentProfile, notes: ConfigTransferNote[]): AgentFields {
  const fields: AgentFields = {
    name: profile.name,
    description: profile.description,
    instructions: profile.instructions,
    agent: profile.agent,
    model: profile.model,
    effort: profile.effort,
    modelProvider: profile.modelProvider,
    capability: profile.capability,
    delegationMode: profile.delegationMode,
    skills: profile.skills,
    mcpServers: profile.mcpServers,
    callableProfiles: profile.callableProfiles,
    callableSquads: profile.callableSquads,
    audience: profile.audience,
    permissions: profile.permissions,
    projectPaths: profile.projectPaths,
    coordinator: profile.coordinator,
    avatar: profile.avatar,
    inheritCodingRules: profile.inheritCodingRules
  }
  if (looksSecret(profile.instructions)) notes.push({ code: 'secret-excluded', message: `智能体「${profile.name}」的说明里疑似有凭据，导出前请检查。` })
  return fields
}

function squadFields(squad: Squad): SquadFieldValues {
  return {
    name: squad.name,
    description: squad.description,
    instructions: squad.instructions,
    leaderId: squad.leaderId,
    members: squad.members.map(({ profile, ...member }) => member)
  }
}

function presetFields(preset: DiscussionPreset): PresetFieldValues {
  return {
    name: preset.name,
    description: preset.description,
    chair: preset.chair,
    format: preset.format,
    maxRounds: preset.maxRounds,
    anonymous: preset.anonymous,
    requirements: preset.requirements,
    members: preset.members.map((member) => ({ ...member }))
  }
}

function commandFields(command: SavedChatCommand): CommandFieldValues {
  return { name: command.name, description: command.description, prompt: command.prompt, projectPath: command.projectPath }
}

function providerInput(provider: ConfigTransferModelProvider, id: string | null): ModelProviderInput {
  return {
    id,
    name: provider.name,
    preset: provider.preset,
    anthropic: provider.anthropic,
    openai: provider.openai,
    gemini: provider.gemini,
    models: provider.models,
    defaultModel: provider.defaultModel,
    smallModel: provider.smallModel,
    agents: provider.agents,
    apiKey: null,
    headers: provider.headers,
    smallJobs: provider.smallJobs,
    newApiThreshold: provider.newApiThreshold
  }
}

function remapProfiles(ids: readonly string[], agents: Map<string, string>, self: string, note: (code: ConfigTransferNote['code'], message: string) => void): { ids: string[]; changed: boolean } {
  const out: string[] = []
  for (const id of ids) {
    const target = agents.get(id)
    if (!target || target === self) { note('dependency-missing', '部分可调用的智能体没有对应条目，已去掉。'); continue }
    out.push(target)
  }
  return { ids: out, changed: out.length !== ids.length }
}

function remapSquads(ids: readonly string[], squads: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void): { ids: string[]; changed: boolean } {
  const out: string[] = []
  for (const id of ids) {
    const target = squads.get(id)
    if (!target) { note('dependency-missing', '部分可调用的团队没有导入，已去掉。'); continue }
    out.push(target)
  }
  return { ids: out, changed: out.length !== ids.length }
}
