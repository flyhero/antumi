import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import {
  AgentProfileFields,
  ChatCommandFields,
  ConfigTransferBundle,
  ConfigTransferChatCommand,
  ConfigTransferDiscussionPreset,
  ConfigTransferMcpServer,
  ConfigTransferMcpTransport,
  ConfigTransferModelProvider,
  ConfigTransferSquad,
  CONFIG_TRANSFER_KIND,
  CONFIG_TRANSFER_MAX_BYTES,
  CONFIG_TRANSFER_SCHEMA_VERSION,
  DEFAULT_DISCUSSION_REQUIREMENTS,
  agentMode,
  configTransferCommandKey,
  configTransferNameKey,
  delegatesUnattended,
  savesMemoryDirectly,
  unsafeConfigTransferPath,
  DiscussionPresetFields,
  MODEL_PROVIDER_PRESETS,
  SquadFields,
  type AgentProfile,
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
import type { McpServerStore } from './mcp-servers'
import type { ModelProviderStore } from './model-providers'
import { Rejection } from './rejection'
import type { SquadService } from './squad-service'

type Bundle = z.infer<typeof ConfigTransferBundle>
type AgentFields = z.input<typeof AgentProfileFields>
type SquadFieldValues = z.input<typeof SquadFields>
type PresetFieldValues = z.input<typeof DiscussionPresetFields>
type CommandFieldValues = z.input<typeof ChatCommandFields>
type ImportRequest = {
  token: string
  conflicts?: ConfigTransferConflictResolution[]
  pathMappings?: ConfigTransferPathMapping[]
  completions?: Array<{ sourceId: string; prompt: string }>
}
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

// A safety net on the structured transport fields, never the contract: free text is not carried at
// all, and an opaque token in a URL path or a positional argument is dropped structurally below.
function looksSecret(value: string): boolean {
  return SECRET_TEXT.some((pattern) => pattern.test(value))
}

// A display name is kept as it is unless it plainly carries a credential: the name is what a person
// recognizes an entry by, so the default is to keep it. This is a heuristic with a known boundary,
// not a promise that every string is classified: an unrecognized secret can still look like a name.
const safeName = (name: string): boolean => !looksSecret(name)

// A file may name a URL only to be read; none of it is ever kept. A plain http(s) origin without
// credentials, query or fragment is what a receiving home could reach.
function transferUrlProblem(text: string): 'secret' | 'unsafe' | null {
  if (looksSecret(text)) return 'secret'
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return 'unsafe'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'unsafe'
  if (url.username || url.password) return 'secret'
  if (url.search || url.hash) return 'unsafe'
  return null
}

type TransportProblem = 'secret' | 'unsafe' | null

// A command's positional arguments, an address and a header name are opaque. None of them travel;
// the target adds them back, and the server waits disabled until it has.
function projectTransport(transport: McpServer['transport']): { transport: ConfigTransferMcpTransport; dropped: boolean } {
  if (transport.type === 'stdio') return { transport: { type: 'stdio', command: transport.command, args: [], cwd: transport.cwd, envKeys: transport.envKeys }, dropped: transport.args.length > 0 }
  return { transport: { type: 'http', url: null, headerCount: transport.headerKeys.length }, dropped: true }
}

// A file is untrusted: only the shape of its transport is kept, never an address or argument it
// names. A value that looks like a credential keeps the whole server out.
function sanitizeTransport(transport: ConfigTransferMcpTransport): { transport?: ConfigTransferMcpTransport; dropped: boolean; problem: TransportProblem } {
  if (transport.type === 'stdio') {
    const problem = [transport.command, ...transport.args, transport.cwd ?? ''].some((text) => looksSecret(text)) ? 'secret' : null
    if (problem) return { dropped: false, problem }
    return { transport: { type: 'stdio', command: transport.command, args: [], cwd: transport.cwd, envKeys: transport.envKeys }, dropped: transport.args.length > 0, problem: null }
  }
  if (transport.url !== null) {
    const problem = transferUrlProblem(transport.url)
    if (problem) return { dropped: false, problem }
  }
  return { transport: { type: 'http', url: null, headerCount: transport.headerCount }, dropped: true, problem: null }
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

// The structured part of a provider. A preset comes from this app's own table, addresses and models
// alike; a custom provider's address is opaque free text, so none of it travels and the target must
// add it back. Model labels are free text, so only ids travel.
type ProviderProjection = Pick<ConfigTransferModelProvider, 'preset' | 'anthropic' | 'openai' | 'gemini' | 'models' | 'defaultModel' | 'smallModel' | 'modelsFromPreset' | 'needsCompletion'>
function projectProvider(provider: Pick<ModelProvider, 'preset' | 'anthropic' | 'openai' | 'gemini' | 'models' | 'defaultModel' | 'smallModel'>): ProviderProjection {
  if (provider.preset === 'custom') {
    return {
      preset: 'custom', anthropic: null, openai: null, gemini: null,
      models: provider.models.map((model) => ({ ...model, label: null })),
      defaultModel: provider.defaultModel,
      smallModel: provider.smallModel,
      modelsFromPreset: false,
      needsCompletion: true
    }
  }
  const preset = MODEL_PROVIDER_PRESETS[provider.preset]
  const ids = preset.models.map((model) => model.id)
  return {
    preset: provider.preset,
    anthropic: preset.anthropic,
    openai: preset.openai,
    gemini: null,
    models: [...preset.models],
    defaultModel: ids.includes(provider.defaultModel) ? provider.defaultModel : preset.defaultModel,
    smallModel: ids.includes(provider.smallModel) ? provider.smallModel : preset.smallModel,
    modelsFromPreset: true,
    needsCompletion: false
  }
}

function addressesOf(provider: Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'>): string {
  return JSON.stringify([provider.anthropic?.baseUrl ?? null, provider.openai?.chatUrl ?? null, provider.openai?.responsesUrl ?? null, provider.gemini?.baseUrl ?? null])
}

const Entry = z.object({ category: z.string(), targetId: z.string(), name: z.string() })
const ImportFile = z.object({ version: z.literal(1), entries: z.record(z.string(), Entry) })
type Entry = z.infer<typeof Entry>

const entryKey = (category: string, sourceId: string) => `${category}:${sourceId}`
const sameName = (left: string, right: string) => configTransferNameKey(left) === configTransferNameKey(right)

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
  mcp: Pick<McpServerStore, 'list' | 'importServer'>
  registry: ConfigImportStore
  version?: string
  platform?: string
  now?: () => number
  // Only a folder the user picked here is ever checked on disk; a path named by the file never is.
  isDirectory?: (path: string) => boolean
}

type Match<T> = { action: ConfigTransferAction; target: T | null }
type Pending = { at: number; bundle: Bundle; notes: ConfigTransferNote[]; signature: string; mappings: ReadonlyMap<string, string> }

// One chat command's fate under a set of folder mappings. The preview and the import both read this
// one plan, so a mapping cannot make the confirmation decide differently from what was shown.
type CommandPlan = {
  action: ConfigTransferAction
  target: SavedChatCommand | null
  path: string | null
  usable: boolean
  keptPath: boolean
  collision: boolean
}

// A store's message may quote a value from the file. Failures are reported by their stable reason
// only, so a diagnostic cannot repeat a name or a secret the file carried.
const failure = (error: unknown) => error instanceof Rejection ? error.reason : 'unexpected'

// Carries settings between two Antumi homes. Export projects only safe fields; preview parses and
// compares without running or looking up anything; import keeps the target's credentials and
// rewrites ids so one home's references point at this home's entries.
export class ConfigTransferService {
  private readonly pending = new Map<string, Pending>()
  private importing = false
  constructor(private readonly deps: ConfigTransferDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  // Only a folder the user picked on this computer is checked. A folder named by the file is
  // untrusted and is never looked up: a share, a device path or a link could reach anywhere.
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

  // The folders this home already has saved, told from its own stores alone. A path a file names is
  // compared with these, never looked up.
  private projectPaths(): Set<string> {
    const paths = new Set<string>()
    for (const command of this.deps.chatCommands.list()) if (command.projectPath) paths.add(command.projectPath)
    for (const profile of this.deps.profiles.list()) for (const path of profile.projectPaths ?? []) paths.add(path)
    return paths
  }

  private pathMappings(bundle: Bundle, entries: readonly ConfigTransferPathMapping[] = []): Map<string, string> {
    const paths = new Set(this.pathsOf(bundle).map((entry) => entry.path))
    const mappings = new Map<string, string>()
    for (const { from, to } of entries) {
      if (!paths.has(from)) continue
      if (unsafeConfigTransferPath(to) || !isAbsolute(to)) {
        throw new Rejection('config-transfer-path-invalid', '请选择这台电脑上的绝对目录')
      }
      const previous = mappings.get(from)
      if (previous !== undefined && previous !== to) {
        throw new Rejection('config-transfer-path-conflict', '同一个来源目录只能选择一个目标目录')
      }
      mappings.set(from, to)
    }
    return mappings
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
      if (groupName && !safeGroup) notes.push({ code: 'secret-excluded', message: '智能体的分组名疑似包含凭据，未写入导出文件。' })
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
      const projected = projectProvider(provider)
      const headerCount = Object.keys(provider.headers ?? {}).length
      if (projected.needsCompletion) notes.push({ code: 'needs-completion', message: '服务商的地址是自由文本，不会写入文件；导入后若本机没有同名服务商，请在本机新建并填写地址。' })
      if (headerCount > 0) notes.push({ code: 'needs-completion', message: `服务商有 ${headerCount} 项请求头的名称和值不会写入文件；本机已保存的会保留，其余请在本机填写。` })
      return {
        sourceId: provider.id,
        name: provider.name,
        ...projected,
        agents: provider.agents,
        headerCount,
        smallJobs: provider.smallJobs,
        newApiThreshold: provider.newApiThreshold
      }
    })
    const mcpCandidates = wanted.has('mcpServers') ? this.deps.mcp.list() : []
    const namedServers = mcpCandidates.filter((server) => safeName(server.name))
    namesExcluded(mcpCandidates.length - namedServers.length, 'MCP')
    const distinctServers = uniqueBy(namedServers, (server) => server.name)
    duplicatesSkipped(distinctServers.dropped, 'MCP')
    const mcpServers = distinctServers.kept.flatMap((server): ConfigTransferMcpServer[] => {
      const problem = server.transport.type === 'stdio'
        ? ([server.transport.command, ...server.transport.args, server.transport.cwd ?? ''].some((text) => looksSecret(text)) ? 'secret' : null)
        : transferUrlProblem(server.transport.url)
      if (problem) {
        notes.push({ code: problem === 'secret' ? 'secret-excluded' : 'unsupported', message: problem === 'secret' ? 'MCP 服务器的命令或地址里疑似带凭据，整条未导出。' : 'MCP 服务器的地址不是可迁移的 http(s) 地址，整条未导出。' })
        return []
      }
      const projected = projectTransport(server.transport)
      if (projected.transport.type === 'http') notes.push({ code: 'needs-completion', message: 'MCP 服务器的地址是自由文本，不会写入文件；导入后若本机没有同名服务器，请在本机新建。' })
      else if (projected.dropped) notes.push({ code: 'needs-completion', message: 'MCP 服务器的启动参数不会写入文件；导入后请在这台电脑上补全再启用。' })
      return [{ sourceId: server.name, name: server.name, enabled: server.enabled, agents: server.agents, transport: projected.transport, needsCompletion: projected.dropped }]
    })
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

  preview(content: string, options: { pathMappings?: ConfigTransferPathMapping[] } = {}): ConfigTransferPreview {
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
    const mappings = this.pathMappings(bundle, options.pathMappings)
    const commands = this.planCommands(bundle, mappings)
    const items: ConfigTransferPreviewItem[] = []
    // Only notes this home derives from the bundle's structure are shown. A note message supplied
    // by the file is free text and never echoed: it could carry anything.
    const notes: ConfigTransferNote[] = [...this.completionNotes(bundle), ...sanitized.notes]
    for (const category of ['modelProviders', 'mcpServers', 'agents', 'squads', 'discussionPresets', 'chatCommands'] as const) {
      if (category === 'chatCommands') {
        for (const command of bundle.chatCommands) {
          const plan = commands.get(command.sourceId)
          if (!plan) continue
          const collision = plan.collision
          items.push({
            category,
            sourceId: command.sourceId,
            name: command.fields.name,
            action: collision ? 'conflict' : plan.action,
            targetId: plan.target?.id ?? null,
            needsPrompt: !collision && plan.usable && plan.action === 'create',
            ...(!collision && !plan.usable ? { skipReason: 'path-missing' as const } : {}),
            notes: [
              ...(collision ? [{ code: 'path-conflict' as const, message: '多个命令会写入相同条目或占用同一项目内的名称，请调整路径映射或在本机处理重名。' }] : []),
              ...this.commandNotes(plan)
            ]
          })
        }
        continue
      }
      for (const item of this.itemsOf(bundle, category)) {
        const match = this.match(category, item.sourceId, item.name)
        const incomplete = this.needsCompletion(bundle, category, item.sourceId, match.targetId)
        items.push({ category, sourceId: item.sourceId, name: item.name, action: match.action, targetId: match.targetId, needsPrompt: false, ...(incomplete ? { skipReason: 'needs-completion' as const } : {}), notes: this.actionNotes(bundle, category, item, match) })
      }
    }
    const paths = this.pathsOf(bundle)
    this.prune()
    const token = randomUUID()
    this.pending.set(token, { at: this.now(), bundle, notes: sanitized.notes, signature: this.signature(), mappings })
    return {
      token, schemaVersion: bundle.schemaVersion, createdAt: bundle.createdAt, source: bundle.source,
      items, paths, notes: notes.slice(0, 500)
    }
  }

  async import(request: ImportRequest): Promise<ConfigTransferImportResult> {
    if (this.importing) throw new Rejection('config-transfer-preview-stale', '正在导入另一份配置，请稍后更新预览')
    this.importing = true
    try {
      return await this.apply(request)
    } finally {
      this.importing = false
    }
  }

  private async apply(request: ImportRequest): Promise<ConfigTransferImportResult> {
    const pending = this.pending.get(request.token)
    if (!pending) throw new Rejection('config-transfer-preview-gone', '预览已过期，请重新选择配置文件')
    if (this.now() - pending.at > TTL) { this.pending.delete(request.token); throw new Rejection('config-transfer-preview-gone', '预览已过期，请重新选择配置文件') }
    if (pending.signature !== this.signature()) { this.pending.delete(request.token); throw new Rejection('config-transfer-preview-stale', '本机配置在预览后改过了，请重新预览再导入') }
    const bundle = pending.bundle
    const mappings = this.pathMappings(bundle, request.pathMappings)
    if (mappings.size !== pending.mappings.size || [...mappings].some(([from, to]) => pending.mappings.get(from) !== to)) {
      throw new Rejection('config-transfer-preview-stale', '目录映射在预览后改过了，请重新预览再导入')
    }
    // The same plan the preview showed. A mapping that sends two commands to one project cannot be
    // applied both ways; it is refused before anything is written.
    const commands = this.planCommands(bundle, mappings)
    if ([...commands.values()].some((plan) => plan.collision)) throw new Rejection('config-transfer-path-conflict', '聊天命令映射后有冲突，请调整路径映射或在本机处理重名')
    // Only destinations explicitly selected on this machine reach the filesystem.
    for (const to of new Set(mappings.values())) {
      if (!this.isDirectory(to)) throw new Rejection('config-transfer-path-invalid', '所选目录不是这台电脑上的本地文件夹，请重新选择')
    }
    this.pending.delete(request.token)
    const choices = new Map((request.conflicts ?? []).map((entry) => [entryKey(entry.category, entry.sourceId), entry.choice]))
    // Prompts the user typed here travel with this confirmation only. A completion for a sourceId the
    // bundle does not hold is ignored: it cannot name a command this file brought.
    const prompts = new Map((request.completions ?? []).map((entry) => [entry.sourceId, entry.prompt]))
    const result: ConfigTransferImportResult = { imported: [], skipped: [], failed: [], notes: [...this.completionNotes(bundle), ...pending.notes] }
    const note = (code: ConfigTransferNote['code'], message: string) => { if (result.notes.length < 500) result.notes.push({ code, message }) }
    const local = this.projectPaths()
    // A folder is taken only from the user's mapping or from this home's own saved configuration.
    // The file's path is never looked up.
    const move = (path: string): string | null => mappings.get(path) ?? (local.has(path) ? path : null)
    const providerMap = new Map<string, string>()
    const mcpMap = new Map<string, string>()
    const agentMap = new Map<string, string>()
    const squadMap = new Map<string, string>()

    for (const command of bundle.chatCommands) {
      const plan = commands.get(command.sourceId)
      if (!plan) continue
      const target = plan.target
      const choice = choices.get(entryKey('chatCommands', command.sourceId))
      if (plan.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'conflict-kept' })
        continue
      }
      // A mapped or already-saved folder. A command limited to a folder never becomes one for every
      // conversation because its folder could not be found.
      if (!plan.usable) {
        result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'path-missing' })
        note('path-missing', '聊天命令的项目目录没有映射，已跳过这条命令。')
        continue
      }
      const projectPath = plan.path
      if (plan.keptPath) note('path-missing', '聊天命令的项目目录没有映射，已沿用本机已有的项目目录。')
      if (!target) {
        // The file never carries a prompt. A prompt the user types here is the only thing that can
        // make a new command runnable; without one nothing is written.
        const prompt = prompts.get(command.sourceId)?.trim()
        if (!prompt) {
          result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'needs-completion' })
          note('needs-completion', '聊天命令还没有在这台电脑上填写提示词，已跳过。')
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

    for (const provider of bundle.modelProviders) {
      const match = this.providerMatch(provider)
      const choice = choices.get(entryKey('modelProviders', provider.sourceId))
      if (provider.needsCompletion) {
        // A custom address never travels. Rewriting the local entry would drop the key saved for
        // the address it has, so the local entry stands; without one, nothing is created.
        if (match.target) {
          result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, reason: 'needs-completion' })
          if (match.target.preset === provider.preset) providerMap.set(provider.sourceId, match.target.id)
          note('needs-completion', '服务商的地址不会随文件迁移，已保留这台电脑上的设置；请在这里补全地址。')
        } else {
          result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, reason: 'needs-completion' })
          note('needs-completion', '服务商的地址不会随文件迁移，已跳过；请在本机的模型服务商设置里新建并填写地址。')
        }
        continue
      }
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, reason: 'conflict-kept' })
        // Keeping a same-named entry resolves references for this import only.
        if (match.target) providerMap.set(provider.sourceId, match.target.id)
        continue
      }
      try {
        const sameAddress = match.target !== null && addressesOf(match.target) === addressesOf(provider)
        const saved = await this.deps.providers.save(providerInput(provider, match.target?.id ?? null, match.target, sameAddress), { allowMissingKey: true })
        providerMap.set(provider.sourceId, saved.id)
        this.deps.registry.set('modelProviders', provider.sourceId, saved.id, saved.name)
        result.imported.push({ category: 'modelProviders', sourceId: provider.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
        if (!saved.hasKey) note('credential-missing', '服务商需要在这台电脑上重新填写 API Key。')
        else if (match.target && !sameAddress) note('credential-missing', '服务商的地址变了，需要重新填写 API Key。')
        else if (match.target) note('credential-preserved', '服务商沿用这台电脑上已保存的 API Key。')
        const localHeaders = sameAddress ? Object.keys(match.target?.headers ?? {}).length : 0
        const missingHeaders = Math.max(0, provider.headerCount - localHeaders)
        if (missingHeaders > 0) note('credential-missing', `服务商有 ${missingHeaders} 项请求头需要在这台电脑上填写。`)
      } catch (error) {
        result.failed.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, error: failure(error) })
      }
    }

    for (const server of bundle.mcpServers) {
      const match = this.mcpMatch(server)
      const choice = choices.get(entryKey('mcpServers', server.sourceId))
      if (server.transport.type === 'http') {
        // The address is free text and never travels. A local server keeps its own address and
        // secrets; without one, there is nothing safe to create.
        if (match.target) {
          result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, name: server.name, reason: 'needs-completion' })
          if (match.target.transport.type === 'http') mcpMap.set(server.sourceId, match.target.name)
          note('needs-completion', 'MCP 服务器的地址不会随文件迁移，已保留这台电脑上的设置；请在这里补全。')
        } else {
          result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, name: server.name, reason: 'needs-completion' })
          note('needs-completion', 'MCP 服务器的地址不会随文件迁移，已跳过；请在本机的 MCP 设置里新建。')
        }
        continue
      }
      if (server.needsCompletion && match.target) {
        // The file omits the command's arguments. Rewriting the local server would drop the secrets
        // saved for the command it has, so the local one stands.
        result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, name: server.name, reason: 'needs-completion' })
        if (match.target.transport.type === 'stdio') mcpMap.set(server.sourceId, match.target.name)
        note('needs-completion', 'MCP 服务器的启动参数不会随文件迁移，已保留这台电脑上的设置；请在这里补全。')
        continue
      }
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'mcpServers', sourceId: server.sourceId, name: server.name, reason: 'conflict-kept' })
        if (match.target) mcpMap.set(server.sourceId, match.target.name)
        continue
      }
      try {
        const targetName = match.target?.name ?? server.name
        let transport = server.transport
        if (server.transport.cwd !== null) {
          const resolved = mappings.get(server.transport.cwd)
          const targetCwd = match.target?.transport.type === 'stdio' ? match.target.transport.cwd : null
          const sameCommand = match.target?.transport.type === 'stdio' && match.target.transport.command === server.transport.command && sameArgs(match.target.transport.args, server.transport.args)
          if (resolved) transport = { ...server.transport, cwd: resolved }
          // An existing folder this computer already uses stands rather than becoming none.
          else if (targetCwd && sameCommand) {
            transport = { ...server.transport, cwd: targetCwd }
            if (targetCwd !== server.transport.cwd) note('path-missing', 'MCP 工作目录没有映射，已沿用这台电脑上已有的目录。')
          } else {
            transport = { ...server.transport, cwd: null }
            note('path-missing', 'MCP 服务器的工作目录没有映射，已改为不指定，服务器会先停用。')
          }
        }
        // The file's own enabled flag never turns a server on: a new or changed one waits, disabled,
        // for the user to check it in the MCP settings. An incomplete transport also never inherits
        // this home's secrets, which were saved for a command the file did not carry.
        const saved: { server: McpServer; missing: string[] } = await this.deps.mcp.importServer({ name: targetName, enabled: false, agents: server.agents, transport, incomplete: server.needsCompletion })
        mcpMap.set(server.sourceId, saved.server.name)
        this.deps.registry.set('mcpServers', server.sourceId, saved.server.name, saved.server.name)
        result.imported.push({ category: 'mcpServers', sourceId: server.sourceId, targetId: saved.server.name, action: match.target ? 'updated' : 'created' })
        if (server.needsCompletion) note('needs-completion', 'MCP 服务器的启动参数不会随文件迁移，已先停用，请补全后再启用。')
        if (saved.missing.length) note('credential-missing', `MCP 缺少 ${saved.missing.length} 项本机值，已先停用，请补全后再启用。`)
        else if (match.target && saved.server.enabled) note('credential-preserved', 'MCP 服务器沿用这台电脑上已保存的环境变量或请求头。')
        if (!saved.server.enabled) note('transport-disabled', 'MCP 服务器导入后先停用，请在这台电脑的 MCP 设置里检查并启用。')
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

    await this.deps.registry.flush()
    return result
  }

  // Re-checked on the importing side too: a hand-edited file is treated as untrusted. Free text is
  // already absent from the schema, and an address, argument or header name is dropped here too.
  private sanitize(bundle: Bundle): { bundle: Bundle; notes: ConfigTransferNote[] } {
    const notes: ConfigTransferNote[] = []
    const namesExcluded = (count: number, label: string) => {
      if (count > 0) notes.push({ code: 'secret-excluded', message: `有 ${count} 个${label}的名称疑似包含凭据，已跳过。` })
    }
    const providerCandidates = bundle.modelProviders
    const namedProviders = providerCandidates.filter((provider) => safeName(provider.name))
    namesExcluded(providerCandidates.length - namedProviders.length, '模型服务商')
    const modelProviders = namedProviders.map((provider): ConfigTransferModelProvider => {
      const projected = projectProvider(provider)
      return { ...provider, ...projected }
    })
    const agentCandidates = bundle.agents
    const namedAgents = agentCandidates.filter((agent) => safeName(agent.fields.name))
    namesExcluded(agentCandidates.length - namedAgents.length, '智能体')
    const agents = namedAgents.map((agent): ConfigTransferAgent => {
      const groupName = agent.groupName && looksSecret(agent.groupName) ? null : agent.groupName
      if (agent.groupName && !groupName) notes.push({ code: 'secret-excluded', message: '智能体的分组名疑似包含凭据，已不导入。' })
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
      const sanitized = sanitizeTransport(server.transport)
      if (sanitized.problem) {
        notes.push({ code: sanitized.problem === 'secret' ? 'secret-excluded' : 'unsupported', message: sanitized.problem === 'secret' ? 'MCP 服务器的命令或地址里疑似带凭据，已跳过。' : 'MCP 服务器的地址不是可迁移的 http(s) 地址，已跳过。' })
        return []
      }
      if (!sanitized.transport) return []
      return [{ ...server, transport: sanitized.transport, needsCompletion: server.needsCompletion || sanitized.dropped }]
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
    if (bundle.modelProviders.some((provider) => provider.needsCompletion)) notes.push({ code: 'needs-completion', message: '部分服务商的地址是自由文本，不会写入文件；本机已有同名时保留本机设置，否则请在本机新建并填写地址。' })
    if (bundle.mcpServers.some((server) => server.transport.type === 'http' || server.needsCompletion)) notes.push({ code: 'needs-completion', message: '部分 MCP 的地址、启动参数或请求头名称不会写入文件；本机已有同名时保留本机设置，否则请在本机新建，导入后先停用。' })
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

  private match(category: ConfigTransferCategory, sourceId: string, name: string): { action: ConfigTransferAction; targetId: string | null } {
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
    if (category === 'modelProviders') return this.deps.providers.list().find((provider) => provider.id === id) ?? null
    const server = this.deps.mcp.list().find((each) => each.name === id)
    return server ? { id: server.name, name: server.name } : null
  }

  private findByName(category: ConfigTransferCategory, name: string): { id: string; name: string } | null {
    const named = <T extends { name: string }>(items: readonly T[]) => items.find((item) => sameName(item.name, name)) ?? null
    if (category === 'agents') return named(this.deps.profiles.list())
    if (category === 'squads') return named(this.deps.squads.list())
    if (category === 'discussionPresets') return named(this.deps.presets.list())
    if (category === 'modelProviders') return named(this.deps.providers.list())
    const server = this.deps.mcp.list().find((item) => item.name === name)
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

  // A chat command is one entry per name and project, global being its own project. A file's command
  // matches only a saved command in the same project (after the user's mapping) or the one its
  // source id already became; a name in another project is another command.
  private planCommands(bundle: Bundle, mappings: Map<string, string>): Map<string, CommandPlan> {
    const local = this.projectPaths()
    const saved = this.deps.chatCommands.list()
    const byId = new Map(saved.map((item) => [item.id, item]))
    const byScope = new Map(saved.map((item) => [configTransferCommandKey(item.name, item.projectPath), item]))
    const plan = new Map<string, CommandPlan>()
    const claimedScopes = new Map<string, string>()
    const claimedTargets = new Map<string, string>()
    for (const command of bundle.chatCommands) {
      const { sourceId, fields: { name, projectPath } } = command
      const entry = this.deps.registry.get('chatCommands', command.sourceId)
      const mapped = entry?.category === 'chatCommands' ? byId.get(entry.targetId) : undefined
      const chosen = projectPath === null ? null : mappings.get(projectPath) ?? (local.has(projectPath) ? projectPath : null)
      const keptPath = projectPath !== null && chosen === null && Boolean(mapped?.projectPath)
      const path = keptPath ? mapped?.projectPath ?? null : chosen
      const usable = projectPath === null || path !== null
      const scope = configTransferCommandKey(name, path)
      const natural = usable ? byScope.get(scope) : undefined
      const target = mapped ?? natural ?? null
      const action = mapped ? 'update' : natural ? 'conflict' : 'create'
      const item: CommandPlan = { action, target, path, usable, keptPath, collision: Boolean(mapped && natural && natural.id !== mapped.id) }
      plan.set(sourceId, item)
      if (!usable) continue
      const claim = (table: Map<string, string>, key: string) => {
        const prior = table.get(key)
        const other = prior ? plan.get(prior) : undefined
        if (other) {
          other.collision = true
          item.collision = true
        } else {
          table.set(key, sourceId)
        }
      }
      claim(claimedScopes, scope)
      if (target) claim(claimedTargets, target.id)
    }
    return plan
  }

  private commandNotes(plan: CommandPlan): ConfigTransferNote[] {
    const notes: ConfigTransferNote[] = []
    if (!plan.usable) {
      notes.push({ code: 'path-missing', message: '项目目录没有映射时会跳过这条命令。' })
      return notes
    }
    if (plan.collision) return notes
    if (plan.action === 'update') notes.push({ code: 'conflict', message: '会更新这台电脑上已有的条目。' })
    if (plan.action === 'conflict') notes.push({ code: 'conflict', message: '这台电脑上同一项目已有同名命令，可选择保留本机或导入覆盖。' })
    if (plan.action === 'create') notes.push({ code: 'needs-completion', message: '提示词不会随文件迁移；请在这里填写，未填写时这条命令会跳过。' })
    else notes.push({ code: 'needs-completion', message: '提示词不会随文件迁移；会沿用这台电脑上这条命令已有的提示词。' })
    if (plan.keptPath) notes.push({ code: 'path-missing', message: '项目目录没有映射，会沿用这台电脑上已有的项目目录。' })
    return notes
  }

  private needsCompletion(bundle: Bundle, category: ConfigTransferCategory, sourceId: string, targetId: string | null): boolean {
    if (category === 'modelProviders') return bundle.modelProviders.some((provider) => provider.sourceId === sourceId && provider.needsCompletion)
    if (category === 'mcpServers') return bundle.mcpServers.some((server) => server.sourceId === sourceId && (server.transport.type === 'http' || (targetId !== null && server.needsCompletion)))
    return false
  }

  private actionNotes(bundle: Bundle, category: ConfigTransferCategory, item: { sourceId: string; name: string }, match: { action: ConfigTransferAction; targetId: string | null }): ConfigTransferNote[] {
    const notes: ConfigTransferNote[] = []
    if (match.action === 'update' && !this.needsCompletion(bundle, category, item.sourceId, match.targetId)) notes.push({ code: 'conflict', message: '会更新这台电脑上已有的条目。' })
    if (match.action === 'conflict' && !this.needsCompletion(bundle, category, item.sourceId, match.targetId)) notes.push({ code: 'conflict', message: '这台电脑上已有同名条目，可选择保留本机或导入覆盖。' })
    if (category === 'modelProviders') {
      const provider = bundle.modelProviders.find((entry) => entry.sourceId === item.sourceId)
      const target = match.targetId ? this.deps.providers.list().find((entry) => entry.id === match.targetId) : null
      if (provider) {
        if (provider.needsCompletion) notes.push({ code: 'needs-completion', message: '地址不会写入文件；有同名条目时会保留这台电脑上的服务商、API Key 和请求头，否则请在本机的服务商设置里新建并填写地址。' })
        if (provider.headerCount > 0) notes.push({ code: 'credential-missing', message: `有 ${provider.headerCount} 项请求头的名称和值不会随文件过来；本机已保存的会保留。` })
        if (!provider.needsCompletion) {
          if (target?.hasKey && addressesOf(target) === addressesOf(provider)) notes.push({ code: 'credential-preserved', message: '沿用这台电脑上已保存的 API Key。' })
          else notes.push({ code: 'credential-missing', message: 'API Key 不会随配置文件过来，导入后要在这台电脑上填写。' })
        }
      }
    }
    if (category === 'mcpServers') {
      const server = bundle.mcpServers.find((entry) => entry.sourceId === item.sourceId)
      if (!server) return notes
      if (server.transport.type === 'stdio') {
        if (server.needsCompletion) notes.push({ code: 'needs-completion', message: '启动参数不会随文件迁移，导入后会先停用，请补全后再启用。' })
        if (server.transport.cwd) notes.push({ code: 'path-missing', message: '工作目录可以在这台电脑上重新选择；没有映射时会沿用本机已有的目录，否则改为不指定并先停用。' })
        if (server.transport.envKeys.length) notes.push({ code: 'credential-missing', message: `有 ${server.transport.envKeys.length} 项环境变量的值不会随配置文件过来。` })
      } else {
        notes.push({ code: 'needs-completion', message: '地址不会写入文件；有同名条目时会保留这台电脑上的 MCP 及其已保存的值，否则请在本机的 MCP 设置里新建。' })
        if (server.transport.headerCount > 0) notes.push({ code: 'credential-missing', message: `有 ${server.transport.headerCount} 项请求头的名称和值不会随文件过来；本机已保存的会保留。` })
      }
    }
    if (category === 'agents') {
      const agent = bundle.agents.find((entry) => entry.sourceId === item.sourceId)
      if (!agent) return notes
      const previous = match.targetId ? this.deps.profiles.saved(match.targetId) : null
      const permissions = importedAgentPermissions(agent.fields, previous)
      if (agentMode(permissions) === 'bypass') notes.push({ code: 'permission-change', message: '导入此配置后，智能体将设为「完全访问」，可无需逐次确认执行操作。' })
      if (delegatesUnattended(permissions)) notes.push({ code: 'permission-change', message: '导入此配置后，智能体将允许无人值守委派。' })
      if (savesMemoryDirectly(permissions)) notes.push({ code: 'permission-change', message: '导入此配置后，智能体可直接写入记忆，无需用户确认。' })
      notes.push({ code: 'needs-completion', message: '说明和指令不会随文件迁移，导入后请在这台电脑上补全。' })
      notes.push({ code: 'unsupported', message: '技能引用不会随智能体导入，需要在这台电脑上重新选择。' })
      const referenced = [
        ...(agent.fields.modelProvider ? [agent.fields.modelProvider] : []),
        ...(agent.fields.callableProfiles ?? []),
        ...(agent.fields.callableSquads ?? []),
        ...(agent.fields.mcpServers ?? [])
      ]
      if (referenced.length) notes.push({ code: 'dependency-missing', message: '导入时会检查它引用的服务商、智能体、团队和 MCP；缺失的引用会去掉。' })
      if (agent.fields.projectPaths?.length) notes.push({ code: 'path-missing', message: '项目目录可以在这台电脑上重新选择；没有映射也没有本机目录时会去掉项目目录。' })
    }
    if (category === 'squads' || category === 'discussionPresets') {
      const entry = bundle[category].find((entry) => entry.sourceId === item.sourceId)
      const fullAccess = entry?.fields.members.filter((member) => member.permissionMode === 'bypass').length ?? 0
      if (fullAccess > 0) notes.push({ code: 'permission-change', message: `导入此配置后，${fullAccess} 名成员的权限模式将设为「完全访问」。` })
      notes.push({ code: 'needs-completion', message: '说明、要求和成员角色不会随文件迁移，导入后请在这台电脑上补全。' })
      notes.push({ code: 'dependency-missing', message: '成员的智能体和服务商会对应到本机的条目；找不到的会留空。' })
    }
    return notes
  }

  private pathsOf(bundle: Bundle): ConfigTransferPreview['paths'] {
    const paths: ConfigTransferPreview['paths'] = []
    const projects = this.projectPaths()
    const add = (path: string, kind: 'project' | 'working-directory', category: ConfigTransferCategory, sourceId: string, ownerName: string) => {
      if (paths.some((entry) => entry.path === path && entry.category === category && entry.sourceId === sourceId)) return
      const known = category === 'mcpServers'
        ? this.mcpMatchForPath(bundle, sourceId, path)
        : projects.has(path)
      const blankEffect = category === 'chatCommands'
        ? '留空时会使用适用的本机项目。没有可用项目时会跳过。'
        : category === 'mcpServers'
          ? '留空时会沿用适用的本机工作目录。没有可用目录时会先停用。'
          : '留空时这个项目目录不会导入；已有的智能体可能保留本机路径。'
      paths.push({ path, kind, category, sourceId, ownerName, known, blankEffect })
    }
    for (const agent of bundle.agents) for (const path of agent.fields.projectPaths ?? []) add(path, 'project', 'agents', agent.sourceId, agent.fields.name)
    for (const command of bundle.chatCommands) if (command.fields.projectPath) add(command.fields.projectPath, 'project', 'chatCommands', command.sourceId, command.fields.name)
    for (const server of bundle.mcpServers) if (server.transport.type === 'stdio' && server.transport.cwd) add(server.transport.cwd, 'working-directory', 'mcpServers', server.sourceId, server.name)
    return paths
  }

  private mcpMatchForPath(bundle: Bundle, sourceId: string, path: string): boolean {
    const imported = bundle.mcpServers.find((server) => server.sourceId === sourceId)
    const local = imported ? this.mcpMatch(imported).target?.transport : undefined
    return local?.type === 'stdio' && local.cwd === path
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
      else { modelProvider = null; note('dependency-missing', '智能体的服务商没有对应条目，已改为自带账号。') }
    }
    let mcpServers = source.mcpServers
    if (mcpServers?.length) {
      // Only a source binding this import verified: a same-named local server the file did not
      // bring in is not silently taken for it.
      const kept = mcpServers.flatMap((name) => { const target = mcp.get(name); return target ? [target] : [] })
      if (kept.length !== mcpServers.length) note('dependency-missing', '智能体引用的部分 MCP 没有对应条目，已去掉。')
      mcpServers = kept
    }
    let projectPaths = source.projectPaths
    if (projectPaths?.length) {
      const kept = projectPaths.flatMap((path) => { const target = move(path); return target ? [target] : [] })
      if (kept.length !== projectPaths.length && kept.length === 0 && previous?.projectPaths?.length) {
        // None of the file's folders is usable here, so an update keeps the folders this computer
        // already has rather than wiping them because a path could not be mapped.
        projectPaths = previous.projectPaths
        note('path-missing', '智能体的项目目录没有映射，已保留这台电脑上已有的项目目录。')
      } else {
        if (kept.length !== projectPaths.length) note('path-missing', '智能体的部分项目目录没有映射，已去掉。')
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
      ...importedAgentPermissions(source, previous),
      skills,
      mcpServers,
      callableProfiles: firstPass ? [] : previous?.callableProfiles ?? [],
      callableSquads: firstPass ? [] : previous?.callableSquads ?? [],
      audience: source.audience,
      ...(projectPaths !== undefined ? { projectPaths } : previous?.projectPaths !== undefined ? { projectPaths: previous.projectPaths } : {}),
      ...(source.coordinator !== undefined ? { coordinator: source.coordinator } : previous?.coordinator !== undefined ? { coordinator: previous.coordinator } : {}),
      ...(source.avatar !== undefined ? { avatar: source.avatar } : previous?.avatar !== undefined ? { avatar: previous.avatar } : {}),
      ...(source.inheritCodingRules !== undefined ? { inheritCodingRules: source.inheritCodingRules } : previous?.inheritCodingRules !== undefined ? { inheritCodingRules: previous.inheritCodingRules } : {})
    }
  }

  // A member is found by the identity this computer can verify: the saved agent its source profile
  // became, then its registry id, then a unique name. A name the file gives to a different known
  // agent than this home's same-named member is not that member, so it inherits no id and no role.
  private previousMember<T extends { name: string; profileId?: string | null; role: string }>(members: readonly T[], incoming: { name: string; profileId?: string | null }, mappedProfile: string | null, used: Set<T>): T | null {
    const available = members.filter((member) => !used.has(member))
    const byProfile = mappedProfile ? available.filter((member) => member.profileId === mappedProfile) : []
    if (byProfile.length === 1) return byProfile[0] ?? null
    const byName = available.filter((member) => sameName(member.name, incoming.name))
    // A known incoming agent and a known, different saved agent under the same name are two agents.
    const compatible = byName.filter((member) => mappedProfile ? member.profileId === mappedProfile : !incoming.profileId && !member.profileId)
    return compatible.length === 1 ? compatible[0] ?? null : null
  }

  private squadFields(squad: ConfigTransferSquad, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void, previous: Squad | null, recordMember: (sourceMemberId: string, targetMemberId: string) => void): SquadFieldValues {
    // A member is found by its source id, never its place in the list, so reordering, adding or
    // dropping one leaves the ids this home gave the others as they were, and the leader too.
    const previousMembers = previous?.members ?? []
    const used = new Set<(typeof previousMembers)[number]>()
    const ids = new Map<string, string>()
    const before = new Map<string, (typeof previousMembers)[number] | null>()
    for (const member of squad.fields.members) {
      const mappedProfile = member.profileId ? agents.get(member.profileId) ?? null : null
      const saved = this.previousMember(previousMembers, member, mappedProfile, used)
      if (saved) used.add(saved)
      const mappedId = this.deps.registry.get('squadMembers', `${squad.sourceId}:${member.id}`)?.targetId
      const id = mappedId ?? saved?.id ?? randomUUID()
      ids.set(member.id, id)
      before.set(member.id, saved)
      recordMember(member.id, id)
    }
    const members = squad.fields.members.map((member) => {
      const id = ids.get(member.id) ?? randomUUID()
      const saved = before.get(member.id) ?? null
      const profileId = member.profileId ? agents.get(member.profileId) ?? null : null
      if (member.profileId && !profileId) note('dependency-missing', '团队的成员没有对应智能体，已改为独立成员。')
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', '团队成员的服务商没有对应条目，已改为自带账号。')
      return {
        ...member,
        id,
        // A role is free text and never travels; an update keeps it only for the same member.
        role: saved?.role ?? '',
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
    // found by the identity this computer can verify (a mapped saved agent, else a unique name),
    // never by its place in the list. A same-named member that the file gives another known agent
    // does not inherit this member's role.
    type PreviousMember = DiscussionPreset['members'][number]
    const members = previous?.members ?? []
    const used = new Set<PreviousMember>()
    let unmatched = 0
    const mappedMembers = preset.fields.members.map((member) => {
      const profileId = member.profileId ? agents.get(member.profileId) : undefined
      if (member.profileId && !profileId) note('dependency-missing', '群聊配置的成员没有对应智能体，已改为独立成员。')
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', '群聊配置的成员服务商没有对应条目，已改为自带账号。')
      const saved = this.previousMember(members, member, profileId ?? null, used)
      if (saved) used.add(saved)
      else if (previous) unmatched += 1
      return {
        ...member,
        role: saved?.role ?? '',
        ...(profileId ? { profileId } : { profileId: undefined }),
        ...(modelProvider ? { modelProvider } : { modelProvider: undefined })
      }
    })
    if (unmatched > 0) note('needs-completion', '群聊配置有成员没有唯一对应到这台电脑上已有的成员，角色已留空；请在这里补全。')
    return {
      ...preset.fields,
      description: previous?.description ?? '',
      requirements: previous?.requirements ?? DEFAULT_DISCUSSION_REQUIREMENTS,
      members: mappedMembers
    }
  }
}

function importedAgentPermissions(source: TransferAgentFields, previous: AgentProfile | null): Pick<TransferAgentFields, 'delegationMode' | 'permissions'> {
  const permissions = source.permissions === undefined ? previous?.permissions : source.permissions
  return { delegationMode: source.delegationMode, ...(permissions !== undefined ? { permissions } : {}) }
}

function safeAgentFields(profile: AgentProfile, notes: ConfigTransferNote[]): TransferAgentFields {
  const omitted = [profile.description?.trim() ? '说明' : '', profile.instructions?.trim() ? '指令' : ''].filter(Boolean)
  if (omitted.length) notes.push({ code: 'needs-completion', message: `智能体的${omitted.join('和')}是自由文本，不会写入文件；导入后请在这台电脑上补全。` })
  if (profile.skills?.length) notes.push({ code: 'unsupported', message: '智能体的技能引用不会随文件迁移，请在这台电脑上重新选择。' })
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
    notes.push({ code: 'needs-completion', message: '团队的说明、指令或成员角色是自由文本，不会写入文件；导入后请在这台电脑上补全。' })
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
    notes.push({ code: 'needs-completion', message: '群聊配置的说明、要求或成员角色是自由文本，不会写入文件；导入后请在这台电脑上补全。' })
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
  notes.push({ code: 'needs-completion', message: '聊天命令的提示词是自由文本，不会写入文件；在新电脑的预览里填写后才能导入。' })
  if (command.description?.trim()) notes.push({ code: 'needs-completion', message: '聊天命令的说明是自由文本，不会写入文件。' })
  return { name: command.name, projectPath: command.projectPath }
}

// Values are kept only where they were saved to go; a new or moved destination gets none.
function providerInput(provider: ConfigTransferModelProvider, id: string | null, previous: ModelProvider | null, sameAddress: boolean): ModelProviderInput {
  return {
    id,
    name: provider.name,
    preset: provider.preset,
    anthropic: provider.anthropic
      ? { baseUrl: provider.anthropic.baseUrl, auth: provider.anthropic.auth, env: provider.anthropic.env }
      : null,
    openai: provider.openai,
    gemini: provider.gemini,
    models: provider.models.map((model) => ({
      ...model,
      label: (sameAddress ? previous?.models.find((local) => local.id === model.id)?.label : undefined) ?? model.label
    })),
    defaultModel: provider.defaultModel,
    smallModel: provider.smallModel,
    agents: provider.agents,
    apiKey: null,
    // Left out keeps this home's headers; cleared where the destination changed. The file carries
    // only how many there were, never their names, so none are invented here.
    headers: previous ? (sameAddress ? undefined : {}) : undefined,
    smallJobs: provider.smallJobs,
    newApiThreshold: provider.newApiThreshold
  }
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((arg, index) => arg === right[index])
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
