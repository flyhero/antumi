import { z } from 'zod'
import { AgentKind } from './agent'
import { AgentProfileFields } from './agent-profile'
import { ChatCommandFields } from './chat-commands'
import { DEFAULT_DISCUSSION_ROUNDS, DiscussionFormat, DiscussionMemberFields, MAX_DISCUSSION_MEMBERS, MAX_DISCUSSION_REQUIREMENTS, MAX_DISCUSSION_ROUNDS, MIN_DISCUSSION_MEMBERS } from './discussion'
import { McpServerName, McpTransport } from './mcp'
import { AnthropicEndpoint, GeminiEndpoint, ModelProviderPreset, NewApiThreshold, OpenAiEndpoint, PROVIDER_HEADER_LIMIT, ProviderModel, ProviderSmallJobs, providerHeaderProblem } from './model-provider'
import { ModelProviderId } from './model-provider-id'
import { MAX_SQUAD_MEMBERS, MIN_SQUAD_MEMBERS, SquadMember } from './squad'

// A file the user carries between two Antumi homes. It holds settings only: credentials stay on
// the machine they were entered on, and are re-entered where they are missing.
export const CONFIG_TRANSFER_SCHEMA_VERSION = 1
export const CONFIG_TRANSFER_KIND = 'antumi-config'
export const CONFIG_TRANSFER_MAX_BYTES = 2 * 1024 * 1024
export const CONFIG_TRANSFER_LIMIT = 500

export const CONFIG_TRANSFER_CATEGORIES = ['agents', 'squads', 'discussionPresets', 'chatCommands', 'modelProviders', 'mcpServers'] as const
export const ConfigTransferCategory = z.enum(CONFIG_TRANSFER_CATEGORIES)
export type ConfigTransferCategory = z.infer<typeof ConfigTransferCategory>

// The fields a file carries for an agent. Skills name repositories this home installed, so they stay
// here. Description and instructions are free text: left out when they may hold a credential, which
// an import then keeps from the agent this home already has.
export const ConfigTransferAgentFields = AgentProfileFields.omit({ skills: true }).extend({
  description: z.string().trim().max(2000).optional(),
  instructions: z.string().trim().max(20000).optional()
})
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
// Role is free text and may be left out, as agents' instructions may.
export const ConfigTransferSquadMember = SquadMember.omit({ profile: true }).extend({
  role: z.string().trim().max(2000).optional()
})
export type ConfigTransferSquadMember = z.infer<typeof ConfigTransferSquadMember>

export const ConfigTransferSquadFields = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  instructions: z.string().trim().max(10000).optional(),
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

export const ConfigTransferDiscussionPresetMember = DiscussionMemberFields.extend({
  role: z.string().trim().max(2000).optional()
})
export type ConfigTransferDiscussionPresetMember = z.infer<typeof ConfigTransferDiscussionPresetMember>

export const ConfigTransferDiscussionPresetFields = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  members: z.array(ConfigTransferDiscussionPresetMember).min(MIN_DISCUSSION_MEMBERS).max(MAX_DISCUSSION_MEMBERS),
  chair: z.number().int().nonnegative(),
  format: DiscussionFormat.default('roundtable'),
  maxRounds: z.number().int().min(1).max(MAX_DISCUSSION_ROUNDS).default(DEFAULT_DISCUSSION_ROUNDS),
  anonymous: z.boolean().default(false),
  requirements: z.string().trim().max(MAX_DISCUSSION_REQUIREMENTS).optional()
}).superRefine((fields, ctx) => {
  if (fields.chair >= fields.members.length) ctx.addIssue({ code: 'custom', path: ['chair'], message: 'the chair must be one of the members', params: { reason: 'discussion-preset-chair-invalid' } })
})
export type ConfigTransferDiscussionPresetFields = z.infer<typeof ConfigTransferDiscussionPresetFields>

export const ConfigTransferDiscussionPreset = z.object({ sourceId: z.string().uuid(), fields: ConfigTransferDiscussionPresetFields })
export type ConfigTransferDiscussionPreset = z.infer<typeof ConfigTransferDiscussionPreset>

// A command's prompt is free text: one that may hold a credential never enters a file, and its
// description may be left out the same way.
export const ConfigTransferChatCommandFields = ChatCommandFields.extend({
  description: z.string().trim().max(200).optional()
})
export type ConfigTransferChatCommandFields = z.infer<typeof ConfigTransferChatCommandFields>

export const ConfigTransferChatCommand = z.object({ sourceId: z.string().uuid(), fields: ConfigTransferChatCommandFields })
export type ConfigTransferChatCommand = z.infer<typeof ConfigTransferChatCommand>

// Header names a provider needs, never their values: an opaque value may hold a credential, so the
// receiving home fills it in itself.
export const ConfigTransferHeaderKey = z.string().max(100).refine((name) => providerHeaderProblem(name, '') === null)
export const ConfigTransferHeaderKeys = z.array(ConfigTransferHeaderKey).max(PROVIDER_HEADER_LIMIT)

// Endpoints resolved as the provider shows them, never its key. Endpoint environment values travel
// only where they are the tuning values those keys name; an opaque one stays here.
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
  headerKeys: ConfigTransferHeaderKeys.default([]),
  smallJobs: ProviderSmallJobs.optional(),
  newApiThreshold: NewApiThreshold.optional()
}).superRefine((provider, ctx) => {
  const names = provider.headerKeys.map((name) => name.toLowerCase())
  if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', path: ['headerKeys'], message: 'header names must be unique', params: { reason: 'model-provider-header-duplicate' } })
})
export type ConfigTransferModelProvider = z.infer<typeof ConfigTransferModelProvider>

// Only which keys a server is given, never their values. A command, argument, URL or folder that
// looks like it carries a credential keeps the whole server out of the file.
export const ConfigTransferMcpServer = z.object({
  sourceId: McpServerName,
  name: McpServerName,
  enabled: z.boolean(),
  agents: z.array(AgentKind),
  transport: McpTransport
})
export type ConfigTransferMcpServer = z.infer<typeof ConfigTransferMcpServer>

export const CONFIG_TRANSFER_NOTE_CODES = ['credential-missing', 'credential-preserved', 'dependency-missing', 'detail', 'path-missing', 'secret-excluded', 'transport-disabled', 'unsupported', 'conflict'] as const
export const ConfigTransferNote = z.object({
  code: z.enum(CONFIG_TRANSFER_NOTE_CODES),
  message: z.string().min(1).max(500)
})
export type ConfigTransferNote = z.infer<typeof ConfigTransferNote>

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
}).strict()
export type ConfigTransferBundle = z.infer<typeof ConfigTransferBundle>

export const ConfigTransferAction = z.enum(['create', 'update', 'conflict'])
export type ConfigTransferAction = z.infer<typeof ConfigTransferAction>

export const ConfigTransferPreviewItem = z.object({
  category: ConfigTransferCategory,
  sourceId: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  action: ConfigTransferAction,
  targetId: z.string().max(200).nullable(),
  notes: z.array(ConfigTransferNote).default([])
})
export type ConfigTransferPreviewItem = z.infer<typeof ConfigTransferPreviewItem>

// A folder the file names that this machine may not have: a project a saved agent works in, a chat
// command's project, an MCP server's working directory.
export const ConfigTransferPath = z.object({
  path: z.string().min(1).max(4096),
  kind: z.enum(['project', 'working-directory']),
  category: ConfigTransferCategory,
  sourceId: z.string().min(1).max(200),
  ownerName: z.string().max(200),
  exists: z.boolean()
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

export const ConfigTransferPathMapping = z.object({ from: z.string().min(1).max(4096), to: z.string().trim().min(1).max(4096) })
export type ConfigTransferPathMapping = z.infer<typeof ConfigTransferPathMapping>

export const ConfigTransferImportRequest = z.object({
  token: z.string().min(1).max(100),
  conflicts: z.array(ConfigTransferConflictResolution).max(2000).default([]),
  pathMappings: z.array(ConfigTransferPathMapping).max(2000).default([])
})
export type ConfigTransferImportRequest = z.infer<typeof ConfigTransferImportRequest>

export const ConfigTransferImportResult = z.object({
  imported: z.array(z.object({
    category: ConfigTransferCategory,
    sourceId: z.string().max(200),
    targetId: z.string().max(200),
    action: z.enum(['created', 'updated'])
  })),
  skipped: z.array(z.object({ category: ConfigTransferCategory, sourceId: z.string().max(200), reason: z.string().max(200) })),
  failed: z.array(z.object({ category: ConfigTransferCategory, sourceId: z.string().max(200), error: z.string().max(500) })),
  notes: z.array(ConfigTransferNote)
})
export type ConfigTransferImportResult = z.infer<typeof ConfigTransferImportResult>
