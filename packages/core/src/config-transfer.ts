import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'
import {
  AgentProfileFields,
  ChatCommandFields,
  ConfigTransferBundle,
  ConfigTransferChatCommand,
  ConfigTransferDiscussionPreset,
  ConfigTransferMcpServer,
  ConfigTransferModelProvider,
  ConfigTransferSquad,
  CONFIG_TRANSFER_KIND,
  CONFIG_TRANSFER_MAX_BYTES,
  CONFIG_TRANSFER_SCHEMA_VERSION,
  DiscussionPresetFields,
  PROVIDER_CLAUDE_ENV,
  SquadFields,
  type AgentProfile,
  type AnthropicEndpoint,
  type ConfigTransferAction,
  type ConfigTransferAgent,
  type ConfigTransferAgentFields,
  type ConfigTransferCategory,
  type ConfigTransferConflictResolution,
  type ConfigTransferDiscussionPresetFields,
  type ConfigTransferImportResult,
  type ConfigTransferNote,
  type ConfigTransferPathMapping,
  type ConfigTransferPreview,
  type ConfigTransferPreviewItem,
  type ConfigTransferSquadFields,
  type DiscussionPreset,
  type McpServer,
  type ModelProvider,
  type ModelProviderInput,
  type SavedChatCommand,
  type Squad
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
type AgentFields = z.input<typeof AgentProfileFields>
type SquadFieldValues = z.input<typeof SquadFields>
type PresetFieldValues = z.input<typeof DiscussionPresetFields>
type CommandFieldValues = z.input<typeof ChatCommandFields>
type TransferAgentFields = ConfigTransferAgentFields
type TransferSquadFields = ConfigTransferSquadFields
type TransferPresetFields = ConfigTransferDiscussionPresetFields

const TTL = 10 * 60_000
const PENDING_LIMIT = 5
const SECRET_NAME = /authorization|proxy-authorization|cookie|token|secret|passw|api[-_]?key|credential/i
const SECRET_TEXT: readonly RegExp[] = [
  /(^|\s)(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abposr]|AKIA|ASIA)[-_]?[A-Za-z0-9]{12,}/,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|secret|password|passwd|pwd|client[-_]?secret)\s*[=:]\s*\S{6,}/i,
  /:\/\/[^/\s:@]+:[^/\s@]+@/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // A run long and mixed enough to be a key or a hash, not prose.
  /\b(?=[A-Za-z0-9+/_-]*[A-Za-z])(?=[A-Za-z0-9+/_-]*\d)[A-Za-z0-9+/_-]{40,}={0,2}\b/
]
// Values a provider's own environment keys may take: their tuning, not an opaque credential.
const PROVIDER_ENV_VALUE: Readonly<Record<(typeof PROVIDER_CLAUDE_ENV)[number], RegExp>> = {
  API_TIMEOUT_MS: /^\d{1,9}$/,
  ENABLE_TOOL_SEARCH: /^(?:true|false|1|0)$/i,
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: /^\d{1,9}$/,
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: /^\d{1,9}$/
}

function looksSecret(value: string): boolean {
  return SECRET_TEXT.some((pattern) => pattern.test(value))
}

function urlCarriesSecret(value: string): boolean {
  try {
    const url = new URL(value)
    return Boolean(url.username || url.password) || [...url.searchParams.keys()].some((key) => SECRET_NAME.test(key))
  } catch {
    return false
  }
}

// Free text can carry anything, so it travels only when nothing in it reads as a credential. Left
// out, an import keeps what this home already has, and a new entry asks for it to be filled in.
function carriedText(value: string | undefined): { value?: string; secret: boolean } {
  const text = value?.trim() ?? ''
  if (!text) return { secret: false }
  if (looksSecret(text) || [...text.matchAll(/https?:\/\/[^\s"'<>]+/gi)].some((match) => urlCarriesSecret(match[0]))) return { secret: true }
  return { value: text, secret: false }
}

type TransportProblem = 'secret' | 'unsafe' | null

// Only a plain http(s) URL without credentials, query or fragment; a file or another scheme is not
// something this home can reach. A stdio command, its arguments or folder may not carry a secret.
function transportProblem(transport: ConfigTransferMcpServer['transport']): TransportProblem {
  if (transport.type === 'stdio') return [transport.command, ...transport.args, transport.cwd ?? ''].some((text) => looksSecret(text)) ? 'secret' : null
  if (looksSecret(transport.url)) return 'secret'
  let url: URL
  try {
    url = new URL(transport.url)
  } catch {
    return 'unsafe'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'unsafe'
  if (url.username || url.password) return 'secret'
  if (url.search || url.hash) return 'unsafe'
  return null
}

function safeProviderEnv(env: AnthropicEndpoint['env'] | undefined, notes: ConfigTransferNote[]): AnthropicEndpoint['env'] {
  const kept: AnthropicEndpoint['env'] = {}
  if (!env) return kept
  let dropped = 0
  for (const key of PROVIDER_CLAUDE_ENV) {
    const value = env[key]
    if (value === undefined) continue
    if (PROVIDER_ENV_VALUE[key].test(value)) kept[key] = value
    else dropped += 1
  }
  if (dropped > 0) notes.push({ code: 'secret-excluded', message: `服务商接口参数里有 ${dropped} 项不是它该有的取值，已不写入导出文件。` })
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
  isDirectory?: (path: string) => boolean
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

  // A project folder or a server's working directory is only usable here when it is a folder.
  private isDirectory(path: string): boolean {
    const check = this.deps.isDirectory
    if (check) return check(path)
    try {
      return statSync(path).isDirectory()
    } catch {
      return false
    }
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
    const agents = wanted.has('agents') ? this.deps.profiles.list().filter((profile) => profile.archivedAt === null).map((profile): ConfigTransferAgent => {
      const groupName = profile.groupId ? groups.get(profile.groupId) ?? null : null
      const safeGroup = groupName && looksSecret(groupName) ? null : groupName
      if (groupName && !safeGroup) notes.push({ code: 'secret-excluded', message: `智能体「${profile.name}」的分组名疑似包含凭据，未写入导出文件。` })
      return { sourceId: profile.id, groupName: safeGroup, fields: safeAgentFields(profile, notes) }
    }) : []
    const squads = wanted.has('squads') ? this.deps.squads.list().filter((squad) => squad.archivedAt === null).map((squad): ConfigTransferSquad => ({ sourceId: squad.id, fields: safeSquadFields(squad, notes) })) : []
    const discussionPresets = wanted.has('discussionPresets') ? this.deps.presets.list().map((preset): ConfigTransferDiscussionPreset => ({ sourceId: preset.id, fields: safePresetFields(preset, notes) })) : []
    const chatCommands = wanted.has('chatCommands') ? this.deps.chatCommands.list().flatMap((command): ConfigTransferChatCommand[] => {
      const fields = safeCommandFields(command, notes)
      return fields ? [{ sourceId: command.id, fields }] : []
    }) : []
    const modelProviders = wanted.has('modelProviders') ? this.deps.providers.list().map((provider): ConfigTransferModelProvider => ({
      sourceId: provider.id,
      name: provider.name,
      preset: provider.preset,
      anthropic: provider.anthropic ? { baseUrl: provider.anthropic.baseUrl, auth: provider.anthropic.auth, env: safeProviderEnv(provider.anthropic.env, notes) } : null,
      openai: provider.openai,
      gemini: provider.gemini ?? null,
      models: provider.models,
      defaultModel: provider.defaultModel,
      smallModel: provider.smallModel,
      agents: provider.agents,
      modelsFromPreset: provider.modelsFromPreset,
      // Values are opaque; only the names tell the other home what it has to fill in.
      headerKeys: Object.keys(provider.headers ?? {}),
      smallJobs: provider.smallJobs,
      newApiThreshold: provider.newApiThreshold
    })) : []
    const mcpServers = wanted.has('mcpServers') ? this.deps.mcp.list().flatMap((server): ConfigTransferMcpServer[] => {
      const problem = transportProblem(server.transport)
      if (!problem) return [{ sourceId: server.name, name: server.name, enabled: server.enabled, agents: server.agents, transport: server.transport }]
      notes.push({ code: problem === 'secret' ? 'secret-excluded' : 'unsupported', message: problem === 'secret' ? `MCP 服务器「${server.name}」的命令或地址里疑似带凭据，整条未导出。` : `MCP 服务器「${server.name}」的地址不是可迁移的 http(s) 地址，整条未导出。` })
      return []
    }) : []
    // A skill reference names a repository this home installed; another home may not have it.
    const bundle = ConfigTransferBundle.parse({
      schemaVersion: CONFIG_TRANSFER_SCHEMA_VERSION,
      kind: CONFIG_TRANSFER_KIND,
      createdAt: this.now(),
      source: { ...(this.deps.version ? { appVersion: this.deps.version } : {}), ...(this.deps.platform ? { platform: this.deps.platform } : {}) },
      agents, squads, discussionPresets, chatCommands, modelProviders, mcpServers, notes: notes.slice(0, 500)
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
    if (this.now() - pending.at > TTL) { this.pending.delete(request.token); throw new Rejection('config-transfer-preview-gone', '预览已过期，请重新选择配置文件') }
    if (pending.signature !== this.signature()) { this.pending.delete(request.token); throw new Rejection('config-transfer-preview-stale', '本机配置在预览后改过了，请重新预览再导入') }
    const bundle = pending.bundle
    const mappings = new Map((request.pathMappings ?? []).map((entry) => [entry.from, entry.to]))
    // Checked again here, not only when the preview was made: a folder may have gone, and a mapping
    // may be typed by hand. Nothing is written while one is unusable; the preview stays for another try.
    const knownPaths = new Set(this.pathsOf(bundle).map((entry) => entry.path))
    for (const [from, to] of mappings) {
      if (!knownPaths.has(from)) continue
      if (!this.isDirectory(to)) throw new Rejection('config-transfer-path-invalid', `「${to}」不是这台电脑上的文件夹，请重新选择`)
    }
    this.pending.delete(request.token)
    const choices = new Map((request.conflicts ?? []).map((entry) => [entryKey(entry.category, entry.sourceId), entry.choice]))
    const result: ConfigTransferImportResult = { imported: [], skipped: [], failed: [], notes: [...bundle.notes] }
    const note = (code: ConfigTransferNote['code'], message: string) => { if (result.notes.length < 500) result.notes.push({ code, message }) }
    const move = (path: string): string | null => mappings.get(path) ?? (this.isDirectory(path) ? path : null)
    const providerMap = new Map<string, string>()
    const mcpMap = new Map<string, string>()
    const agentMap = new Map<string, string>()
    const squadMap = new Map<string, string>()

    for (const provider of bundle.modelProviders) {
      const match = this.providerMatch(provider)
      const choice = choices.get(entryKey('modelProviders', provider.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, reason: 'conflict-kept' })
        // Only for this import's references: keeping a same-named local entry is not a binding of
        // the file's entry, so a later import must ask again.
        if (match.target) providerMap.set(provider.sourceId, match.target.id)
        continue
      }
      try {
        const sameAddress = match.target !== null && addressesOf(match.target) === addressesOf(provider)
        const saved = await this.deps.providers.save(providerInput(provider, match.target?.id ?? null, match.target, sameAddress), { allowMissingKey: true })
        providerMap.set(provider.sourceId, saved.id)
        this.deps.registry.set('modelProviders', provider.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'modelProviders', sourceId: provider.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
        if (!saved.hasKey) note('credential-missing', `服务商「${saved.name}」需要在这台电脑上重新填写 API Key。`)
        else if (match.target && !sameAddress) note('credential-missing', `服务商「${saved.name}」的地址变了，需要重新填写 API Key。`)
        else if (match.target) note('credential-preserved', `服务商「${saved.name}」沿用这台电脑上已保存的 API Key。`)
        const localHeaders = Object.keys((sameAddress ? match.target?.headers : undefined) ?? {})
        const missingHeaders = provider.headerKeys.filter((name) => !localHeaders.some((each) => each.toLowerCase() === name.toLowerCase()))
        if (missingHeaders.length) note('credential-missing', `服务商「${saved.name}」的请求头 ${missingHeaders.join('、')} 需要在这台电脑上填写。`)
      } catch (error) {
        result.failed.push({ category: 'modelProviders', sourceId: provider.sourceId, error: failure(error) })
      }
    }

    for (const server of bundle.mcpServers) {
      const match = this.mcpMatch(server)
      const choice = choices.get(entryKey('mcpServers', server.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, reason: 'conflict-kept' })
        if (match.target) mcpMap.set(server.sourceId, match.target.name)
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
        // The file's own enabled flag never turns a server on: a new or changed one waits, disabled,
        // for the user to check it in the MCP settings.
        const saved: { server: McpServer; missing: string[] } = await this.deps.mcp.importServer({ name: targetName, enabled: false, agents: server.agents, transport })
        mcpMap.set(server.sourceId, saved.server.name)
        this.deps.registry.set('mcpServers', server.sourceId, saved.server.name, saved.server.name)
        result.imported.push({ category: 'mcpServers', sourceId: server.sourceId, targetId: saved.server.name, action: match.target ? 'updated' : 'created' })
        if (saved.missing.length) note('credential-missing', `MCP 服务器「${saved.server.name}」缺少 ${saved.missing.join('、')}，已先停用，请补上后再启用。`)
        else if (match.target && saved.server.enabled) note('credential-preserved', `MCP 服务器「${saved.server.name}」沿用这台电脑上已保存的环境变量或请求头。`)
        if (!saved.server.enabled) note('transport-disabled', `MCP 服务器「${saved.server.name}」导入后先停用，请在这台电脑的 MCP 设置里检查并启用。`)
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
        if (match.target) agentMap.set(agent.sourceId, match.target.id)
        continue
      }
      const targetId = match.target?.id ?? null
      try {
        const groupId = targetId ? null : this.groupId(agent.groupName)
        const fields = this.agentFields(agent, match.target, providerMap, mcpMap, move, note, true)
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
        if (match.target) squadMap.set(squad.sourceId, match.target.id)
        continue
      }
      try {
        const memberIds = new Map<string, string>()
        const fields = this.squadFields(squad, agentMap, providerMap, note, match.target, (sourceMemberId, targetMemberId) => memberIds.set(sourceMemberId, targetMemberId))
        const saved = match.target ? await this.deps.squads.update(match.target.id, fields) : await this.deps.squads.create(fields)
        squadMap.set(squad.sourceId, saved.id)
        this.deps.registry.set('squads', squad.sourceId, saved.id, saved.name)
        for (const [sourceMemberId, targetMemberId] of memberIds) this.deps.registry.set('squadMembers', `${squad.sourceId}:${sourceMemberId}`, targetMemberId, squad.fields.name)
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
        continue
      }
      try {
        const fields = this.presetFields(preset, match.target, agentMap, providerMap, note)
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
        continue
      }
      const projectPath = command.fields.projectPath === null ? null : move(command.fields.projectPath)
      if (command.fields.projectPath !== null && projectPath === null) note('path-missing', `聊天命令 /${command.fields.name} 的项目目录没有映射，已改为在所有会话可用。`)
      try {
        const fields: CommandFieldValues & { id?: string } = {
          ...command.fields,
          description: command.fields.description ?? match.target?.description ?? '',
          projectPath,
          ...(match.target ? { id: match.target.id } : {})
        }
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

  // Re-checked on the importing side too: a hand-edited file is treated as untrusted. A value that
  // may be a credential is left out, never shown in a note.
  private sanitize(bundle: Bundle): Bundle {
    // A file is untrusted even where it speaks of itself: a note that reads as a credential is not shown.
    const notes = bundle.notes.filter((note) => carriedText(note.message).value !== undefined)
    const hidden = (what: string) => notes.push({ code: 'secret-excluded', message: `${what}疑似包含凭据，已不导入，请在本机填写。` })
    const modelProviders = bundle.modelProviders.map((provider): ConfigTransferModelProvider => ({
      ...provider,
      anthropic: provider.anthropic ? { ...provider.anthropic, env: safeProviderEnv(provider.anthropic.env, notes) } : null
    }))
    const agents = bundle.agents.flatMap((agent): ConfigTransferAgent[] => {
      const description = carriedText(agent.fields.description)
      const instructions = carriedText(agent.fields.instructions)
      if (description.secret || instructions.secret) hidden(`智能体「${agent.fields.name}」的说明或指令`)
      const groupName = agent.groupName && looksSecret(agent.groupName) ? null : agent.groupName
      if (agent.groupName && !groupName) hidden(`智能体「${agent.fields.name}」的分组名`)
      return [{
        ...agent,
        groupName,
        fields: {
          ...agent.fields,
          ...(description.value !== undefined ? { description: description.value } : { description: undefined }),
          ...(instructions.value !== undefined ? { instructions: instructions.value } : { instructions: undefined })
        }
      }]
    })
    const squads = bundle.squads.map((squad): ConfigTransferSquad => {
      const description = carriedText(squad.fields.description)
      const instructions = carriedText(squad.fields.instructions)
      const roles = squad.fields.members.map((member) => carriedText(member.role))
      if (description.secret || instructions.secret || roles.some((role) => role.secret)) hidden(`团队「${squad.fields.name}」的说明、指令或成员角色`)
      return {
        ...squad,
        fields: {
          ...squad.fields,
          ...(description.value !== undefined ? { description: description.value } : { description: undefined }),
          ...(instructions.value !== undefined ? { instructions: instructions.value } : { instructions: undefined }),
          members: squad.fields.members.map((member, index) => ({ ...member, ...(roles[index]?.value !== undefined ? { role: roles[index]?.value } : { role: undefined }) }))
        }
      }
    })
    const discussionPresets = bundle.discussionPresets.map((preset): ConfigTransferDiscussionPreset => {
      const description = carriedText(preset.fields.description)
      const requirements = carriedText(preset.fields.requirements)
      const roles = preset.fields.members.map((member) => carriedText(member.role))
      if (description.secret || requirements.secret || roles.some((role) => role.secret)) hidden(`群聊配置「${preset.fields.name}」的说明、要求或成员角色`)
      return {
        ...preset,
        fields: {
          ...preset.fields,
          ...(description.value !== undefined ? { description: description.value } : { description: undefined }),
          ...(requirements.value !== undefined ? { requirements: requirements.value } : { requirements: undefined }),
          members: preset.fields.members.map((member, index) => ({ ...member, ...(roles[index]?.value !== undefined ? { role: roles[index]?.value } : { role: undefined }) }))
        }
      }
    })
    const chatCommands = bundle.chatCommands.flatMap((command): ConfigTransferChatCommand[] => {
      const prompt = carriedText(command.fields.prompt)
      if (prompt.value === undefined) {
        hidden(`聊天命令 /${command.fields.name} 的内容`)
        return []
      }
      const description = carriedText(command.fields.description)
      if (description.secret) hidden(`聊天命令 /${command.fields.name} 的说明`)
      return [{ ...command, fields: { ...command.fields, prompt: prompt.value, ...(description.value !== undefined ? { description: description.value } : { description: undefined }) } }]
    })
    const mcpServers = bundle.mcpServers.flatMap((server): ConfigTransferMcpServer[] => {
      const problem = transportProblem(server.transport)
      if (!problem) return [server]
      notes.push({ code: problem === 'secret' ? 'secret-excluded' : 'unsupported', message: problem === 'secret' ? `MCP 服务器「${server.name}」的命令或地址里疑似带凭据，已跳过。` : `MCP 服务器「${server.name}」的地址不是可迁移的 http(s) 地址，已跳过。` })
      return []
    })
    return { ...bundle, agents, squads, discussionPresets, chatCommands, modelProviders, mcpServers, notes: notes.slice(0, 500) }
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
      if (provider?.headerKeys.length) notes.push({ code: 'credential-missing', message: `请求头 ${provider.headerKeys.join('、')} 的值不会随配置文件过来。` })
    }
    if (category === 'mcpServers') {
      const server = bundle.mcpServers.find((entry) => entry.sourceId === item.sourceId)
      if (!server) return notes
      const keys = server.transport.type === 'stdio' ? server.transport.envKeys : server.transport.headerKeys
      notes.push({ code: 'detail', message: detail(server.transport.type === 'stdio' ? `命令：${[server.transport.command, ...server.transport.args].join(' ')}` : `地址：${server.transport.url}`) })
      const target = match.targetId ? this.deps.mcp.list().find((entry) => entry.name === match.targetId) : null
      const kept = target ? this.deps.mcp.resolve(target.name) : null
      const unchanged = target != null && sameTransport(target.transport, server.transport)
      if (keys.length && target && kept && keys.every((key) => keyPresent(kept, key)) && unchanged) notes.push({ code: 'credential-preserved', message: '沿用这台电脑上已保存的环境变量或请求头。' })
      else if (keys.length) notes.push({ code: 'credential-missing', message: '环境变量或请求头的值不会随配置文件过来，导入后会先停用，补上再启用。' })
      if (!unchanged) notes.push({ code: 'transport-disabled', message: '导入后会先停用，请在这台电脑的 MCP 设置里检查并启用。' })
    }
    if (category === 'agents') {
      const agent = bundle.agents.find((entry) => entry.sourceId === item.sourceId)
      if (!agent) return notes
      notes.push({ code: 'unsupported', message: '技能引用不会随智能体导入，需要在这台电脑上重新选择。' })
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
      paths.push({ path, kind, category, sourceId, ownerName, exists: this.isDirectory(path) })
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

  private agentFields(agent: ConfigTransferAgent, previous: AgentProfile | null, providers: Map<string, string>, mcp: Map<string, string>, move: (path: string) => string | null, note: (code: ConfigTransferNote['code'], message: string) => void, firstPass: boolean): AgentFields {
    const source = agent.fields
    let modelProvider = source.modelProvider
    if (modelProvider) {
      const mapped = providers.get(modelProvider)
      if (mapped) modelProvider = mapped
      else { modelProvider = null; note('dependency-missing', `智能体「${source.name}」的服务商没有对应条目，已改为自带账号。`) }
    }
    let mcpServers = source.mcpServers
    if (mcpServers?.length) {
      // Only a source binding this import verified: a same-named local server the file did not
      // bring in is not silently taken for it.
      const kept = mcpServers.flatMap((name) => { const target = mcp.get(name); return target ? [target] : [] })
      if (kept.length !== mcpServers.length) note('dependency-missing', `智能体「${source.name}」引用的部分 MCP 没有对应条目，已去掉。`)
      mcpServers = kept
    }
    let projectPaths = source.projectPaths
    if (projectPaths?.length) {
      const kept = projectPaths.flatMap((path) => { const target = move(path); return target ? [target] : [] })
      if (kept.length !== projectPaths.length) note('path-missing', `智能体「${source.name}」的部分项目目录没有映射，已去掉。`)
      projectPaths = kept
    }
    // Skills name this home's repositories; an update keeps the ones it already chose.
    const skills = previous?.skills ?? null
    return {
      name: source.name,
      description: source.description ?? previous?.description ?? '',
      instructions: source.instructions ?? previous?.instructions ?? '',
      agent: source.agent,
      model: source.model,
      effort: source.effort,
      modelProvider,
      capability: source.capability,
      delegationMode: source.delegationMode,
      skills,
      mcpServers,
      callableProfiles: firstPass ? [] : previous?.callableProfiles ?? [],
      callableSquads: firstPass ? [] : previous?.callableSquads ?? [],
      audience: source.audience,
      ...(source.permissions !== undefined ? { permissions: source.permissions } : previous?.permissions !== undefined ? { permissions: previous.permissions } : {}),
      ...(projectPaths !== undefined ? { projectPaths } : previous?.projectPaths !== undefined ? { projectPaths: previous.projectPaths } : {}),
      ...(source.coordinator !== undefined ? { coordinator: source.coordinator } : previous?.coordinator !== undefined ? { coordinator: previous.coordinator } : {}),
      ...(source.avatar !== undefined ? { avatar: source.avatar } : previous?.avatar !== undefined ? { avatar: previous.avatar } : {}),
      ...(source.inheritCodingRules !== undefined ? { inheritCodingRules: source.inheritCodingRules } : previous?.inheritCodingRules !== undefined ? { inheritCodingRules: previous.inheritCodingRules } : {})
    }
  }

  private squadFields(squad: ConfigTransferSquad, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void, previous: Squad | null, recordMember: (sourceMemberId: string, targetMemberId: string) => void): SquadFieldValues {
    // A member is found by its source id, never its place in the list, so reordering, adding or
    // dropping one leaves the ids this home gave the others as they were, and the leader too.
    const previousByName = new Map((previous?.members ?? []).map((member) => [member.name.toLowerCase(), member]))
    const ids = new Map<string, string>()
    for (const member of squad.fields.members) {
      const mapped = this.deps.registry.get('squadMembers', `${squad.sourceId}:${member.id}`)?.targetId
      const id = mapped ?? previousByName.get(member.name.toLowerCase())?.id ?? randomUUID()
      ids.set(member.id, id)
      recordMember(member.id, id)
    }
    const previousMembers = new Map((previous?.members ?? []).map((member) => [member.id, member]))
    const members = squad.fields.members.map((member) => {
      const id = ids.get(member.id) ?? randomUUID()
      const before = previousMembers.get(id)
      const profileId = member.profileId ? agents.get(member.profileId) ?? null : null
      if (member.profileId && !profileId) note('dependency-missing', `团队「${squad.fields.name}」的成员「${member.name}」没有对应智能体，已改为独立成员。`)
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', `团队成员「${member.name}」的服务商没有对应条目，已改为自带账号。`)
      return {
        ...member,
        id,
        role: member.role ?? before?.role ?? '',
        profileId,
        ...(modelProvider ? { modelProvider } : { modelProvider: undefined })
      }
    })
    return {
      ...squad.fields,
      description: squad.fields.description ?? previous?.description ?? '',
      instructions: squad.fields.instructions ?? previous?.instructions ?? '',
      members,
      leaderId: ids.get(squad.fields.leaderId) ?? members.find((member) => member.id === previous?.leaderId)?.id ?? members[0]?.id ?? squad.fields.leaderId
    }
  }

  private presetFields(preset: ConfigTransferDiscussionPreset, previous: DiscussionPreset | null, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void): PresetFieldValues {
    const members = preset.fields.members.map((member, index) => {
      const profileId = member.profileId ? agents.get(member.profileId) : undefined
      if (member.profileId && !profileId) note('dependency-missing', `群聊配置「${preset.fields.name}」的成员没有对应智能体，已改为独立成员。`)
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', `群聊配置「${preset.fields.name}」的成员服务商没有对应条目，已改为自带账号。`)
      return {
        ...member,
        role: member.role ?? previous?.members[index]?.role ?? '',
        ...(profileId ? { profileId } : { profileId: undefined }),
        ...(modelProvider ? { modelProvider } : { modelProvider: undefined })
      }
    })
    return {
      ...preset.fields,
      description: preset.fields.description ?? previous?.description ?? '',
      requirements: preset.fields.requirements ?? previous?.requirements ?? '',
      members
    }
  }
}

function keyPresent(server: ResolvedMcpServer, key: string): boolean {
  return server.transport.type === 'stdio' ? server.transport.env[key] !== undefined : server.transport.headers[key] !== undefined
}

function safeAgentFields(profile: AgentProfile, notes: ConfigTransferNote[]): TransferAgentFields {
  const description = carriedText(profile.description)
  const instructions = carriedText(profile.instructions)
  const omitted = [description.secret ? '说明' : '', instructions.secret ? '指令' : ''].filter(Boolean)
  if (omitted.length) notes.push({ code: 'secret-excluded', message: `智能体「${profile.name}」的${omitted.join('和')}疑似包含凭据，未写入导出文件，请在这台电脑上补齐。` })
  if (profile.skills?.length) notes.push({ code: 'unsupported', message: `智能体「${profile.name}」的技能引用不会随文件迁移，请在这台电脑上重新选择。` })
  return {
    name: profile.name,
    ...(description.value !== undefined ? { description: description.value } : {}),
    ...(instructions.value !== undefined ? { instructions: instructions.value } : {}),
    agent: profile.agent,
    model: profile.model,
    effort: profile.effort,
    modelProvider: profile.modelProvider,
    capability: profile.capability,
    delegationMode: profile.delegationMode,
    mcpServers: profile.mcpServers,
    callableProfiles: profile.callableProfiles,
    callableSquads: profile.callableSquads,
    audience: profile.audience,
    ...(profile.permissions !== undefined ? { permissions: profile.permissions } : {}),
    ...(profile.projectPaths !== undefined ? { projectPaths: profile.projectPaths } : {}),
    ...(profile.coordinator !== undefined ? { coordinator: profile.coordinator } : {}),
    ...(profile.avatar !== undefined ? { avatar: profile.avatar } : {}),
    ...(profile.inheritCodingRules !== undefined ? { inheritCodingRules: profile.inheritCodingRules } : {})
  }
}

function safeSquadFields(squad: Squad, notes: ConfigTransferNote[]): TransferSquadFields {
  const description = carriedText(squad.description)
  const instructions = carriedText(squad.instructions)
  const roles = squad.members.map((member) => carriedText(member.role))
  if (description.secret || instructions.secret || roles.some((role) => role.secret)) notes.push({ code: 'secret-excluded', message: `团队「${squad.name}」的说明、指令或成员角色疑似包含凭据，未写入导出文件，请在这台电脑上补齐。` })
  return {
    name: squad.name,
    ...(description.value !== undefined ? { description: description.value } : {}),
    ...(instructions.value !== undefined ? { instructions: instructions.value } : {}),
    leaderId: squad.leaderId,
    members: squad.members.map((member, index) => ({
      id: member.id,
      name: member.name,
      agent: member.agent,
      capability: member.capability,
      model: member.model,
      effort: member.effort,
      ...(member.profileId !== undefined ? { profileId: member.profileId } : {}),
      ...(member.modelProvider !== undefined ? { modelProvider: member.modelProvider } : {}),
      ...(member.permissionMode !== undefined ? { permissionMode: member.permissionMode } : {}),
      ...(roles[index]?.value !== undefined ? { role: roles[index]?.value } : {})
    }))
  }
}

function safePresetFields(preset: DiscussionPreset, notes: ConfigTransferNote[]): TransferPresetFields {
  const description = carriedText(preset.description)
  const requirements = carriedText(preset.requirements)
  const roles = preset.members.map((member) => carriedText(member.role))
  if (description.secret || requirements.secret || roles.some((role) => role.secret)) notes.push({ code: 'secret-excluded', message: `群聊配置「${preset.name}」的说明、要求或成员角色疑似包含凭据，未写入导出文件，请在这台电脑上补齐。` })
  return {
    name: preset.name,
    ...(description.value !== undefined ? { description: description.value } : {}),
    ...(requirements.value !== undefined ? { requirements: requirements.value } : {}),
    chair: preset.chair,
    format: preset.format,
    maxRounds: preset.maxRounds,
    anonymous: preset.anonymous,
    members: preset.members.map((member, index) => ({
      agent: member.agent,
      name: member.name,
      ...(member.profileId !== undefined ? { profileId: member.profileId } : {}),
      ...(member.modelProvider !== undefined ? { modelProvider: member.modelProvider } : {}),
      ...(member.model !== undefined ? { model: member.model } : {}),
      ...(member.effort !== undefined ? { effort: member.effort } : {}),
      ...(member.permissionMode !== undefined ? { permissionMode: member.permissionMode } : {}),
      ...(roles[index]?.value !== undefined ? { role: roles[index]?.value } : {})
    }))
  }
}

function safeCommandFields(command: SavedChatCommand, notes: ConfigTransferNote[]): ConfigTransferChatCommand['fields'] | null {
  const prompt = carriedText(command.prompt)
  if (prompt.value === undefined) {
    notes.push({ code: 'secret-excluded', message: `聊天命令 /${command.name} 的内容疑似包含凭据，整条未导出，请在这台电脑上重新创建。` })
    return null
  }
  const description = carriedText(command.description)
  if (description.secret) notes.push({ code: 'secret-excluded', message: `聊天命令 /${command.name} 的说明疑似包含凭据，未写入导出文件。` })
  return {
    name: command.name,
    ...(description.value !== undefined ? { description: description.value } : {}),
    prompt: prompt.value,
    projectPath: command.projectPath
  }
}

// Values are kept only where they were saved to go; a new or moved destination gets none.
function providerInput(provider: ConfigTransferModelProvider, id: string | null, previous: ModelProvider | null, sameAddress: boolean): ModelProviderInput {
  return {
    id,
    name: provider.name,
    preset: provider.preset,
    anthropic: provider.anthropic
      ? { baseUrl: provider.anthropic.baseUrl, auth: provider.anthropic.auth, env: sameAddress && previous?.anthropic ? { ...previous.anthropic.env, ...provider.anthropic.env } : provider.anthropic.env }
      : null,
    openai: provider.openai,
    gemini: provider.gemini,
    models: provider.models,
    defaultModel: provider.defaultModel,
    smallModel: provider.smallModel,
    agents: provider.agents,
    apiKey: null,
    // Left out keeps this home's headers; cleared where the destination changed.
    headers: previous ? (sameAddress ? undefined : {}) : undefined,
    smallJobs: provider.smallJobs,
    newApiThreshold: provider.newApiThreshold
  }
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((arg, index) => arg === right[index])
}

function sameTransport(left: McpServer['transport'], right: ConfigTransferMcpServer['transport']): boolean {
  if (left.type === 'stdio' && right.type === 'stdio') return left.command === right.command && sameArgs(left.args, right.args) && left.cwd === (right.cwd || null)
  if (left.type === 'http' && right.type === 'http') {
    try {
      return left.url === new URL(right.url).href
    } catch {
      return false
    }
  }
  return false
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
