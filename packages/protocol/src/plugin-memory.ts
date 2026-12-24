import { z } from 'zod'
import { translationsOf } from './localization'
import { PluginPromptContextAnswer, PROMPT_CONTEXT_MESSAGE_LIMIT, PROMPT_CONTEXT_SCOPES } from './plugin-prompt-context'

// A plugin as the external memory store (docs/PLUGINS.md, 记忆库): asked for what it remembers
// before each message the user sends, and handed those messages to keep when it takes them. Unlike
// promptContext it has no match, being asked every time, so at most one plugin is the store.
export const MEMORY_SCOPES = PROMPT_CONTEXT_SCOPES
export const PluginMemoryDeclaration = z.object({
  label: z.string().min(1).max(64),
  translations: translationsOf(z.object({ label: z.string().min(1).max(64).optional() })).optional(),
  // Whether it also takes the user's messages to keep.
  remember: z.boolean().optional()
})
export type PluginMemoryDeclaration = z.infer<typeof PluginMemoryDeclaration>

// conversationId: only for a plugin that may read the conversation. at: when the message was sent, in
// milliseconds since the epoch, however much later it is handed over. project: the user's project the
// conversation works in, the absolute path of its repository's main checkout whichever worktree that
// is; only for a plugin with conversations:read, and absent where there is none.
export const PluginMemoryMessage = z.object({
  text: z.string().max(PROMPT_CONTEXT_MESSAGE_LIMIT), conversationId: z.string().min(1).max(200).optional(),
  at: z.number().optional(), project: z.string().min(1).max(4096).optional()
})
export type PluginMemoryMessage = z.infer<typeof PluginMemoryMessage>
// What it remembers that may bear on the message; null (or an empty text) adds nothing.
export const PluginMemoryAnswer = PluginPromptContextAnswer
export type PluginMemoryAnswer = z.infer<typeof PluginMemoryAnswer>
