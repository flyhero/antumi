import { z } from 'zod'
import { AgentKind } from './agent'
import { AgentProfileFields } from './agent-profile'
import { ChatCommandFields } from './chat-commands'
import { DEFAULT_DISCUSSION_ROUNDS, DiscussionFormat, DiscussionMemberFields, MAX_DISCUSSION_MEMBERS, MAX_DISCUSSION_ROUNDS, MIN_DISCUSSION_MEMBERS } from './discussion'
import { McpEnvKey, McpServerName } from './mcp'
import { AnthropicEndpoint, GeminiEndpoint, ModelProviderPreset, NewApiThreshold, OpenAiEndpoint, PROVIDER_HEADER_LIMIT, ProviderModel, ProviderSmallJobs } from './model-provider'
import { ModelProviderId } from './model-provider-id'
import { MAX_SQUAD_MEMBERS, MIN_SQUAD_MEMBERS, SquadMember } from './squad'

// A file the user carries between two Antumi homes. It holds structured settings only: credentials
// stay on the machine they were entered on, and are re-entered where they are missing. Free text
// (descriptions, instructions, roles, requirements, chat command prompts, model labels, request
// header names and server addresses) is deliberately absent: its safety cannot be judged
// structurally, so the default format never carries it.
export const CONFIG_TRANSFER_SCHEMA_VERSION = 1
export const CONFIG_TRANSFER_KIND = 'antumi-config'
export const CONFIG_TRANSFER_MAX_BYTES = 2 * 1024 * 1024
export const CONFIG_TRANSFER_LIMIT = 500

// How a home compares two names as one entry: trimmed and case-insensitive, as the stores do. A chat
// command is scoped by its project, so the same name in another project is another entry.
export const configTransferNameKey = (name: string) => name.trim().toLowerCase()
export const configTransferCommandKey = (name: string, projectPath: string | null) =>
  `${name.toLowerCase()}\u0000${projectPath ?? ''}`

export const CONFIG_TRANSFER_CATEGORIES = ['agents', 'squads', 'discussionPresets', 'chatCommands', 'modelProviders', 'mcpServers'] as const
export const ConfigTransferCategory = z.enum(CONFIG_TRANSFER_CATEGORIES)
export type ConfigTransferCategory = z.infer<typeof ConfigTransferCategory>

// The fields a file carries for an agent. Skills name repositories this home installed, so they stay
// here. Description and instructions are free text, so they never travel: an import keeps the ones
// this home already has, and a new agent is created for the user to fill in.
export const ConfigTransferAgentFields = AgentProfileFields.omit({ skills: true, description: true, instructions: true })
export type ConfigTransferAgentFields = z.infer<typeof ConfigTransferAgentFields>

// A saved agent as its settings read, with the group it is filed under by name: group ids are the
// exporting home's own.
export const ConfigTransferAgent = z.object({
  sourceId: z.string().uuid(),
  groupName: z.string().trim().min(1).max(60).nullable().default(null),
  fields: ConfigTransferAgentFields
})
export type ConfigTransferAgent = z.infer<typeof ConfigTransferAgent>

// A team's member ids and its leader's are the exporting home's own; an import gives them new ones.
// Role, description and instructions are free text and never travel.
export const ConfigTransferSquadMember = SquadMember.omit({ profile: true, role: true })
export type ConfigTransferSquadMember = z.infer<typeof ConfigTransferSquadMember>

export const ConfigTransferSquadFields = z.object({
  name: z.string().trim().min(1).max(200),
  members: z.array(ConfigTransferSquadMember).min(MIN_SQUAD_MEMBERS).max(MAX_SQUAD_MEMBERS),
  leaderId: z.string().uuid()
}).superRefine((squad, ctx) => {
  const leader = squad.members.find((member) => member.id === squad.leaderId)
  if (!leader || leader.capability !== 'readOnly') ctx.addIssue({ code: 'custom', message: '队长必须是只读成员', params: { reason: 'squad-leader-read-only' }, path: ['leaderId'] })
  if (!squad.members.some((member) => member.capability === 'develop')) ctx.addIssue({ code: 'custom', message: '至少需要一名开发成员', params: { reason: 'squad-developer-required' }, path: ['members'] })
  if (new Set(squad.members.map((member) => member.id)).size !== squad.members.length || new Set(squad.members.map((member) => member.name.toLowerCase())).size !== squad.members.length) ctx.addIssue({ code: 'custom', message: '成员标识和名称不能重复', params: { reason: 'squad-member-duplicate' }, path: ['members'] })
})
export type ConfigTransferSquadFields = z.infer<typeof ConfigTransferSquadFields>

export const ConfigTransferSquad = z.object({ sourceId: z.string().uuid(), fields: ConfigTransferSquadFields })
export type ConfigTransferSquad = z.infer<typeof ConfigTransferSquad>

// Role, description and requirements are free text and never travel.
export const ConfigTransferDiscussionPresetMember = DiscussionMemberFields.omit({ role: true })
export type ConfigTransferDiscussionPresetMember = z.infer<typeof ConfigTransferDiscussionPresetMember>

export const ConfigTransferDiscussionPresetFields = z.object({
  name: z.string().trim().min(1).max(200),
  members: z.array(ConfigTransferDiscussionPresetMember).min(MIN_DISCUSSION_MEMBERS).max(MAX_DISCUSSION_MEMBERS),
  chair: z.number().int().nonnegative(),
  format: DiscussionFormat.default('roundtable'),
  maxRounds: z.number().int().min(1).max(MAX_DISCUSSION_ROUNDS).default(DEFAULT_DISCUSSION_ROUNDS),
  anonymous: z.boolean().default(false)
}).superRefine((fields, ctx) => {
  if (fields.chair >= fields.members.length) ctx.addIssue({ code: 'custom', path: ['chair'], message: 'the chair must be one of the members', params: { reason: 'discussion-preset-chair-invalid' } })
})
export type ConfigTransferDiscussionPresetFields = z.infer<typeof ConfigTransferDiscussionPresetFields>

export const ConfigTransferDiscussionPreset = z.object({ sourceId: z.string().uuid(), fields: ConfigTransferDiscussionPresetFields })
export type ConfigTransferDiscussionPreset = z.infer<typeof ConfigTransferDiscussionPreset>

// A command's prompt and description are free text and never travel. A command new to the target
// cannot be created from a file alone; an existing one keeps the prompt it already has.
export const ConfigTransferChatCommandFields = ChatCommandFields.omit({ prompt: true, description: true })
export type ConfigTransferChatCommandFields = z.infer<typeof ConfigTransferChatCommandFields>

export const ConfigTransferChatCommand = z.object({ sourceId: z.string().uuid(), fields: ConfigTransferChatCommandFields })
export type ConfigTransferChatCommand = z.infer<typeof ConfigTransferChatCommand>

// A provider's own headers are arbitrary names, so their text is free text too: only how many there
// are travels. The receiving home keeps the values and names it already holds and asks the user to
// add the rest in the provider's edit form.
// Endpoints resolved as the provider shows them, never its key. A custom provider's address is
// opaque free text (its host included), so it never travels: needsCompletion asks the target to add
// it back before the provider can be used. A preset provider's address and models come from this
// app's own table, never from the file.
export const ConfigTransferModelProvider = z.object({
  sourceId: ModelProviderId,
  name: z.string().trim().min(1).max(60),
  preset: ModelProviderPreset,
  anthropic: AnthropicEndpoint.nullable(),
  openai: OpenAiEndpoint.nullable(),
  gemini: GeminiEndpoint.nullable(),
  models: z.array(ProviderModel).min(1).max(100),
  defaultModel: z.string(),
  smallModel: z.string(),
  agents: z.array(AgentKind),
  modelsFromPreset: z.boolean().optional(),
  headerCount: z.number().int().min(0).max(PROVIDER_HEADER_LIMIT).default(0),
  smallJobs: ProviderSmallJobs.optional(),
  newApiThreshold: NewApiThreshold.optional(),
  needsCompletion: z.boolean().default(false)
})
export type ConfigTransferModelProvider = z.infer<typeof ConfigTransferModelProvider>

// Only which keys a server is given, never their values. A command, argument, URL or folder that
// looks like it carries a credential keeps the whole server out of the file. An address, a header
// name and positional arguments are opaque, so they never travel: needsCompletion says the target
// must add them back before the server can run. A server is kept disabled until the user has.
export const ConfigTransferMcpTransport = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('stdio'),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(64).default([]),
    cwd: z.string().max(4096).nullable(),
    envKeys: z.array(McpEnvKey).max(64)
  }),
  z.object({
    type: z.literal('http'),
    url: z.string().max(2048).nullable().default(null),
    headerCount: z.number().int().min(0).max(64).default(0)
  })
])
export type ConfigTransferMcpTransport = z.infer<typeof ConfigTransferMcpTransport>

export const ConfigTransferMcpServer = z.object({
  sourceId: McpServerName,
  name: McpServerName,
  enabled: z.boolean(),
  agents: z.array(AgentKind),
  transport: ConfigTransferMcpTransport,
  needsCompletion: z.boolean().default(false)
})
export type ConfigTransferMcpServer = z.infer<typeof ConfigTransferMcpServer>

export const CONFIG_TRANSFER_NOTE_CODES = ['credential-missing', 'credential-preserved', 'dependency-missing', 'detail', 'needs-completion', 'path-missing', 'secret-excluded', 'transport-disabled', 'unsupported', 'conflict', 'path-conflict', 'permission-change'] as const
export const ConfigTransferNote = z.object({
  code: z.enum(CONFIG_TRANSFER_NOTE_CODES),
  message: z.string().min(1).max(500)
})
export type ConfigTransferNote = z.infer<typeof ConfigTransferNote>

// Two entries of a category that a home would match as one target make the import's action depend on
// the order they happen to be written in; such a file is refused rather than half-applied. The
// issue names only the category, never an entry's values.
const checkUnique = <T>(items: readonly T[], key: (item: T) => string, ctx: z.RefinementCtx, path: (string | number)[]): void => {
  const seen = new Set<string>()
  for (const item of items) {
    const value = key(item)
    if (seen.has(value)) {
      ctx.addIssue({ code: 'custom', message: 'entries must be unique', params: { reason: 'config-transfer-duplicate' }, path })
      return
    }
    seen.add(value)
  }
}

export const ConfigTransferBundle = z.object({
  schemaVersion: z.literal(CONFIG_TRANSFER_SCHEMA_VERSION),
  kind: z.literal(CONFIG_TRANSFER_KIND),
  createdAt: z.number(),
  source: z.object({ appVersion: z.string().max(40).optional(), platform: z.string().max(40).optional() }).optional(),
  agents: z.array(ConfigTransferAgent).max(CONFIG_TRANSFER_LIMIT).default([]),
  squads: z.array(ConfigTransferSquad).max(CONFIG_TRANSFER_LIMIT).default([]),
  discussionPresets: z.array(ConfigTransferDiscussionPreset).max(CONFIG_TRANSFER_LIMIT).default([]),
  chatCommands: z.array(ConfigTransferChatCommand).max(CONFIG_TRANSFER_LIMIT).default([]),
  modelProviders: z.array(ConfigTransferModelProvider).max(CONFIG_TRANSFER_LIMIT).default([]),
  mcpServers: z.array(ConfigTransferMcpServer).max(CONFIG_TRANSFER_LIMIT).default([]),
  // What the exporter left out and why, shown before anything is imported.
  notes: z.array(ConfigTransferNote).max(500).default([])
}).strict().superRefine((bundle, ctx) => {
  checkUnique(bundle.agents, (agent) => agent.sourceId, ctx, ['agents'])
  checkUnique(bundle.agents, (agent) => configTransferNameKey(agent.fields.name), ctx, ['agents'])
  checkUnique(bundle.squads, (squad) => squad.sourceId, ctx, ['squads'])
  checkUnique(bundle.squads, (squad) => configTransferNameKey(squad.fields.name), ctx, ['squads'])
  checkUnique(bundle.discussionPresets, (preset) => preset.sourceId, ctx, ['discussionPresets'])
  checkUnique(bundle.discussionPresets, (preset) => configTransferNameKey(preset.fields.name), ctx, ['discussionPresets'])
  checkUnique(bundle.chatCommands, (command) => command.sourceId, ctx, ['chatCommands'])
  // The same name may live in two projects; only one per project would match one target.
  checkUnique(bundle.chatCommands, (command) => configTransferCommandKey(command.fields.name, command.fields.projectPath), ctx, ['chatCommands'])
  checkUnique(bundle.modelProviders, (provider) => provider.sourceId, ctx, ['modelProviders'])
  checkUnique(bundle.modelProviders, (provider) => configTransferNameKey(provider.name), ctx, ['modelProviders'])
  checkUnique(bundle.mcpServers, (server) => server.sourceId, ctx, ['mcpServers'])
  checkUnique(bundle.mcpServers, (server) => server.name, ctx, ['mcpServers'])
})
export type ConfigTransferBundle = z.infer<typeof ConfigTransferBundle>

export const ConfigTransferAction = z.enum(['create', 'update', 'conflict'])
export type ConfigTransferAction = z.infer<typeof ConfigTransferAction>

export const ConfigTransferPreviewItem = z.object({
  category: ConfigTransferCategory,
  sourceId: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  action: ConfigTransferAction,
  targetId: z.string().max(200).nullable(),
  // A chat command new to this home can be created only with a prompt the user types here: the file
  // never carries one. Until it is filled in, the entry is skipped.
  needsPrompt: z.boolean().default(false),
  skipReason: z.enum(['path-missing', 'needs-completion']).optional(),
  notes: z.array(ConfigTransferNote).default([])
})
export type ConfigTransferPreviewItem = z.infer<typeof ConfigTransferPreviewItem>

// A folder the file names that this machine may not have: a project a saved agent works in, a chat
// command's project, an MCP server's working directory. Nothing here is looked up on disk: the file
// is untrusted, and a path it names could lead anywhere through a share, a device or a reparse
// point. `known` only says this home already has the exact same path saved.
export const ConfigTransferPath = z.object({
  path: z.string().min(1).max(4096),
  kind: z.enum(['project', 'working-directory']),
  category: ConfigTransferCategory,
  sourceId: z.string().min(1).max(200),
  ownerName: z.string().max(200),
  known: z.boolean().default(false),
  // What leaving the field empty does, said before the user confirms.
  blankEffect: z.string().max(300).optional()
})
export type ConfigTransferPath = z.infer<typeof ConfigTransferPath>

export const ConfigTransferPreview = z.object({
  token: z.string().min(1).max(100),
  schemaVersion: z.number().int(),
  createdAt: z.number(),
  source: z.object({ appVersion: z.string().max(40).optional(), platform: z.string().max(40).optional() }).optional(),
  items: z.array(ConfigTransferPreviewItem),
  paths: z.array(ConfigTransferPath),
  notes: z.array(ConfigTransferNote)
})
export type ConfigTransferPreview = z.infer<typeof ConfigTransferPreview>

export const ConfigTransferConflictChoice = z.enum(['keep', 'overwrite'])
export const ConfigTransferConflictResolution = z.object({
  category: ConfigTransferCategory,
  sourceId: z.string().min(1).max(200),
  choice: ConfigTransferConflictChoice
})
export type ConfigTransferConflictResolution = z.infer<typeof ConfigTransferConflictResolution>

// A target folder the user picked on this computer. A share or device path is refused before it is
// looked up: only a path this home can treat as its own is accepted.
export const unsafeConfigTransferPath = (text: string): boolean => /^[\\/]{2}/.test(text) || text.includes('\0')
export const ConfigTransferPathMapping = z.object({
  from: z.string().min(1).max(4096),
  to: z.string().trim().min(1).max(4096).refine((path) => !unsafeConfigTransferPath(path), { message: 'choose a local folder' })
})
export type ConfigTransferPathMapping = z.infer<typeof ConfigTransferPathMapping>

// A prompt the user types on this computer for a chat command the file brought without one. It is
// sent with the confirmation only, never kept in the export or the preview.
export const ConfigTransferCommandPrompt = z.object({
  sourceId: z.string().min(1).max(200),
  prompt: z.string().trim().min(1).max(20_000)
})
export type ConfigTransferCommandPrompt = z.infer<typeof ConfigTransferCommandPrompt>

export const ConfigTransferPreviewRequest = z.object({
  content: z.string().min(2).max(2 * 1024 * 1024),
  // The target folders picked so far, so the preview says what would be added, updated or in
  // conflict once they are mapped.
  pathMappings: z.array(ConfigTransferPathMapping).max(2000).default([])
})
export type ConfigTransferPreviewRequest = z.infer<typeof ConfigTransferPreviewRequest>

export const ConfigTransferImportRequest = z.object({
  token: z.string().min(1).max(100),
  conflicts: z.array(ConfigTransferConflictResolution).max(2000).default([]),
  pathMappings: z.array(ConfigTransferPathMapping).max(2000).default([]),
  completions: z.array(ConfigTransferCommandPrompt).max(CONFIG_TRANSFER_LIMIT).default([])
})
export type ConfigTransferImportRequest = z.infer<typeof ConfigTransferImportRequest>

export const ConfigTransferImportResult = z.object({
  imported: z.array(z.object({
    category: ConfigTransferCategory,
    sourceId: z.string().max(200),
    targetId: z.string().max(200),
    action: z.enum(['created', 'updated'])
  })),
  skipped: z.array(z.object({ category: ConfigTransferCategory, sourceId: z.string().max(200), name: z.string().max(200).optional(), reason: z.string().max(200) })),
  failed: z.array(z.object({ category: ConfigTransferCategory, sourceId: z.string().max(200), name: z.string().max(200).optional(), error: z.string().max(500) })),
  notes: z.array(ConfigTransferNote)
})
export type ConfigTransferImportResult = z.infer<typeof ConfigTransferImportResult>
