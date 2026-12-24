import { z } from 'zod'
import { AgentKind } from './agent'
import { ModelProviderId } from './model-provider'

// The whole text is written out again, so it has to fit a small model's answer and the wait for it.
export const MAX_ENHANCE_TEXT = 4_000
export const MAX_ENHANCE_QUOTES = 10
export const MAX_ENHANCE_QUOTE = 2_000
export const MAX_ENHANCE_NOTE = 500
export const MAX_ENHANCE_REQUIREMENTS = 1_000

// A composer's unsent message to be rewritten more clearly (prompts.enhance, feature prompt-enhance).
// References in it are written as promptReference has them, for the client to put back.
export const PromptEnhanceAsk = z.object({
  text: z.string().trim().min(1).max(MAX_ENHANCE_TEXT),
  // Who to ask, in order, as agentProfiles.draft takes them: the first that takes quick requests.
  agents: z.array(z.object({ agent: AgentKind, model: z.string().trim().min(1).max(200).optional(), modelProvider: ModelProviderId.nullable().optional() })).min(1).max(40),
  // The conversation it is written in: its latest messages tell what the text refers to.
  conversationId: z.string().uuid().optional(),
  // The passages quoted with the message, cut short by the client. They go with it as they are, so
  // they are read, never rewritten.
  quotes: z.array(z.object({ text: z.string().max(MAX_ENHANCE_QUOTE), note: z.string().max(MAX_ENHANCE_NOTE) })).max(MAX_ENHANCE_QUOTES).optional(),
  // How the user wants messages rewritten, on top of the built-in rules.
  requirements: z.string().trim().max(MAX_ENHANCE_REQUIREMENTS).optional()
})
export type PromptEnhanceAsk = z.input<typeof PromptEnhanceAsk>
export const PromptEnhanced = z.object({ text: z.string(), agent: AgentKind, model: z.string().nullable() })
export type PromptEnhanced = z.infer<typeof PromptEnhanced>

// A reference in the text a model rewrites: numbered, with its name for the model to read.
export function promptReference(index: number, label: string): string {
  return `⟦${index}:${label.replace(/[⟦⟧\n]/g, ' ')}⟧`
}
export const PROMPT_REFERENCE = /⟦(\d+)(?::[^⟦⟧]*)?⟧/g
