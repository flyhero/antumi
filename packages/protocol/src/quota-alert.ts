import { z } from 'zod'
import { AgentKind } from './agent'
import { USAGE_WINDOW_KINDS } from './usage'
import type { NewApiQuota } from './model-provider'

export const QuotaAlert = z.object({
  id: z.string().uuid(),
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('agent'), agent: AgentKind, account: z.string() }),
    z.object({ kind: z.literal('provider'), id: z.string() })
  ]),
  subject: z.string(),
  window: z.enum([...USAGE_WINDOW_KINDS, 'key', 'balance']),
  model: z.string().nullable(),
  level: z.enum(['low', 'exhausted', 'restored']),
  resetsAt: z.number().nullable()
})
export type QuotaAlert = z.infer<typeof QuotaAlert>

export function quotaTarget({ target }: Pick<QuotaAlert, 'target'>): string {
  return target.kind === 'agent' ? [target.agent, target.account].join('/') : 'provider/' + target.id
}

export function newApiQuotaText(quota: NewApiQuota | undefined, chinese: boolean): string[] {
  if (quota?.status !== 'ok') {
    const status = {
      pending: ['等待查询额度', 'Waiting for quota'], denied: ['额度查询权限不足', 'Quota access denied'],
      unsupported: ['站点不支持额度查询', 'Quota endpoint unsupported'], failed: ['额度查询失败', 'Quota query failed'],
      'no-key': ['缺少 API Key', 'Missing API key']
    }
    return [status[quota?.status ?? 'pending'][chinese ? 0 : 1]!]
  }
  const format = (n: number) => n.toLocaleString(chinese ? 'zh-CN' : 'en')
  const key = quota.key === null ? (chinese ? '无限' : 'Unlimited') : format(quota.key)
  return [(chinese ? 'Key 余量：' : 'Key quota: ') + key, quota.balance === null
    ? (chinese ? '账户余额不可读取' : 'Account balance unavailable')
    : (chinese ? '账户余额：' : 'Account balance: ') + format(quota.balance)]
}

const periods = {
  key: ['Key 余量', 'Key quota'], balance: ['账户余额', 'Account balance'],
  session: ['5 小时', '5-hour'], daily: ['每日', 'Daily'], weekly: ['每周', 'Weekly'], monthly: ['每月', 'Monthly']
}
const levels = { low: ['额度偏低', 'Quota low'], exhausted: ['额度耗尽', 'Quota exhausted'], restored: ['额度恢复', 'Quota restored'] }

// Pushes may be shown while JS is stopped. Both delivery routes carry the same words.
export function quotaAlertText(alert: QuotaAlert, chinese: boolean) {
  const i = chinese ? 0 : 1
  const reset = alert.resetsAt === null ? '' : new Date(alert.resetsAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
  return { title: alert.subject, body: [alert.model, periods[alert.window][i], levels[alert.level][i], reset && (chinese ? '重置 ' : 'Resets ') + reset].filter(Boolean).join(' · ') }
}
