import { z } from 'zod'
import { AgentKind } from './agent'
import { UsageWindowKind } from './usage'

export const QuotaAlert = z.object({
  id: z.string().uuid(),
  target: z.object({ kind: z.literal('agent'), agent: AgentKind, account: z.string() }),
  subject: z.string(),
  window: UsageWindowKind,
  model: z.string().nullable(),
  level: z.enum(['low', 'exhausted', 'restored']),
  resetsAt: z.number().nullable()
})
export type QuotaAlert = z.infer<typeof QuotaAlert>

export function quotaTarget(alert: QuotaAlert): string {
  return [alert.target.agent, alert.target.account].join('/')
}

const periods = {
  session: ['5 小时', '5-hour'], daily: ['每日', 'Daily'], weekly: ['每周', 'Weekly'], monthly: ['每月', 'Monthly']
}
const levels = { low: ['额度偏低', 'Quota low'], exhausted: ['额度耗尽', 'Quota exhausted'], restored: ['额度恢复', 'Quota restored'] }

// Pushes may be shown while JS is stopped. Both delivery routes carry the same words.
export function quotaAlertText(alert: QuotaAlert, chinese: boolean) {
  const i = chinese ? 0 : 1
  const reset = alert.resetsAt === null ? '' : new Date(alert.resetsAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
  return { title: alert.subject, body: [alert.model, periods[alert.window][i], levels[alert.level][i], reset && (chinese ? '重置 ' : 'Resets ') + reset].filter(Boolean).join(' · ') }
}
