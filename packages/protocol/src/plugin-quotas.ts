import { z } from 'zod'
import { translationsOf } from './localization'
import { PluginIcon } from './plugin-icon'

// A quota a plugin reads (contributes.quotas), shown in the status bar and under 额度 beside the
// built-in ones. Core asks for it every 15 minutes, or when the last reading said to
// (nextReadMinutes); how clients get it is PluginQuota (usage.ts).
export const MAX_PLUGIN_QUOTAS = 4
export const PluginQuotaId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
const Title = z.string().min(1).max(64)
// The bounds core holds nextReadMinutes to: each read starts a process, and mostly asks a service.
export const PLUGIN_QUOTA_READ_MINUTES = { usual: 15, least: 5, most: 1440 } as const
export const PluginQuotaDeclaration = z.object({
  id: PluginQuotaId, title: Title, translations: translationsOf(z.object({ title: Title.optional() })).optional(),
  // Its mark; the plugin's own without one.
  icon: PluginIcon.optional()
})
export type PluginQuotaDeclaration = z.infer<typeof PluginQuotaDeclaration>

// Which account of the service something is of: an identifier that stays the same and is no secret.
// Not a name, an address or a constant, which two accounts could share or one could change. Core
// keeps it in memory, never sends it to a client and stores only a keyed hash of it.
export const PluginSubject = z.string().min(1).max(200).regex(/^\S+$/).refine((subject) => subject !== 'default' && !/^[^@]+@[^@]+\.[^@]+$/.test(subject), { message: 'subject is the service\'s own identifier of the account, not an email address or a constant' })

// 2000-01-01 in milliseconds: a time in seconds stays below it for tens of thousands of years.
const EARLIEST_RESET = 946_684_800_000
// What the backend's quota method returns: plan windows, a balance as the service prints it, or both.
export const PluginQuotaReading = z.object({
  // The account it is of, which a check-in on this quota needs (contributes.checkins).
  subject: PluginSubject.optional(),
  plan: z.string().max(120).nullable().optional(),
  windows: z.array(z.object({
    windowMinutes: z.number().int().positive(),
    usedPercent: z.number().min(0).max(100),
    resetsAt: z.number().min(EARLIEST_RESET, { message: 'resetsAt is Unix milliseconds, and this looks like seconds: multiply it by 1000' }).nullable().optional(),
    // Set when the limit is one model's.
    model: z.string().min(1).max(120).nullable().optional(),
    // What to call it in place of its length, in the user's language: an add-on pack beside the
    // plan's own month.
    label: z.string().trim().min(1).max(24).nullable().optional()
  })).max(20).optional(),
  wallet: z.object({ balance: z.string().trim().min(1).max(60) }).nullable().optional(),
  // When to read it again. One out of bounds is held to them (PLUGIN_QUOTA_READ_MINUTES), not
  // refused: it may be what the user typed into a setting of the plugin's.
  nextReadMinutes: z.number().positive().nullable().optional()
}).superRefine(({ windows = [], wallet }, context) => {
  if (windows.length === 0 && !wallet) context.addIssue({ code: 'custom', message: 'A reading has at least one window or a wallet' })
  const seen = new Set<string>()
  windows.forEach(({ windowMinutes, model, label }, index) => {
    const key = JSON.stringify([windowMinutes, model ?? null, label ?? null])
    if (seen.has(key)) context.addIssue({ code: 'custom', path: ['windows', index], message: 'Two windows have the same windowMinutes, model and label' })
    seen.add(key)
  })
})
export type PluginQuotaReading = z.infer<typeof PluginQuotaReading>
