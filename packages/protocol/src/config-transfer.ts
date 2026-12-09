import { z } from 'zod'
import { AgentKind } from './agent'
import { AgentProfileFields } from './agent-profile'
import { ChatCommandFields } from './chat-commands'
import { DiscussionPresetFields } from './discussion-preset'
import { McpServerName, McpTransport } from './mcp'
import { AnthropicEndpoint, GeminiEndpoint, ModelProviderPreset, NewApiThreshold, OpenAiEndpoint, ProviderHeaders, ProviderModel, ProviderSmallJobs } from './model-provider'
import { ModelProviderId } from './model-provider-id'
import { SquadFields } from './squad'

// A file the user carries between two Antumi homes. It holds settings only: credentials stay on
// the machine they were entered on, and are re-entered where they are missing.
export const CONFIG_TRANSFER_SCHEMA_VERSION = 1
export const CONFIG_TRANSFER_KIND = 'antumi-config'
export const CONFIG_TRANSFER_MAX_BYTES = 2 * 1024 * 1024
export const CONFIG_TRANSFER_LIMIT = 500

export const CONFIG_TRANSFER_CATEGORIES = ['agents', 'squads', 'discussionPresets', 'chatCommands', 'modelProviders', 'mcpServers'] as const
export const ConfigTransferCategory = z.enum(CONFIG_TRANSFER_CATEGORIES)
export type ConfigTransferCategory = z.infer<typeof ConfigTransferCategory>

// A saved agent as its settings read, with the group it is filed under by name: group ids are the
// exporting home's own.
export const ConfigTransferAgent = z.object({
  sourceId: z.string().uuid(),
  groupName: z.string().trim().min(1).max(60).nullable().default(null),
  fields: AgentProfileFields
})
export type ConfigTransferAgent = z.infer<typeof ConfigTransferAgent>

// A team's member ids and its leader's are the exporting home's own; an import gives them new ones.
export const ConfigTransferSquad = z.object({ sourceId: z.string().uuid(), fields: SquadFields })
export type ConfigTransferSquad = z.infer<typeof ConfigTransferSquad>

export const ConfigTransferDiscussionPreset = z.object({ sourceId: z.string().uuid(), fields: DiscussionPresetFields })
export type ConfigTransferDiscussionPreset = z.infer<typeof ConfigTransferDiscussionPreset>

export const ConfigTransferChatCommand = z.object({ sourceId: z.string().uuid(), fields: ChatCommandFields })
export type ConfigTransferChatCommand = z.infer<typeof ConfigTransferChatCommand>

// Endpoints resolved as the provider shows them, never its key. Headers and endpoint environment
// values that look like credentials are left out by the exporter, and again by the importer.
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
  headers: ProviderHeaders.optional(),
  smallJobs: ProviderSmallJobs.optional(),
  newApiThreshold: NewApiThreshold.optional()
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

export const CONFIG_TRANSFER_NOTE_CODES = ['credential-missing', 'credential-preserved', 'dependency-missing', 'detail', 'path-missing', 'secret-excluded', 'unsupported', 'conflict'] as const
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
