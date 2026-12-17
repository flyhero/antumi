import type { ChatContextUse } from '@antumi/protocol'

// The desktop's own thresholds, kept as the default for the phone's setting.
export const DEFAULT_CONTEXT_THRESHOLDS = { warning: 60, critical: 85 } as const

export type ContextThresholds = { warning: number; critical: number }
export type ContextLevel = 'normal' | 'warning' | 'critical'

// A saved value outside the percentages, or a warning that caught up with the critical one,
// is put back in order rather than hiding the chat's context use.
export function normalizeContextThresholds(warning: number, critical: number): ContextThresholds {
  const below = Number.isFinite(warning) ? Math.min(99, Math.max(1, Math.round(warning))) : DEFAULT_CONTEXT_THRESHOLDS.warning
  const above = Number.isFinite(critical) ? Math.min(100, Math.max(below + 1, Math.round(critical))) : DEFAULT_CONTEXT_THRESHOLDS.critical
  return { warning: below, critical: above }
}

// No window means no share to judge, so the chat shows the token count alone.
export function contextLevel(context: Pick<ChatContextUse, 'used' | 'window'> | null | undefined, thresholds: ContextThresholds = DEFAULT_CONTEXT_THRESHOLDS): ContextLevel | null {
  if (!context?.window || context.window <= 0) return null
  const percent = Math.min(1, context.used / context.window) * 100
  return percent >= thresholds.critical ? 'critical' : percent >= thresholds.warning ? 'warning' : 'normal'
}
