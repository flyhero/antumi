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
  DEFAULT_DISCUSSION_REQUIREMENTS,
  configTransferCommandKey,
  configTransferNameKey,
  DiscussionPresetFields,
  MODEL_PROVIDER_PRESETS,
  PROVIDER_CLAUDE_ENV,
  SquadFields,
  type AgentProfile,
  type AnthropicEndpoint,
  type GeminiEndpoint,
  type OpenAiEndpoint,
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

// A safety net on the structured transport fields, never the contract: free text is not carried at
// all, and an opaque token in a URL path or a positional argument is dropped structurally below.
function looksSecret(value: string): boolean {
  return SECRET_TEXT.some((pattern) => pattern.test(value))
}

// A display name is kept as it is unless it plainly carries a credential: the name is what a person
// recognizes an entry by, so the default is to keep it. This is a heuristic with a known boundary,
// not a promise that every string is classified: an unrecognized secret can still look like a name.
const safeName = (name: string): boolean => !looksSecret(name)

type TransportProblem = 'secret' | 'unsafe' | null

// A URL path is opaque: a credential can ride in it with no keyword, and no pattern can tell a route
// from a secret. Only the origin is carried; the target fills the rest in.
function projectUrl(text: string): { url: string; dropped: boolean } {
  try {
    const parsed = new URL(text)
    if (parsed.pathname === '/' || parsed.pathname === '') return { url: parsed.href, dropped: false }
    return { url: parsed.origin, dropped: true }
  } catch {
    return { url: text, dropped: true }
  }
}

type Endpoints = Pick<ConfigTransferModelProvider, 'preset'> & {
  anthropic?: ConfigTransferModelProvider['anthropic']
  openai?: ConfigTransferModelProvider['openai']
  gemini?: ConfigTransferModelProvider['gemini']
}
type ProjectedEndpoints = Pick<ConfigTransferModelProvider, 'preset' | 'anthropic' | 'openai' | 'gemini'> & { dropped: boolean }

// Preset endpoints are the app's own table, so they are read from it rather than from the file: a
// hand-edited file could otherwise put an opaque path in an address this home would show or reuse.
// A custom provider's addresses are the user's: their paths cannot be verified, so only their
// origins travel.
function projectProviderEndpoints(provider: Endpoints): ProjectedEndpoints {
  if (provider.preset !== 'custom') {
    const known: { anthropic: AnthropicEndpoint | null; openai: OpenAiEndpoint | null; gemini: GeminiEndpoint | null } = { ...MODEL_PROVIDER_PRESETS[provider.preset], gemini: null }
    return { preset: provider.preset, anthropic: known.anthropic, openai: known.openai, gemini: known.gemini, dropped: false }
  }
  let dropped = false
  const url = (text: string): string => { const projected = projectUrl(text); dropped = dropped || projected.dropped; return projected.url }
  const anthropic = provider.anthropic ? { ...provider.anthropic, baseUrl: url(provider.anthropic.baseUrl) } : null
  const openai = provider.openai ? { ...provider.openai, chatUrl: provider.openai.chatUrl ? url(provider.openai.chatUrl) : null, responsesUrl: provider.openai.responsesUrl ? url(provider.openai.responsesUrl) : null } : null
  const gemini = provider.gemini ? { ...provider.gemini, baseUrl: url(provider.gemini.baseUrl) } : null
  return { preset: provider.preset, anthropic, openai, gemini, dropped }
}

type ProjectedTransport = { transport: ConfigTransferMcpServer['transport']; dropped: boolean }

// A command's positional arguments and an address's path are opaque. They never travel; the target
// adds them back, and the server waits disabled until it has.
function projectTransport(transport: ConfigTransferMcpServer['transport']): ProjectedTransport {
  if (transport.type === 'stdio') return { transport: { ...transport, args: [] }, dropped: transport.args.length > 0 }
  const projected = projectUrl(transport.url)
  return { transport: { ...transport, url: projected.url }, dropped: projected.dropped }
}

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

// A file's account of where it came from is free text: only a version and a platform this app
// knows are repeated back to the user.
const TRANSFER_PLATFORMS = new Set(['darwin', 'win32', 'linux'])
function safeSource(source: Bundle['source']): Bundle['source'] {
  if (!source) return undefined
  const appVersion = source.appVersion && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(source.appVersion) ? source.appVersion : undefined
  const platform = source.platform && TRANSFER_PLATFORMS.has(source.platform) ? source.platform : undefined
  return appVersion || platform ? { ...(appVersion ? { appVersion } : {}), ...(platform ? { platform } : {}) } : undefined
}

function addressesOf(provider: Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'>): string {
  return JSON.stringify([provider.anthropic?.baseUrl ?? null, provider.openai?.chatUrl ?? null, provider.openai?.responsesUrl ?? null, provider.gemini?.baseUrl ?? null])
}

const Entry = z.object({ category: z.string(), targetId: z.string(), name: z.string() })
const ImportFile = z.object({ version: z.literal(1), entries: z.record(z.string(), Entry) })
type Entry = z.infer<typeof Entry>

const entryKey = (category: string, sourceId: string) => `${category}:${sourceId}`
const sameName = (left: string, right: string) => configTransferNameKey(left) === configTransferNameKey(right)
const detail = (text: string) => text.length > 480 ? `${text.slice(0, 477)}…` : text

// A bundle holds at most one entry per name a receiving home would match as one target. Two local
// entries may share a name (the provider and team stores have no such rule), so an export keeps the
// first and says how many it left behind rather than writing a file it could not import.
function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): { kept: T[]; dropped: number } {
  const seen = new Set<string>()
  const kept: T[] = []
  let dropped = 0
  for (const item of items) {
    const key = keyOf(item)
    if (seen.has(key)) { dropped += 1; continue }
    seen.add(key)
    kept.push(item)
  }
  return { kept, dropped }
}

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
type Pending = { at: number; bundle: Bundle; notes: ConfigTransferNote[]; signature: string }

// A store's message may quote a value from the file. Failures are reported by their stable reason
// only, so a diagnostic cannot repeat a name or a secret the file carried.
const failure = (error: unknown) => error instanceof Rejection ? error.reason : 'unexpected'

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
    // Notes speak of a count and a category, never of a name that was just judged unsafe.
    const namesExcluded = (count: number, label: string) => {
      if (count > 0) notes.push({ code: 'secret-excluded', message: `有 ${count} 个${label}的名称疑似包含凭据，未写入导出文件。` })
    }
    const duplicatesSkipped = (count: number, label: string) => {
      if (count > 0) notes.push({ code: 'unsupported', message: `有 ${count} 个${label}与本机另一个同名，只导出了其中一个；请先改名后再迁移其余。` })
    }
    const agentCandidates = wanted.has('agents') ? this.deps.profiles.list().filter((profile) => profile.archivedAt === null) : []
    const namedAgents = agentCandidates.filter((profile) => safeName(profile.name))
    namesExcluded(agentCandidates.length - namedAgents.length, '智能体')
    const distinctAgents = uniqueBy(namedAgents, (profile) => configTransferNameKey(profile.name))
    duplicatesSkipped(distinctAgents.dropped, '智能体')
    const agents = distinctAgents.kept.map((profile): ConfigTransferAgent => {
      const groupName = profile.groupId ? groups.get(profile.groupId) ?? null : null
      const safeGroup = groupName && looksSecret(groupName) ? null : groupName
      if (groupName && !safeGroup) notes.push({ code: 'secret-excluded', message: `智能体「${profile.name}」的分组名疑似包含凭据，未写入导出文件。` })
      return { sourceId: profile.id, groupName: safeGroup, fields: safeAgentFields(profile, notes) }
    })
    const squadCandidates = wanted.has('squads') ? this.deps.squads.list().filter((squad) => squad.archivedAt === null) : []
    const namedSquads = squadCandidates.filter((squad) => safeName(squad.name) && squad.members.every((member) => safeName(member.name)))
    namesExcluded(squadCandidates.length - namedSquads.length, '团队')
    const distinctSquads = uniqueBy(namedSquads, (squad) => configTransferNameKey(squad.name))
    duplicatesSkipped(distinctSquads.dropped, '团队')
    const squads = distinctSquads.kept.map((squad): ConfigTransferSquad => ({ sourceId: squad.id, fields: safeSquadFields(squad, notes) }))
    const presetCandidates = wanted.has('discussionPresets') ? this.deps.presets.list() : []
    const namedPresets = presetCandidates.filter((preset) => safeName(preset.name) && preset.members.every((member) => safeName(member.name)))
    namesExcluded(presetCandidates.length - namedPresets.length, '群聊配置')
    const distinctPresets = uniqueBy(namedPresets, (preset) => configTransferNameKey(preset.name))
    duplicatesSkipped(distinctPresets.dropped, '群聊配置')
    const discussionPresets = distinctPresets.kept.map((preset): ConfigTransferDiscussionPreset => ({ sourceId: preset.id, fields: safePresetFields(preset, notes) }))
    const commandCandidates = wanted.has('chatCommands') ? this.deps.chatCommands.list() : []
    const namedCommands = commandCandidates.filter((command) => safeName(command.name))
    namesExcluded(commandCandidates.length - namedCommands.length, '聊天命令')
    const distinctCommands = uniqueBy(namedCommands, (command) => configTransferCommandKey(command.name, command.projectPath))
    duplicatesSkipped(distinctCommands.dropped, '聊天命令')
    const chatCommands = distinctCommands.kept.map((command): ConfigTransferChatCommand => ({ sourceId: command.id, fields: safeCommandFields(command, notes) }))
    const providerCandidates = wanted.has('modelProviders') ? this.deps.providers.list() : []
    const namedProviders = providerCandidates.filter((provider) => safeName(provider.name))
    namesExcluded(providerCandidates.length - namedProviders.length, '模型服务商')
    const distinctProviders = uniqueBy(namedProviders, (provider) => configTransferNameKey(provider.name))
    duplicatesSkipped(distinctProviders.dropped, '模型服务商')
    const modelProviders = distinctProviders.kept.map((provider): ConfigTransferModelProvider => {
      const endpoints = projectProviderEndpoints(provider)
      if (endpoints.dropped) notes.push({ code: 'needs-completion', message: `服务商「${provider.name}」的接口地址路径是自由文本，不会写入文件；导入后请在这台电脑上补全地址。` })
      return {
        sourceId: provider.id,
        name: provider.name,
        preset: provider.preset,
        anthropic: endpoints.anthropic ? { ...endpoints.anthropic, env: safeProviderEnv(endpoints.anthropic.env, notes) } : null,
        openai: endpoints.openai,
        gemini: endpoints.gemini ?? null,
        models: provider.models,
        defaultModel: provider.defaultModel,
        smallModel: provider.smallModel,
        agents: provider.agents,
        modelsFromPreset: provider.modelsFromPreset,
        // Values are opaque; only the names tell the other home what it has to fill in.
        headerKeys: Object.keys(provider.headers ?? {}),
        smallJobs: provider.smallJobs,
        newApiThreshold: provider.newApiThreshold,
        needsCompletion: endpoints.dropped
      }
    })
    const mcpCandidates = wanted.has('mcpServers') ? this.deps.mcp.list() : []
    const namedServers = mcpCandidates.filter((server) => safeName(server.name))
    namesExcluded(mcpCandidates.length - namedServers.length, 'MCP')
    const distinctServers = uniqueBy(namedServers, (server) => server.name)
    duplicatesSkipped(distinctServers.dropped, 'MCP')
    const mcpServers = distinctServers.kept.flatMap((server): ConfigTransferMcpServer[] => {
      const problem = transportProblem(server.transport)
      if (problem) {
        notes.push({ code: problem === 'secret' ? 'secret-excluded' : 'unsupported', message: problem === 'secret' ? `MCP 服务器「${server.name}」的命令或地址里疑似带凭据，整条未导出。` : `MCP 服务器「${server.name}」的地址不是可迁移的 http(s) 地址，整条未导出。` })
        return []
      }
      const projected = projectTransport(server.transport)
      if (projected.dropped) notes.push({ code: 'needs-completion', message: `MCP 服务器「${server.name}」的启动参数或地址路径是自由文本，不会写入文件；导入后请在这台电脑上补全再启用。` })
      return [{ sourceId: server.name, name: server.name, enabled: server.enabled, agents: server.agents, transport: projected.transport, needsCompletion: projected.dropped }]
    })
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
    if (!parsed.success) {
      // Said by category only: an issue path names a field, never a value from the file.
      const duplicate = parsed.error.issues.some((issue) => issue.code === 'custom' && issue.params?.reason === 'config-transfer-duplicate')
      if (duplicate) throw new Rejection('config-transfer-duplicate', '配置文件里同一类别有重复的条目，无法导入')
      throw new Rejection('config-transfer-invalid', '配置文件内容不完整或已损坏')
    }
    const sanitized = this.sanitize(parsed.data)
    const bundle = sanitized.bundle
    const items: ConfigTransferPreviewItem[] = []
    // Only notes this home derives from the bundle's structure are shown. A note message supplied
    // by the file is free text and never echoed: it could carry anything.
    const notes: ConfigTransferNote[] = [...this.completionNotes(bundle), ...sanitized.notes]
    for (const category of ['modelProviders', 'mcpServers', 'agents', 'squads', 'discussionPresets', 'chatCommands'] as const) {
      for (const item of this.itemsOf(bundle, category)) {
        const match = this.match(bundle, category, item.sourceId, item.name)
        // A new command has no prompt to carry; it is added only once the user types one here.
        const needsPrompt = category === 'chatCommands' && match.action === 'create'
        items.push({ category, sourceId: item.sourceId, name: item.name, action: match.action, targetId: match.targetId, needsPrompt, notes: this.actionNotes(bundle, category, item, match) })
      }
    }
    const paths = this.pathsOf(bundle)
    for (const path of paths) if (!path.exists) notes.push({ code: 'path-missing', message: `这台电脑上没有 ${path.path}，导入时可以重新选择。` })
    this.prune()
    const token = randomUUID()
    this.pending.set(token, { at: this.now(), bundle, notes: sanitized.notes, signature: this.signature() })
    return {
      token, schemaVersion: bundle.schemaVersion, createdAt: bundle.createdAt, source: bundle.source,
      items, paths, notes: notes.slice(0, 500)
    }
  }

  async import(request: { token: string; conflicts?: ConfigTransferConflictResolution[]; pathMappings?: ConfigTransferPathMapping[]; completions?: Array<{ sourceId: string; prompt: string }> }): Promise<ConfigTransferImportResult> {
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
      // The target is the user's own pick, but a diagnostic need not repeat it.
      if (!this.isDirectory(to)) throw new Rejection('config-transfer-path-invalid', '所选目录不是这台电脑上的文件夹，请重新选择')
    }
    this.pending.delete(request.token)
    const choices = new Map((request.conflicts ?? []).map((entry) => [entryKey(entry.category, entry.sourceId), entry.choice]))
    // Prompts the user typed here travel with this confirmation only. A completion for a sourceId the
    // bundle does not hold is ignored: it cannot name a command this file brought.
    const prompts = new Map((request.completions ?? []).map((entry) => [entry.sourceId, entry.prompt]))
    const result: ConfigTransferImportResult = { imported: [], skipped: [], failed: [], notes: [...this.completionNotes(bundle), ...pending.notes] }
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
        result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, reason: 'conflict-kept' })
        // Only for this import's references: keeping a same-named local entry is not a binding of
        // the file's entry, so a later import must ask again.
        if (match.target) providerMap.set(provider.sourceId, match.target.id)
        continue
      }
      if (provider.needsCompletion && match.target) {
        // An omitted path is not the address this computer's key was saved to go to. Rewriting the
        // provider would drop that key, so the local entry stands and the user completes it here.
        result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, reason: 'needs-completion' })
        providerMap.set(provider.sourceId, match.target.id)
        note('needs-completion', `服务商「${match.target.name}」的接口地址路径无法安全迁移，已保留这台电脑上的设置；请在这里补全地址。`)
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
        result.failed.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, error: failure(error) })
      }
    }

    for (const server of bundle.mcpServers) {
      const match = this.mcpMatch(server)
      const choice = choices.get(entryKey('mcpServers', server.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, name: server.name, reason: 'conflict-kept' })
        if (match.target) mcpMap.set(server.sourceId, match.target.name)
        continue
      }
      if (server.needsCompletion && match.target) {
        // The file omits the command's arguments or the address's path. Rewriting the local server
        // would drop the secrets saved for the destination it has, so the local one stands.
        result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, name: server.name, reason: 'needs-completion' })
        mcpMap.set(server.sourceId, match.target.name)
        note('needs-completion', `MCP 服务器「${match.target.name}」的启动参数或地址路径无法安全迁移，已保留这台电脑上的设置；请在这里补全。`)
        continue
      }
      try {
        const targetName = match.target?.name ?? server.name
        let transport = server.transport
        if (server.transport.type === 'stdio' && server.transport.cwd !== null) {
          const resolved = move(server.transport.cwd)
          const targetCwd = match.target?.transport.type === 'stdio' ? match.target.transport.cwd : null
          const sameCommand = match.target?.transport.type === 'stdio' && match.target.transport.command === server.transport.command && sameArgs(match.target.transport.args, server.transport.args)
          if (resolved) transport = { ...server.transport, cwd: resolved }
          // An applicable folder this computer already uses stands rather than becoming none.
          else if (targetCwd && sameCommand && this.isDirectory(targetCwd)) {
            transport = { ...server.transport, cwd: targetCwd }
            note('path-missing', `MCP 服务器「${server.name}」的工作目录没有映射，已沿用这台电脑上已有的目录。`)
          } else {
            transport = { ...server.transport, cwd: null }
            note('path-missing', `MCP 服务器「${server.name}」的工作目录没有映射，已改为不指定，服务器会先停用。`)
          }
        }
        // The file's own enabled flag never turns a server on: a new or changed one waits, disabled,
        // for the user to check it in the MCP settings. An incomplete transport also never inherits
        // this home's secrets, which were saved for a command and address the file did not carry.
        const saved: { server: McpServer; missing: string[] } = await this.deps.mcp.importServer({ name: targetName, enabled: false, agents: server.agents, transport, incomplete: server.needsCompletion })
        mcpMap.set(server.sourceId, saved.server.name)
        this.deps.registry.set('mcpServers', server.sourceId, saved.server.name, saved.server.name)
        result.imported.push({ category: 'mcpServers', sourceId: server.sourceId, targetId: saved.server.name, action: match.target ? 'updated' : 'created' })
        if (server.needsCompletion) note('needs-completion', `MCP 服务器「${saved.server.name}」的启动参数或地址路径不会随文件迁移，已先停用，请补全后再启用。`)
        if (saved.missing.length) note('credential-missing', `MCP 服务器「${saved.server.name}」缺少 ${saved.missing.join('、')}，已先停用，请补上后再启用。`)
        else if (match.target && saved.server.enabled) note('credential-preserved', `MCP 服务器「${saved.server.name}」沿用这台电脑上已保存的环境变量或请求头。`)
        if (!saved.server.enabled) note('transport-disabled', `MCP 服务器「${saved.server.name}」导入后先停用，请在这台电脑的 MCP 设置里检查并启用。`)
      } catch (error) {
        result.failed.push({ category: 'mcpServers', sourceId: server.sourceId, name: server.name, error: failure(error) })
      }
    }

    const createdAgents: Array<{ source: ConfigTransferAgent; targetId: string; fields: AgentFields }> = []
    for (const agent of bundle.agents) {
      const match = this.agentMatch(agent)
      const choice = choices.get(entryKey('agents', agent.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'agents', sourceId: agent.sourceId, name: agent.fields.name, reason: 'conflict-kept' })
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
        result.failed.push({ category: 'agents', sourceId: agent.sourceId, name: agent.fields.name, error: failure(error) })
      }
    }

    for (const squad of bundle.squads) {
      const match = this.squadMatch(squad)
      const choice = choices.get(entryKey('squads', squad.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'squads', sourceId: squad.sourceId, name: squad.fields.name, reason: 'conflict-kept' })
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
        result.failed.push({ category: 'squads', sourceId: squad.sourceId, name: squad.fields.name, error: failure(error) })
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
        result.failed.push({ category: 'agents', sourceId: source.sourceId, name: source.fields.name, error: failure(error) })
      }
    }

    for (const preset of bundle.discussionPresets) {
      const match = this.presetMatch(preset)
      const choice = choices.get(entryKey('discussionPresets', preset.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'discussionPresets', sourceId: preset.sourceId, name: preset.fields.name, reason: 'conflict-kept' })
        continue
      }
      try {
        const fields = this.presetFields(preset, match.target, agentMap, providerMap, note)
        const saved: DiscussionPreset = this.deps.presets.save(fields, match.target?.id)
        this.deps.registry.set('discussionPresets', preset.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'discussionPresets', sourceId: preset.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
      } catch (error) {
        result.failed.push({ category: 'discussionPresets', sourceId: preset.sourceId, name: preset.fields.name, error: failure(error) })
      }
    }

    for (const command of bundle.chatCommands) {
      const match = this.commandMatch(command)
      const target = match.target
      const choice = choices.get(entryKey('chatCommands', command.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'conflict-kept' })
        continue
      }
      // A command limited to a folder never becomes one for every conversation because its folder
      // could not be found: the local folder stands, or the entry is skipped.
      let projectPath: string | null = null
      if (command.fields.projectPath !== null) {
        const resolved = move(command.fields.projectPath)
        if (resolved) projectPath = resolved
        else if (target?.projectPath && this.isDirectory(target.projectPath)) {
          projectPath = target.projectPath
          note('path-missing', `聊天命令 /${command.fields.name} 的项目目录没有映射，已沿用这台电脑上已有的项目目录。`)
        } else {
          result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'path-missing' })
          note('path-missing', `聊天命令 /${command.fields.name} 的项目目录没有映射，已跳过这条命令，不会变成所有会话可用。`)
          continue
        }
      }
      if (!target) {
        // The file never carries a prompt. A prompt the user types here is the only thing that can
        // make a new command runnable; without one nothing is written.
        const prompt = prompts.get(command.sourceId)?.trim()
        if (!prompt) {
          result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'needs-completion' })
          note('needs-completion', `聊天命令 /${command.fields.name} 还没有在这台电脑上填写提示词，已跳过。`)
          continue
        }
        try {
          // The command's own rules still apply to what is created here.
          const fields = ChatCommandFields.parse({ name: command.fields.name, description: '', prompt, projectPath })
          const saved: SavedChatCommand = this.deps.chatCommands.save(fields)
          this.deps.registry.set('chatCommands', command.sourceId, saved.id, saved.name)
          result.imported.push({ category: 'chatCommands', sourceId: command.sourceId, targetId: saved.id, action: 'created' })
        } catch (error) {
          result.failed.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, error: failure(error) })
        }
        continue
      }
      try {
        const fields: CommandFieldValues & { id?: string } = {
          name: command.fields.name,
          // The prompt and description are free text the file never carries; this home's stand.
          description: target.description,
          prompt: target.prompt,
          projectPath,
          id: target.id
        }
        const saved: SavedChatCommand = this.deps.chatCommands.save(fields)
        this.deps.registry.set('chatCommands', command.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'chatCommands', sourceId: command.sourceId, targetId: saved.id, action: 'updated' })
      } catch (error) {
        result.failed.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, error: failure(error) })
      }
    }

    await this.deps.registry.flush()
    return result
  }

  // Re-checked on the importing side too: a hand-edited file is treated as untrusted. Free text is
  // already absent from the schema, and a transport's opaque parts are dropped here as on export.
  private sanitize(bundle: Bundle): { bundle: Bundle; notes: ConfigTransferNote[] } {
    const notes: ConfigTransferNote[] = []
    const namesExcluded = (count: number, label: string) => {
      if (count > 0) notes.push({ code: 'secret-excluded', message: `有 ${count} 个${label}的名称疑似包含凭据，已跳过。` })
    }
    const providerCandidates = bundle.modelProviders
    const namedProviders = providerCandidates.filter((provider) => safeName(provider.name))
    namesExcluded(providerCandidates.length - namedProviders.length, '模型服务商')
    const modelProviders = namedProviders.map((provider): ConfigTransferModelProvider => {
      const endpoints = projectProviderEndpoints(provider)
      return {
        ...provider,
        anthropic: endpoints.anthropic ? { ...endpoints.anthropic, env: safeProviderEnv(endpoints.anthropic.env, notes) } : null,
        openai: endpoints.openai,
        gemini: endpoints.gemini,
        needsCompletion: provider.needsCompletion || endpoints.dropped
      }
    })
    const agentCandidates = bundle.agents
    const namedAgents = agentCandidates.filter((agent) => safeName(agent.fields.name))
    namesExcluded(agentCandidates.length - namedAgents.length, '智能体')
    const agents = namedAgents.map((agent): ConfigTransferAgent => {
      const groupName = agent.groupName && looksSecret(agent.groupName) ? null : agent.groupName
      if (agent.groupName && !groupName) notes.push({ code: 'secret-excluded', message: `智能体「${agent.fields.name}」的分组名疑似包含凭据，已不导入。` })
      return { ...agent, groupName }
    })
    const squads = bundle.squads.filter((squad) => safeName(squad.fields.name) && squad.fields.members.every((member) => safeName(member.name)))
    namesExcluded(bundle.squads.length - squads.length, '团队')
    const discussionPresets = bundle.discussionPresets.filter((preset) => safeName(preset.fields.name) && preset.fields.members.every((member) => safeName(member.name)))
    namesExcluded(bundle.discussionPresets.length - discussionPresets.length, '群聊配置')
    const chatCommands = bundle.chatCommands.filter((command) => safeName(command.fields.name))
    namesExcluded(bundle.chatCommands.length - chatCommands.length, '聊天命令')
    const serverCandidates = bundle.mcpServers.filter((server) => safeName(server.name) && safeName(server.sourceId))
    namesExcluded(bundle.mcpServers.length - serverCandidates.length, 'MCP')
    const mcpServers = serverCandidates.flatMap((server): ConfigTransferMcpServer[] => {
      const problem = transportProblem(server.transport)
      if (problem) {
        notes.push({ code: problem === 'secret' ? 'secret-excluded' : 'unsupported', message: problem === 'secret' ? `MCP 服务器「${server.name}」的命令或地址里疑似带凭据，已跳过。` : `MCP 服务器「${server.name}」的地址不是可迁移的 http(s) 地址，已跳过。` })
        return []
      }
      const projected = projectTransport(server.transport)
      return [{ ...server, transport: projected.transport, needsCompletion: server.needsCompletion || projected.dropped }]
    })
    // A file is untrusted even where it speaks of itself: its notes are free text and never shown,
    // and only a version and platform this app knows are repeated back.
    return { bundle: { ...bundle, source: safeSource(bundle.source), agents, squads, discussionPresets, chatCommands, modelProviders, mcpServers, notes: [] }, notes }
  }

  // What the default format leaves out, said from the bundle's structure alone.
  private completionNotes(bundle: Bundle): ConfigTransferNote[] {
    const notes: ConfigTransferNote[] = []
    if (bundle.agents.length) notes.push({ code: 'needs-completion', message: '智能体的说明和指令不会写入文件；导入后请在这台电脑上补全。' })
    if (bundle.squads.length) notes.push({ code: 'needs-completion', message: '团队的说明、指令和成员角色不会写入文件；导入后请在这台电脑上补全。' })
    if (bundle.discussionPresets.length) notes.push({ code: 'needs-completion', message: '群聊配置的说明、要求和成员角色不会写入文件；导入后请在这台电脑上补全。' })
    if (bundle.chatCommands.length) notes.push({ code: 'needs-completion', message: '聊天命令的提示词不会写入文件；新命令可在预览里填写提示词后导入，未填写会跳过，已有命令沿用本机提示词。' })
    if (bundle.modelProviders.some((provider) => provider.needsCompletion)) notes.push({ code: 'needs-completion', message: '部分服务商的接口地址路径不会写入文件；导入后请在这台电脑上补全地址。' })
    if (bundle.mcpServers.some((server) => server.needsCompletion)) notes.push({ code: 'needs-completion', message: '部分 MCP 的启动参数或地址路径不会写入文件；导入后请补全后再启用。' })
    return notes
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
      const keepLocal = Boolean(provider?.needsCompletion && target)
      if (provider?.needsCompletion) notes.push({ code: 'needs-completion', message: keepLocal ? '接口地址的路径无法安全迁移，导入时会保留这台电脑上的服务商、API Key 和请求头；请在这里补全地址。' : '接口地址的路径不会随文件迁移，导入后要在这台电脑上补全地址。' })
      if (!keepLocal) {
        if (provider && target?.hasKey && addressesOf(target) === addressesOf(provider)) notes.push({ code: 'credential-preserved', message: '沿用这台电脑上已保存的 API Key。' })
        else notes.push({ code: 'credential-missing', message: 'API Key 不会随配置文件过来，导入后要在这台电脑上填写。' })
        if (provider?.headerKeys.length) notes.push({ code: 'credential-missing', message: `请求头 ${provider.headerKeys.join('、')} 的值不会随配置文件过来。` })
      }
    }
    if (category === 'mcpServers') {
      const server = bundle.mcpServers.find((entry) => entry.sourceId === item.sourceId)
      if (!server) return notes
      const keys = server.transport.type === 'stdio' ? server.transport.envKeys : server.transport.headerKeys
      notes.push({ code: 'detail', message: detail(server.transport.type === 'stdio' ? `命令：${[server.transport.command, ...server.transport.args].join(' ')}` : `地址：${server.transport.url}`) })
      const target = match.targetId ? this.deps.mcp.list().find((entry) => entry.name === match.targetId) : null
      // The file omitted the arguments or path, so an existing local server stands with its values.
      const keepLocal = Boolean(server.needsCompletion && target)
      if (server.needsCompletion) notes.push({ code: 'needs-completion', message: keepLocal ? '启动参数或地址路径无法安全迁移，导入时会保留这台电脑上的 MCP 及其已保存的值；请在这里补全后再启用。' : '启动参数或地址路径不会随文件迁移，导入后会先停用，请补全后再启用。' })
      if (server.transport.type === 'stdio' && server.transport.cwd) {
        const targetCwd = target?.transport.type === 'stdio' ? target.transport.cwd : null
        if (this.isDirectory(server.transport.cwd)) notes.push({ code: 'path-missing', message: '工作目录在这台电脑上也存在，留空会直接使用它。' })
        else if (targetCwd && this.isDirectory(targetCwd)) notes.push({ code: 'path-missing', message: '工作目录没有映射时会沿用这台电脑上已有的目录。' })
        else notes.push({ code: 'path-missing', message: '工作目录没有映射时会改为不指定，服务器会先停用。' })
      }
      if (keepLocal) return notes
      const kept = target ? this.deps.mcp.resolve(target.name) : null
      const unchanged = target != null && sameTransport(target.transport, server.transport)
      if (keys.length && target && kept && keys.every((key) => keyPresent(kept, key)) && unchanged) notes.push({ code: 'credential-preserved', message: '沿用这台电脑上已保存的环境变量或请求头。' })
      else if (keys.length) notes.push({ code: 'credential-missing', message: '环境变量或请求头的值不会随配置文件过来，导入后会先停用，补上再启用。' })
      if (!unchanged) notes.push({ code: 'transport-disabled', message: '导入后会先停用，请在这台电脑的 MCP 设置里检查并启用。' })
    }
    if (category === 'agents') {
      const agent = bundle.agents.find((entry) => entry.sourceId === item.sourceId)
      if (!agent) return notes
      notes.push({ code: 'needs-completion', message: '说明和指令不会随文件迁移，导入后请在这台电脑上补全。' })
      notes.push({ code: 'unsupported', message: '技能引用不会随智能体导入，需要在这台电脑上重新选择。' })
      const referenced = [
        ...(agent.fields.modelProvider ? [agent.fields.modelProvider] : []),
        ...(agent.fields.callableProfiles ?? []),
        ...(agent.fields.callableSquads ?? []),
        ...(agent.fields.mcpServers ?? [])
      ]
      if (referenced.length) notes.push({ code: 'dependency-missing', message: '导入时会检查它引用的服务商、智能体、团队和 MCP；缺失的引用会去掉。' })
      if (agent.fields.projectPaths?.length) {
        const allMissing = agent.fields.projectPaths.every((path) => !this.isDirectory(path))
        const target = match.targetId ? this.deps.profiles.saved(match.targetId) : null
        const keepsLocal = allMissing && Boolean(target?.projectPaths?.length)
        notes.push({ code: 'path-missing', message: keepsLocal ? '项目目录没有映射时会沿用这台电脑上已有的项目目录。' : '没有重新选择的项目目录不会导入；新建的智能体会少一个目录。' })
      }
    }
    if (category === 'squads' || category === 'discussionPresets') {
      notes.push({ code: 'needs-completion', message: '说明、要求和成员角色不会随文件迁移，导入后请在这台电脑上补全。' })
      notes.push({ code: 'dependency-missing', message: '成员的智能体和服务商会对应到本机的条目；找不到的会留空。' })
    }
    if (category === 'chatCommands') {
      const command = bundle.chatCommands.find((entry) => entry.sourceId === item.sourceId)
      const target = match.targetId ? this.deps.chatCommands.list().find((entry) => entry.id === match.targetId) : null
      if (match.action === 'create') notes.push({ code: 'needs-completion', message: '提示词不会随文件迁移；请在这里填写，未填写时这条命令会跳过。' })
      else notes.push({ code: 'needs-completion', message: '提示词不会随文件迁移；会沿用这台电脑上这条命令已有的提示词。' })
      const path = command?.fields.projectPath
      if (path) {
        const keepsLocal = Boolean(target?.projectPath && this.isDirectory(target.projectPath))
        notes.push({
          code: 'path-missing',
          message: this.isDirectory(path)
            ? '项目目录在这台电脑上也存在，留空会直接使用它。'
            : keepsLocal
              ? '项目目录没有映射时会沿用这台电脑上已有的项目目录。'
              : '项目目录没有映射时会跳过这条命令，不会变成所有会话可用。'
        })
      }
    }
    return notes
  }

  private pathsOf(bundle: Bundle): ConfigTransferPreview['paths'] {
    const paths: ConfigTransferPreview['paths'] = []
    const add = (path: string, kind: 'project' | 'working-directory', category: ConfigTransferCategory, sourceId: string, ownerName: string) => {
      if (paths.some((entry) => entry.path === path && entry.category === category && entry.sourceId === sourceId)) return
      const exists = this.isDirectory(path)
      if (exists) {
        paths.push({ path, kind, category, sourceId, ownerName, exists, blankEffect: '留空会直接使用这个路径。' })
        return
      }
      const blankEffect = category === 'chatCommands'
        ? '留空时这条命令会跳过，不会变成所有会话可用。'
        : category === 'mcpServers'
          ? '留空时这个 MCP 会不指定工作目录导入，并先停用。'
          : '留空时这个项目目录不会导入；已有的智能体可能保留本机路径。'
      paths.push({ path, kind, category, sourceId, ownerName, exists, blankEffect })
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
      if (kept.length !== projectPaths.length && kept.length === 0 && previous?.projectPaths?.length) {
        // None of the file's folders is usable here, so an update keeps the folders this computer
        // already has rather than wiping them because a path could not be mapped.
        projectPaths = previous.projectPaths
        note('path-missing', `智能体「${source.name}」的项目目录没有映射，已保留这台电脑上已有的项目目录。`)
      } else {
        if (kept.length !== projectPaths.length) note('path-missing', `智能体「${source.name}」的部分项目目录没有映射，已去掉。`)
        projectPaths = kept
      }
    }
    // Skills name this home's repositories; an update keeps the ones it already chose.
    const skills = previous?.skills ?? null
    return {
      name: source.name,
      // Free text never travels; an update keeps what this computer already has.
      description: previous?.description ?? '',
      instructions: previous?.instructions ?? '',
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
        // A role is free text and never travels; an update keeps this member's own.
        role: before?.role ?? '',
        profileId,
        ...(modelProvider ? { modelProvider } : { modelProvider: undefined })
      }
    })
    return {
      ...squad.fields,
      description: previous?.description ?? '',
      instructions: previous?.instructions ?? '',
      members,
      leaderId: ids.get(squad.fields.leaderId) ?? members.find((member) => member.id === previous?.leaderId)?.id ?? members[0]?.id ?? squad.fields.leaderId
    }
  }

  private presetFields(preset: ConfigTransferDiscussionPreset, previous: DiscussionPreset | null, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void): PresetFieldValues {
    // A role follows its member: through reordering, insertion and deletion, an existing member is
    // found by the identity this computer can verify (a mapped saved agent, else its name), never by
    // its place in the list. Missing or ambiguous identity leaves the safe default, no role.
    type PreviousMember = DiscussionPreset['members'][number]
    const byProfile = new Map<string, PreviousMember[]>()
    const byName = new Map<string, PreviousMember[]>()
    const add = (map: Map<string, PreviousMember[]>, key: string, member: PreviousMember) => {
      const found = map.get(key)
      if (found) found.push(member)
      else map.set(key, [member])
    }
    for (const member of previous?.members ?? []) {
      if (member.profileId) add(byProfile, member.profileId, member)
      add(byName, configTransferNameKey(member.name), member)
    }
    const used = new Set<PreviousMember>()
    let unmatched = 0
    const members = preset.fields.members.map((member) => {
      const profileId = member.profileId ? agents.get(member.profileId) : undefined
      if (member.profileId && !profileId) note('dependency-missing', `群聊配置「${preset.fields.name}」的成员没有对应智能体，已改为独立成员。`)
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', `群聊配置「${preset.fields.name}」的成员服务商没有对应条目，已改为自带账号。`)
      const profileCandidates = (profileId ? byProfile.get(profileId) : undefined)?.filter((each) => !used.has(each)) ?? []
      const nameCandidates = (byName.get(configTransferNameKey(member.name)) ?? []).filter((each) => !used.has(each))
      let before = profileCandidates.length === 1 ? profileCandidates[0] : undefined
      if (!before && nameCandidates.length === 1) before = nameCandidates[0]
      if (before) used.add(before)
      else if (previous) unmatched += 1
      return {
        ...member,
        role: before?.role ?? '',
        ...(profileId ? { profileId } : { profileId: undefined }),
        ...(modelProvider ? { modelProvider } : { modelProvider: undefined })
      }
    })
    if (unmatched > 0) note('needs-completion', `群聊配置「${preset.fields.name}」有成员没有唯一对应到这台电脑上已有的成员，角色已留空；请在这里补全。`)
    return {
      ...preset.fields,
      description: previous?.description ?? '',
      requirements: previous?.requirements ?? DEFAULT_DISCUSSION_REQUIREMENTS,
      members
    }
  }
}

function keyPresent(server: ResolvedMcpServer, key: string): boolean {
  return server.transport.type === 'stdio' ? server.transport.env[key] !== undefined : server.transport.headers[key] !== undefined
}

function safeAgentFields(profile: AgentProfile, notes: ConfigTransferNote[]): TransferAgentFields {
  const omitted = [profile.description?.trim() ? '说明' : '', profile.instructions?.trim() ? '指令' : ''].filter(Boolean)
  if (omitted.length) notes.push({ code: 'needs-completion', message: `智能体「${profile.name}」的${omitted.join('和')}是自由文本，不会写入文件；导入后请在这台电脑上补全。` })
  if (profile.skills?.length) notes.push({ code: 'unsupported', message: `智能体「${profile.name}」的技能引用不会随文件迁移，请在这台电脑上重新选择。` })
  return {
    name: profile.name,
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
  if (squad.description?.trim() || squad.instructions?.trim() || squad.members.some((member) => member.role?.trim())) {
    notes.push({ code: 'needs-completion', message: `团队「${squad.name}」的说明、指令或成员角色是自由文本，不会写入文件；导入后请在这台电脑上补全。` })
  }
  return {
    name: squad.name,
    leaderId: squad.leaderId,
    members: squad.members.map((member) => ({
      id: member.id,
      name: member.name,
      agent: member.agent,
      capability: member.capability,
      model: member.model,
      effort: member.effort,
      ...(member.profileId !== undefined ? { profileId: member.profileId } : {}),
      ...(member.modelProvider !== undefined ? { modelProvider: member.modelProvider } : {}),
      ...(member.permissionMode !== undefined ? { permissionMode: member.permissionMode } : {})
    }))
  }
}

function safePresetFields(preset: DiscussionPreset, notes: ConfigTransferNote[]): TransferPresetFields {
  if (preset.description?.trim() || preset.requirements?.trim() || preset.members.some((member) => member.role?.trim())) {
    notes.push({ code: 'needs-completion', message: `群聊配置「${preset.name}」的说明、要求或成员角色是自由文本，不会写入文件；导入后请在这台电脑上补全。` })
  }
  return {
    name: preset.name,
    chair: preset.chair,
    format: preset.format,
    maxRounds: preset.maxRounds,
    anonymous: preset.anonymous,
    members: preset.members.map((member) => ({
      agent: member.agent,
      name: member.name,
      ...(member.profileId !== undefined ? { profileId: member.profileId } : {}),
      ...(member.modelProvider !== undefined ? { modelProvider: member.modelProvider } : {}),
      ...(member.model !== undefined ? { model: member.model } : {}),
      ...(member.effort !== undefined ? { effort: member.effort } : {}),
      ...(member.permissionMode !== undefined ? { permissionMode: member.permissionMode } : {})
    }))
  }
}

function safeCommandFields(command: SavedChatCommand, notes: ConfigTransferNote[]): ConfigTransferChatCommand['fields'] {
  notes.push({ code: 'needs-completion', message: `聊天命令 /${command.name} 的提示词是自由文本，不会写入文件；在新电脑的预览里填写后才能导入。` })
  if (command.description?.trim()) notes.push({ code: 'needs-completion', message: `聊天命令 /${command.name} 的说明是自由文本，不会写入文件。` })
  return { name: command.name, projectPath: command.projectPath }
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
