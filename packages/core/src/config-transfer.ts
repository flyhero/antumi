import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import {
  AgentProfileFields,
  ChatCommandFields,
  ConfigTransferBundle,
  CONFIG_TRANSFER_KIND,
  CONFIG_TRANSFER_MAX_BYTES,
  CONFIG_TRANSFER_SCHEMA_VERSION,
  DiscussionPresetFields,
  SquadFields,
  agentMode,
  configTransferCommandKey,
  configTransferNameKey,
  delegatesUnattended,
  savesMemoryDirectly,
  unsafeConfigTransferPath,
  type AgentProfile,
  type ConfigTransferAction,
  type ConfigTransferAgent,
  type ConfigTransferAgentFields,
  type ConfigTransferCategory,
  type ConfigTransferChatCommand,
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
  conflicts?: Array<{ category: ConfigTransferCategory; sourceId: string; choice: 'keep' | 'overwrite' }>
  pathMappings?: ConfigTransferPathMapping[]
}

const TTL = 10 * 60_000
const PENDING_LIMIT = 5

// Which source entry became which target one, kept across imports. A same-id import needs nothing
// here: the id is found directly. It is written only where the user overwrites a same-named entry
// that has another id, so a later import updates that entry instead of asking again.
const Entry = z.object({ category: z.string(), targetId: z.string(), name: z.string() })
const ImportFile = z.object({ version: z.literal(1), entries: z.record(z.string(), Entry) })
type Entry = z.infer<typeof Entry>

const entryKey = (category: string, sourceId: string) => `${category}:${sourceId}`
const sameName = (left: string, right: string) => configTransferNameKey(left) === configTransferNameKey(right)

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

type Target = { id: string; name: string }
type Match<T> = { action: ConfigTransferAction; target: T | null }
type Pending = { at: number; bundle: Bundle; signature: string; mappings: ReadonlyMap<string, string> }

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

const failure = (error: unknown) => error instanceof Rejection ? error.reason : 'unexpected'

// Carries settings between two Antumi homes. Export writes the settings as they read, keeping
// credential values on this machine; preview compares the file with this home without writing,
// running a command or opening an address; import writes them under the ids the file names, so
// references between entries stay whole and a later import updates instead of adding copies.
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
      chatCommands: this.deps.chatCommands.list().map((command) => [command.id, command.createdAt, command.name, command.prompt, command.projectPath, command.pinnedAt ?? null]),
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
    const duplicatesSkipped = (count: number, label: string) => {
      if (count > 0) notes.push({ code: 'unsupported', message: `有 ${count} 个${label}与本机另一个同名，只导出了其中一个；请先改名后再迁移其余。` })
    }
    const agentCandidates = wanted.has('agents') ? this.deps.profiles.list().filter((profile) => profile.archivedAt === null) : []
    const distinctAgents = uniqueBy(agentCandidates, (profile) => configTransferNameKey(profile.name))
    duplicatesSkipped(distinctAgents.dropped, '智能体')
    const agents = distinctAgents.kept.map((profile): ConfigTransferAgent => {
      if (profile.skills?.length) notes.push({ code: 'unsupported', message: '智能体的技能引用指本机安装的技能，不会随文件迁移；导入后请在这台电脑上重新选择。' })
      return {
        sourceId: profile.id,
        groupName: profile.groupId ? groups.get(profile.groupId) ?? null : null,
        fields: agentExportFields(profile)
      }
    })
    const squadCandidates = wanted.has('squads') ? this.deps.squads.list().filter((squad) => squad.archivedAt === null) : []
    const distinctSquads = uniqueBy(squadCandidates, (squad) => configTransferNameKey(squad.name))
    duplicatesSkipped(distinctSquads.dropped, '团队')
    const squads = distinctSquads.kept.map((squad): ConfigTransferSquad => ({ sourceId: squad.id, fields: squadExportFields(squad) }))
    const presetCandidates = wanted.has('discussionPresets') ? this.deps.presets.list() : []
    const distinctPresets = uniqueBy(presetCandidates, (preset) => configTransferNameKey(preset.name))
    duplicatesSkipped(distinctPresets.dropped, '群聊配置')
    const discussionPresets = distinctPresets.kept.map((preset): ConfigTransferDiscussionPreset => ({ sourceId: preset.id, fields: DiscussionPresetFields.parse(preset) }))
    const commandCandidates = wanted.has('chatCommands') ? this.deps.chatCommands.list() : []
    const distinctCommands = uniqueBy(commandCandidates, (command) => configTransferCommandKey(command.name, command.projectPath))
    duplicatesSkipped(distinctCommands.dropped, '聊天命令')
    const chatCommands = distinctCommands.kept.map((command): ConfigTransferChatCommand => ({ sourceId: command.id, fields: ChatCommandFields.parse(command) }))
    const providerCandidates = wanted.has('modelProviders') ? this.deps.providers.list() : []
    const distinctProviders = uniqueBy(providerCandidates, (provider) => configTransferNameKey(provider.name))
    duplicatesSkipped(distinctProviders.dropped, '模型服务商')
    const modelProviders = distinctProviders.kept.map((provider): ConfigTransferModelProvider => {
      const headers = Object.keys(provider.headers ?? {})
      if (headers.length) notes.push({ code: 'credential-missing', message: `服务商的 ${headers.length} 项请求头只带走名称，值留在本机，导入后请重新填写。` })
      return {
        sourceId: provider.id,
        name: provider.name,
        preset: provider.preset,
        anthropic: provider.anthropic,
        openai: provider.openai,
        gemini: provider.gemini,
        models: provider.models,
        defaultModel: provider.defaultModel,
        smallModel: provider.smallModel,
        agents: provider.agents,
        headers,
        smallJobs: provider.smallJobs,
        newApiThreshold: provider.newApiThreshold
      }
    })
    const mcpCandidates = wanted.has('mcpServers') ? this.deps.mcp.list() : []
    const distinctServers = uniqueBy(mcpCandidates, (server) => server.name)
    duplicatesSkipped(distinctServers.dropped, 'MCP')
    const mcpServers = distinctServers.kept.map((server): ConfigTransferMcpServer => {
      const keys = server.transport.type === 'stdio' ? server.transport.envKeys : server.transport.headerKeys
      if (keys.length) notes.push({ code: 'credential-missing', message: `MCP 服务器「${server.name}」的 ${keys.length} 项环境变量或请求头的值不会写入文件，导入后请重新填写。` })
      return serverExportFields(server)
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
    const bundle = parsed.data
    const mappings = this.pathMappings(bundle, options.pathMappings)
    const commands = this.planCommands(bundle, mappings)
    const items: ConfigTransferPreviewItem[] = []
    for (const category of ['modelProviders', 'mcpServers', 'agents', 'squads', 'discussionPresets', 'chatCommands'] as const) {
      if (category === 'chatCommands') {
        for (const command of bundle.chatCommands) {
          const plan = commands.get(command.sourceId)
          if (!plan) continue
          items.push({
            category,
            sourceId: command.sourceId,
            name: command.fields.name,
            action: plan.collision ? 'conflict' : plan.action,
            targetId: plan.target?.id ?? null,
            ...(!plan.collision && !plan.usable ? { skipReason: 'path-missing' as const } : {}),
            notes: [
              ...(plan.collision ? [{ code: 'path-conflict' as const, message: '多个命令会写入相同条目或占用同一项目内的名称，请调整路径映射或在本机处理重名。' }] : []),
              ...this.commandNotes(plan)
            ]
          })
        }
        continue
      }
      for (const item of this.itemsOf(bundle, category)) {
        const match = this.match(category, item.sourceId, item.name)
        items.push({
          category,
          sourceId: item.sourceId,
          name: item.name,
          action: match.action,
          targetId: match.target?.id ?? null,
          notes: this.itemNotes(category, bundle, item.sourceId, match)
        })
      }
    }
    const paths = this.pathsOf(bundle)
    this.prune()
    const token = randomUUID()
    this.pending.set(token, { at: this.now(), bundle, signature: this.signature(), mappings })
    return {
      token, schemaVersion: bundle.schemaVersion, createdAt: bundle.createdAt, source: bundle.source, items, paths,
      // A file's own notes are free text; only what this home derives from its structure is shown.
      notes: this.staticNotes(bundle)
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
    const commands = this.planCommands(bundle, mappings)
    if ([...commands.values()].some((plan) => plan.collision)) throw new Rejection('config-transfer-path-conflict', '聊天命令映射后有冲突，请调整路径映射或在本机处理重名')
    // Only destinations explicitly selected on this machine reach the filesystem.
    for (const to of new Set(mappings.values())) {
      if (!this.isDirectory(to)) throw new Rejection('config-transfer-path-invalid', '所选目录不是这台电脑上的本地文件夹，请重新选择')
    }
    this.pending.delete(request.token)
    const choices = new Map((request.conflicts ?? []).map((entry) => [entryKey(entry.category, entry.sourceId), entry.choice]))
    const result: ConfigTransferImportResult = { imported: [], skipped: [], failed: [], notes: this.staticNotes(bundle) }
    const note = (code: ConfigTransferNote['code'], message: string) => { if (result.notes.length < 500) result.notes.push({ code, message }) }
    const local = this.projectPaths()
    // A folder is taken only from the user's mapping or from this home's own saved configuration.
    // The file's path is never looked up.
    const move = (path: string): string | null => mappings.get(path) ?? (local.has(path) ? path : null)
    const providerTargets = new Map<string, string>()
    const agentTargets = new Map<string, string>()
    const squadTargets = new Map<string, string>()
    const mcpNames = new Set(this.deps.mcp.list().map((server) => server.name))
    const importedAgents: Array<{ source: ConfigTransferAgent; targetId: string; fields: AgentFields }> = []
    const kept = (category: ConfigTransferCategory, sourceId: string, target: Target | null) => {
      if (target) this.deps.registry.set(category, sourceId, target.id, target.name)
    }

    for (const provider of bundle.modelProviders) {
      const match = this.providerMatch(provider)
      const choice = choices.get(entryKey('modelProviders', provider.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, reason: 'conflict-kept' })
        if (match.target) providerTargets.set(provider.sourceId, match.target.id)
        continue
      }
      try {
        const sameAddress = match.target !== null && addressesOf(match.target) === addressesOf(provider)
        const saved = await this.deps.providers.save(providerInput(provider, match.target?.id ?? null, sameAddress ? match.target : null), { allowMissingKey: true, id: provider.sourceId })
        providerTargets.set(provider.sourceId, saved.id)
        if (match.action === 'conflict') kept('modelProviders', provider.sourceId, match.target ? { id: match.target.id, name: match.target.name } : null)
        result.imported.push({ category: 'modelProviders', sourceId: provider.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
        if (!saved.hasKey) note('credential-missing', '服务商需要在这台电脑上重新填写 API Key。')
        else if (match.target && !sameAddress) note('credential-missing', '服务商的地址变了，需要重新填写 API Key。')
        else if (match.target) note('credential-preserved', '服务商沿用这台电脑上已保存的 API Key。')
        const localHeaders = sameAddress ? Object.keys(match.target?.headers ?? {}).length : 0
        const missingHeaders = Math.max(0, provider.headers.length - localHeaders)
        if (missingHeaders > 0) note('credential-missing', `服务商有 ${missingHeaders} 项请求头需要在这台电脑上填写。`)
      } catch (error) {
        result.failed.push({ category: 'modelProviders', sourceId: provider.sourceId, name: provider.name, error: failure(error) })
      }
    }

    for (const server of bundle.mcpServers) {
      const match = this.mcpMatch(server)
      try {
        let transport = server.transport
        if (transport.type === 'stdio' && transport.cwd !== null) {
          const sourceCwd = transport.cwd
          const resolved = mappings.get(sourceCwd)
          const targetCwd = match.target?.transport.type === 'stdio' ? match.target.transport.cwd : null
          const sameCommand = match.target?.transport.type === 'stdio' && match.target.transport.command === transport.command && sameArgs(match.target.transport.args, transport.args)
          if (resolved) transport = { ...transport, cwd: resolved }
          // An existing folder this computer already uses stands rather than becoming none.
          else if (targetCwd && sameCommand) {
            transport = { ...transport, cwd: targetCwd }
            if (targetCwd !== sourceCwd) note('path-missing', 'MCP 工作目录没有映射，已沿用这台电脑上已有的目录。')
          } else {
            transport = { ...transport, cwd: null }
            note('path-missing', 'MCP 服务器的工作目录没有映射，已改为不指定，服务器会先停用。')
          }
        }
        if (transport.type === 'http') transport = { ...transport, url: withoutUserinfo(transport.url) }
        // The file's own enabled flag never turns a server on: a new or changed one waits, disabled,
        // for the user to check it in the MCP settings. Its secrets follow it only where its
        // command, arguments, folder and address are the same.
        const saved = await this.deps.mcp.importServer({ name: server.name, enabled: false, agents: server.agents, transport })
        mcpNames.add(saved.server.name)
        result.imported.push({ category: 'mcpServers', sourceId: server.name, targetId: saved.server.name, action: match.target ? 'updated' : 'created' })
        if (saved.missing.length) note('credential-missing', `MCP 缺少 ${saved.missing.length} 项本机值，已先停用，请补全后再启用。`)
        else if (match.target && saved.server.enabled) note('credential-preserved', 'MCP 服务器沿用这台电脑上已保存的环境变量或请求头。')
        if (!saved.server.enabled) note('transport-disabled', 'MCP 服务器导入后先停用，请在这台电脑的 MCP 设置里检查并启用。')
      } catch (error) {
        result.failed.push({ category: 'mcpServers', sourceId: server.name, name: server.name, error: failure(error) })
      }
    }

    for (const agent of bundle.agents) {
      const match = this.agentMatch(agent)
      const choice = choices.get(entryKey('agents', agent.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'agents', sourceId: agent.sourceId, name: agent.fields.name, reason: 'conflict-kept' })
        if (match.target) agentTargets.set(agent.sourceId, match.target.id)
        continue
      }
      const previous = match.target
      try {
        const groupId = previous ? null : this.groupId(agent.groupName)
        const fields = this.agentFields(agent.fields, previous, providerTargets, mcpNames, move, note)
        const saved = this.deps.profiles.save(fields, previous?.id ?? agent.sourceId, groupId, { createWithId: previous === null })
        agentTargets.set(agent.sourceId, saved.id)
        if (match.action === 'conflict') kept('agents', agent.sourceId, match.target ? { id: match.target.id, name: match.target.name } : null)
        result.imported.push({ category: 'agents', sourceId: agent.sourceId, targetId: saved.id, action: previous ? 'updated' : 'created' })
        importedAgents.push({ source: agent, targetId: saved.id, fields })
      } catch (error) {
        result.failed.push({ category: 'agents', sourceId: agent.sourceId, name: agent.fields.name, error: failure(error) })
      }
    }

    for (const squad of bundle.squads) {
      const match = this.squadMatch(squad)
      const choice = choices.get(entryKey('squads', squad.sourceId))
      if (match.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'squads', sourceId: squad.sourceId, name: squad.fields.name, reason: 'conflict-kept' })
        if (match.target) squadTargets.set(squad.sourceId, match.target.id)
        continue
      }
      try {
        const fields = this.squadFields(squad, agentTargets, providerTargets, note)
        const saved = match.target
          ? await this.deps.squads.update(match.target.id, fields)
          : await this.deps.squads.create(fields, squad.sourceId)
        squadTargets.set(squad.sourceId, saved.id)
        if (match.action === 'conflict') kept('squads', squad.sourceId, match.target ? { id: match.target.id, name: match.target.name } : null)
        result.imported.push({ category: 'squads', sourceId: squad.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
      } catch (error) {
        result.failed.push({ category: 'squads', sourceId: squad.sourceId, name: squad.fields.name, error: failure(error) })
      }
    }

    // Now that every team exists, the agents' callables can name them; each agent was saved with
    // them empty so neither side waits on the other.
    for (const { source, targetId, fields } of importedAgents) {
      const callableProfiles = source.fields.callableProfiles.flatMap((id) => agentTargets.get(id) ?? [])
      const callableSquads = source.fields.callableSquads.flatMap((id) => squadTargets.get(id) ?? [])
      if (callableProfiles.length !== source.fields.callableProfiles.length) note('dependency-missing', '部分可调用的智能体没有对应条目，已去掉。')
      if (callableSquads.length !== source.fields.callableSquads.length) note('dependency-missing', '部分可调用的团队没有导入，已去掉。')
      if (!source.fields.callableProfiles.length && !source.fields.callableSquads.length) continue
      try {
        this.deps.profiles.save({ ...fields, callableProfiles, callableSquads }, targetId)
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
        const fields = this.presetFields(preset, agentTargets, providerTargets, note)
        const saved: DiscussionPreset = this.deps.presets.save(fields, match.target?.id ?? preset.sourceId)
        if (match.action === 'conflict') kept('discussionPresets', preset.sourceId, match.target ? { id: match.target.id, name: match.target.name } : null)
        result.imported.push({ category: 'discussionPresets', sourceId: preset.sourceId, targetId: saved.id, action: match.target ? 'updated' : 'created' })
      } catch (error) {
        result.failed.push({ category: 'discussionPresets', sourceId: preset.sourceId, name: preset.fields.name, error: failure(error) })
      }
    }

    for (const command of bundle.chatCommands) {
      const plan = commands.get(command.sourceId)
      if (!plan) continue
      const choice = choices.get(entryKey('chatCommands', command.sourceId))
      if (plan.action === 'conflict' && choice !== 'overwrite') {
        result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'conflict-kept' })
        continue
      }
      if (!plan.usable) {
        result.skipped.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, reason: 'path-missing' })
        note('path-missing', '聊天命令的项目目录没有映射，已跳过这条命令。')
        continue
      }
      if (plan.keptPath) note('path-missing', '聊天命令的项目目录没有映射，已沿用本机已有的项目目录。')
      try {
        const fields: CommandFieldValues & { id: string } = {
          name: command.fields.name,
          description: command.fields.description,
          prompt: command.fields.prompt,
          projectPath: plan.path,
          id: plan.target?.id ?? command.sourceId
        }
        // The command's own rules still apply to what is written here.
        const saved: SavedChatCommand = this.deps.chatCommands.save(fields, { createWithId: plan.target === null })
        if (plan.action === 'conflict') kept('chatCommands', command.sourceId, plan.target ? { id: plan.target.id, name: plan.target.name } : null)
        result.imported.push({ category: 'chatCommands', sourceId: command.sourceId, targetId: saved.id, action: plan.target ? 'updated' : 'created' })
      } catch (error) {
        result.failed.push({ category: 'chatCommands', sourceId: command.sourceId, name: command.fields.name, error: failure(error) })
      }
    }

    await this.deps.registry.flush()
    return result
  }

  private itemsOf(bundle: Bundle, category: ConfigTransferCategory): Array<{ sourceId: string; name: string }> {
    if (category === 'agents') return bundle.agents.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'squads') return bundle.squads.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'discussionPresets') return bundle.discussionPresets.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'chatCommands') return bundle.chatCommands.map((item) => ({ sourceId: item.sourceId, name: item.fields.name }))
    if (category === 'modelProviders') return bundle.modelProviders.map((item) => ({ sourceId: item.sourceId, name: item.name }))
    return bundle.mcpServers.map((item) => ({ sourceId: item.name, name: item.name }))
  }

  // A same id is this home's entry: update it. A different id under the same name is a conflict the
  // user settles; anything else is new. MCP names are their ids, so a known name is an update.
  private match(category: ConfigTransferCategory, sourceId: string, name: string): { action: ConfigTransferAction; target: Target | null } {
    const entry = this.deps.registry.get(category, sourceId)
    if (entry) {
      const found = this.findById(category, entry.targetId)
      if (found) return { action: 'update', target: found }
    }
    const direct = this.findById(category, sourceId)
    if (direct) return { action: 'update', target: direct }
    const named = this.findByName(category, name)
    return named ? { action: 'conflict', target: named } : { action: 'create', target: null }
  }

  private findById(category: ConfigTransferCategory, id: string): Target | null {
    if (category === 'agents') return this.deps.profiles.saved(id)
    if (category === 'squads') return this.deps.squads.list().find((squad) => squad.id === id) ?? null
    if (category === 'discussionPresets') return this.deps.presets.list().find((preset) => preset.id === id) ?? null
    if (category === 'modelProviders') return this.deps.providers.list().find((provider) => provider.id === id) ?? null
    const server = this.deps.mcp.list().find((each) => each.name === id)
    return server ? { id: server.name, name: server.name } : null
  }

  private findByName(category: ConfigTransferCategory, name: string): Target | null {
    const named = <T extends { name: string }>(items: readonly T[]) => items.find((item) => sameName(item.name, name)) ?? null
    if (category === 'agents') return named(this.deps.profiles.list())
    if (category === 'squads') return named(this.deps.squads.list())
    if (category === 'discussionPresets') return named(this.deps.presets.list())
    if (category === 'modelProviders') return named(this.deps.providers.list())
    const server = this.deps.mcp.list().find((item) => item.name === name)
    return server ? { id: server.name, name: server.name } : null
  }

  private agentMatch(agent: ConfigTransferAgent): Match<AgentProfile> {
    const match = this.match('agents', agent.sourceId, agent.fields.name)
    return { action: match.action, target: match.target ? this.deps.profiles.saved(match.target.id) : null }
  }

  private squadMatch(squad: ConfigTransferSquad): Match<Squad> {
    const match = this.match('squads', squad.sourceId, squad.fields.name)
    return { action: match.action, target: match.target ? this.deps.squads.list().find((each) => each.id === match.target?.id) ?? null : null }
  }

  private presetMatch(preset: ConfigTransferDiscussionPreset): Match<DiscussionPreset> {
    const match = this.match('discussionPresets', preset.sourceId, preset.fields.name)
    return { action: match.action, target: match.target ? this.deps.presets.list().find((each) => each.id === match.target?.id) ?? null : null }
  }

  private providerMatch(provider: ConfigTransferModelProvider): Match<ModelProvider> {
    const match = this.match('modelProviders', provider.sourceId, provider.name)
    return { action: match.action, target: match.target ? this.deps.providers.list().find((each) => each.id === match.target?.id) ?? null : null }
  }

  private mcpMatch(server: ConfigTransferMcpServer): Match<McpServer> {
    const match = this.match('mcpServers', server.name, server.name)
    return { action: match.action, target: match.target ? this.deps.mcp.list().find((each) => each.name === match.target?.id) ?? null : null }
  }

  // A chat command is one entry per name and project, global being its own project. A file's command
  // matches its own id, or the entry a previous import made for it; a same name in the same local
  // project is a conflict, a name in another project is another command.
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
      const entry = this.deps.registry.get('chatCommands', sourceId)
      const mapped = entry?.category === 'chatCommands' ? byId.get(entry.targetId) : undefined
      const direct = byId.get(sourceId)
      const target = mapped ?? direct ?? null
      const chosen = projectPath === null ? null : mappings.get(projectPath) ?? (local.has(projectPath) ? projectPath : null)
      const keptPath = projectPath !== null && chosen === null && Boolean(target?.projectPath)
      const path = keptPath ? target?.projectPath ?? null : chosen
      const usable = projectPath === null || path !== null
      const scope = configTransferCommandKey(name, path)
      const natural = usable ? byScope.get(scope) : undefined
      const action: ConfigTransferAction = target ? 'update' : natural ? 'conflict' : 'create'
      const item: CommandPlan = { action, target: target ?? natural ?? null, path, usable, keptPath, collision: Boolean(target && natural && natural.id !== target.id) }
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
      if (item.target) claim(claimedTargets, item.target.id)
    }
    return plan
  }

  private commandNotes(plan: CommandPlan): ConfigTransferNote[] {
    if (!plan.usable) return [{ code: 'path-missing', message: '项目目录没有映射时会跳过这条命令。' }]
    if (plan.collision) return []
    const notes: ConfigTransferNote[] = []
    if (plan.keptPath) notes.push({ code: 'path-missing', message: '项目目录没有映射，会沿用这台电脑上已有的项目目录。' })
    return notes
  }

  private itemNotes(category: ConfigTransferCategory, bundle: Bundle, sourceId: string, match: { action: ConfigTransferAction; target: Target | null }): ConfigTransferNote[] {
    const notes: ConfigTransferNote[] = []
    if (category === 'agents') {
      const agent = bundle.agents.find((entry) => entry.sourceId === sourceId)
      if (!agent) return notes
      const permissions = agent.fields
      if (agentMode(permissions) === 'bypass') notes.push({ code: 'permission-change', message: '导入此配置后，智能体将设为「完全访问」，可无需逐次确认执行操作。' })
      if (delegatesUnattended(permissions)) notes.push({ code: 'permission-change', message: '导入此配置后，智能体将允许无人值守委派。' })
      if (savesMemoryDirectly(permissions)) notes.push({ code: 'permission-change', message: '导入此配置后，智能体可直接写入记忆，无需用户确认。' })
      notes.push({ code: 'unsupported', message: '技能引用不会随智能体导入，需要在这台电脑上重新选择。' })
      if (agent.fields.projectPaths?.length) notes.push({ code: 'path-missing', message: '项目目录可以在这台电脑上重新选择；没有映射也没有本机目录时会去掉项目目录。' })
    }
    if (category === 'modelProviders') {
      const provider = bundle.modelProviders.find((entry) => entry.sourceId === sourceId)
      if (!provider) return notes
      if (provider.headers.length) notes.push({ code: 'credential-missing', message: `有 ${provider.headers.length} 项请求头只带名称，值要在这台电脑上填写。` })
      const target = match.target ? this.deps.providers.list().find((entry) => entry.id === match.target?.id) : null
      if (target?.hasKey && addressesOf(target) === addressesOf(provider)) notes.push({ code: 'credential-preserved', message: '沿用这台电脑上已保存的 API Key。' })
      else if (target && addressesOf(target) !== addressesOf(provider)) notes.push({ code: 'credential-missing', message: '服务商的地址变了，导入后要在这台电脑上重新填写 API Key。' })
      else notes.push({ code: 'credential-missing', message: 'API Key 不会随配置文件过来，导入后要在这台电脑上填写。' })
    }
    if (category === 'mcpServers') {
      const server = bundle.mcpServers.find((entry) => entry.name === sourceId)
      if (!server) return notes
      const keys = server.transport.type === 'stdio' ? server.transport.envKeys : server.transport.headerKeys
      if (keys.length) notes.push({ code: 'credential-missing', message: `有 ${keys.length} 项环境变量或请求头的值不会随配置文件过来。` })
      const target = this.mcpMatch(server).target
      if (!target || !sameTransport(target.transport, server.transport)) notes.push({ code: 'transport-disabled', message: '导入后会先停用，请在这台电脑的 MCP 设置里检查并启用。' })
      if (server.transport.type === 'stdio' && server.transport.cwd) notes.push({ code: 'path-missing', message: '工作目录可以在这台电脑上重新选择；没有映射时会沿用本机已有的目录，否则改为不指定并先停用。' })
    }
    if (category === 'squads' || category === 'discussionPresets') {
      const entry = bundle[category].find((each) => each.sourceId === sourceId)
      const fullAccess = entry?.fields.members.filter((member) => member.permissionMode === 'bypass').length ?? 0
      if (fullAccess > 0) notes.push({ code: 'permission-change', message: `导入此配置后，${fullAccess} 名成员的权限模式将设为「完全访问」。` })
      notes.push({ code: 'dependency-missing', message: '成员的智能体和服务商会对应到本机的条目；找不到的会留空。' })
    }
    return notes
  }

  // What the file's structure says stays on this computer; said once for the whole import.
  private staticNotes(bundle: Bundle): ConfigTransferNote[] {
    const notes: ConfigTransferNote[] = []
    if (bundle.modelProviders.length) notes.push({ code: 'credential-missing', message: 'API Key 和请求头的值留在原来的电脑上；地址没变的同名服务商会沿用本机已有的值。' })
    if (bundle.mcpServers.length) notes.push({ code: 'credential-missing', message: 'MCP 的环境变量和请求头的值留在原来的电脑上；命令或地址没变的同名服务器会沿用本机已有的值。' })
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
    for (const server of bundle.mcpServers) if (server.transport.type === 'stdio' && server.transport.cwd) add(server.transport.cwd, 'working-directory', 'mcpServers', server.name, server.name)
    return paths
  }

  private mcpMatchForPath(bundle: Bundle, name: string, path: string): boolean {
    const imported = bundle.mcpServers.find((server) => server.name === name)
    const local = imported ? this.mcpMatch(imported).target : null
    return local?.transport.type === 'stdio' && local.transport.cwd === path
  }

  private groupId(name: string | null): string | null {
    if (!name) return null
    const existing = this.deps.profiles.groups().find((group) => group.name.trim().toLowerCase() === name.trim().toLowerCase())
    return existing?.id ?? this.deps.profiles.saveGroup(name).id
  }

  private agentFields(source: ConfigTransferAgentFields, previous: AgentProfile | null, providers: Map<string, string>, mcpNames: Set<string>, move: (path: string) => string | null, note: (code: ConfigTransferNote['code'], message: string) => void): AgentFields {
    let modelProvider = source.modelProvider
    if (modelProvider) {
      const mapped = providers.get(modelProvider)
      if (mapped) modelProvider = mapped
      else { modelProvider = null; note('dependency-missing', '智能体的服务商没有对应条目，已改为自带账号。') }
    }
    let mcpServers = source.mcpServers
    if (mcpServers?.length) {
      const kept = mcpServers.filter((name) => mcpNames.has(name))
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
    return {
      ...source,
      // Skills name this home's repositories; an update keeps the ones it already chose.
      skills: previous?.skills ?? null,
      modelProvider,
      mcpServers,
      callableProfiles: [],
      callableSquads: [],
      ...(projectPaths !== undefined ? { projectPaths } : {})
    }
  }

  private squadFields(squad: ConfigTransferSquad, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void): SquadFieldValues {
    const members = squad.fields.members.map((member) => {
      const profileId = member.profileId ? agents.get(member.profileId) : undefined
      if (member.profileId && !profileId) note('dependency-missing', '团队的成员没有对应智能体，已改为独立成员。')
      const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
      if (member.modelProvider && !modelProvider) note('dependency-missing', '团队成员的服务商没有对应条目，已改为自带账号。')
      return {
        id: member.id,
        name: member.name,
        agent: member.agent,
        ...(profileId ? { profileId } : {}),
        ...(modelProvider ? { modelProvider } : {}),
        model: member.model,
        effort: member.effort,
        role: member.role,
        capability: member.capability,
        ...(member.permissionMode !== undefined ? { permissionMode: member.permissionMode } : {})
      }
    })
    return {
      name: squad.fields.name,
      description: squad.fields.description,
      instructions: squad.fields.instructions,
      members,
      leaderId: squad.fields.leaderId
    }
  }

  private presetFields(preset: ConfigTransferDiscussionPreset, agents: Map<string, string>, providers: Map<string, string>, note: (code: ConfigTransferNote['code'], message: string) => void): PresetFieldValues {
    return {
      ...preset.fields,
      members: preset.fields.members.map((member) => {
        const profileId = member.profileId ? agents.get(member.profileId) : undefined
        if (member.profileId && !profileId) note('dependency-missing', '群聊配置的成员没有对应智能体，已改为独立成员。')
        const modelProvider = member.modelProvider ? providers.get(member.modelProvider) : undefined
        if (member.modelProvider && !modelProvider) note('dependency-missing', '群聊配置的成员服务商没有对应条目，已改为自带账号。')
        return {
          agent: member.agent,
          name: member.name,
          role: member.role,
          ...(profileId ? { profileId } : {}),
          ...(modelProvider ? { modelProvider } : {}),
          ...(member.model !== undefined ? { model: member.model } : {}),
          ...(member.effort !== undefined ? { effort: member.effort } : {}),
          ...(member.permissionMode !== undefined ? { permissionMode: member.permissionMode } : {})
        }
      })
    }
  }
}

function agentExportFields(profile: AgentProfile): ConfigTransferAgentFields {
  const { skills: _skills, ...fields } = AgentProfileFields.parse(profile)
  return fields
}

function squadExportFields(squad: Squad): z.infer<typeof SquadFields> {
  const parsed = SquadFields.parse(squad)
  return {
    ...parsed,
    // A resolved member may carry a snapshot of its agent; the file keeps the reference instead.
    members: parsed.members.map(({ profile: _profile, ...member }) => member)
  }
}

function serverExportFields(server: McpServer): ConfigTransferMcpServer {
  return {
    name: server.name,
    enabled: server.enabled,
    agents: server.agents,
    transport: server.transport.type === 'http'
      ? { ...server.transport, url: withoutUserinfo(server.transport.url) }
      : server.transport
  }
}

// The user may have put a credential in an address; the rest of the address is what the other
// computer needs, so only the userinfo is dropped.
function withoutUserinfo(text: string): string {
  try {
    const url = new URL(text)
    url.username = ''
    url.password = ''
    return url.href
  } catch {
    return text
  }
}

function addressesOf(provider: Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'>): string {
  return JSON.stringify([provider.anthropic?.baseUrl ?? null, provider.openai?.chatUrl ?? null, provider.openai?.responsesUrl ?? null, provider.gemini?.baseUrl ?? null])
}

// Values are kept only where they were saved to go; a new or moved destination gets none.
function providerInput(provider: ConfigTransferModelProvider, id: string | null, previous: ModelProvider | null): ModelProviderInput {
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
    // Left out keeps this home's headers; cleared where the address changed. Names travel only.
    headers: previous ? undefined : {},
    smallJobs: provider.smallJobs,
    newApiThreshold: provider.newApiThreshold
  }
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((arg, index) => arg === right[index])
}

function sameTransport(left: McpServer['transport'], right: McpServer['transport']): boolean {
  if (left.type !== right.type) return false
  if (left.type === 'stdio' && right.type === 'stdio') {
    return left.command === right.command && sameArgs(left.args, right.args) && left.cwd === right.cwd && sameArgs(left.envKeys, right.envKeys)
  }
  if (left.type === 'http' && right.type === 'http') {
    return withoutUserinfo(left.url) === withoutUserinfo(right.url) && sameArgs(left.headerKeys, right.headerKeys)
  }
  return false
}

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
