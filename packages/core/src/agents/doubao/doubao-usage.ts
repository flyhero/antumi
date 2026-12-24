import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fetchUsageJson, UsageFetchError, type UsageReading } from '../../usage-source'
import { buildDoubaoHeaders, buildDoubaoRequestContext, DOUBAO_ORIGIN } from './doubao-api'
import { readDoubaoCliSession, type DoubaoCliSession } from './doubao-auth'

const QUOTA_SUMMARY = '/alice/commerce/sale/subscription/quota/summary/'
const SIGNED_OUT_CODES = new Set([10003, 100001, 100005, 710010101])

const QuotaSummary = z.looseObject({
  code: z.union([z.number(), z.string()]).optional(),
  data: z.looseObject({
    quota_remaining_amount: z.union([z.string(), z.number()]).optional(),
    current_subscription: z.looseObject({
      display: z.looseObject({
        product_name: z.string().optional(),
        short_name: z.string().optional()
      }).nullish()
    }).nullish()
  }).nullish()
})

function normalizeBalance(raw: string | number | undefined): string | null {
  if (raw === undefined) return null
  const text = String(raw).replace(/,/g, '').trim()
  return /^\d+(?:\.\d+)?$/.test(text) ? text : null
}

function normalizeCode(code: number | string | undefined): number | null {
  if (typeof code === 'number' && Number.isSafeInteger(code)) return code
  if (typeof code === 'string' && /^-?\d+$/.test(code.trim())) return Number(code.trim())
  return null
}

export function parseDoubaoQuotaSummary(raw: unknown): UsageReading | null {
  const parsed = QuotaSummary.safeParse(raw)
  if (!parsed.success) return null
  const code = normalizeCode(parsed.data.code)
  if (code !== null && SIGNED_OUT_CODES.has(code)) {
    throw new UsageFetchError('auth-expired', `豆包登录已过期（错误码 ${code}）`, { serviceCode: code })
  }
  if (code !== 0) return null
  const data = parsed.data.data
  if (!data) return null
  const balance = normalizeBalance(data.quota_remaining_amount)
  const display = data.current_subscription?.display
  const plan = display?.short_name?.trim() || display?.product_name?.trim() || null
  if (balance === null) {
    return { signedIn: true, windows: [], plan }
  }
  return {
    signedIn: true,
    windows: [],
    plan,
    wallet: { balance, hasCredits: Number(balance) > 0, unlimited: false }
  }
}

export type DoubaoUsageDeps = {
  readSession?: () => Promise<DoubaoCliSession | 'unsupported-sign-in' | null>
  fetchJson?: (url: string, headers: Record<string, string>, body: string) => Promise<unknown>
}

export async function readDoubaoUsage(_home?: string, _account?: unknown, deps: DoubaoUsageDeps = {}): Promise<UsageReading> {
  // A sign-in that is there but cannot be decrypted is a failed reading, not a sign-out.
  const session = await (deps.readSession ?? readDoubaoCliSession)().catch(() => {
    throw new UsageFetchError('request-failed', '无法读取豆包 CLI 登录态')
  })
  if (session === null || session === 'unsupported-sign-in') return { signedIn: false }
  const ctx = buildDoubaoRequestContext(session.deviceId)
  const query = new URLSearchParams({ ...ctx.params, web_tab_id: randomUUID() })
  const url = `${DOUBAO_ORIGIN}${QUOTA_SUMMARY}?${query.toString()}`
  const headers = buildDoubaoHeaders(session.cookieHeader)
  const fetchJson = deps.fetchJson ?? ((target, hdrs, body) => fetchUsageJson(target, hdrs, body, 15_000, 'doubao'))
  const raw = await fetchJson(url, headers, '{}')
  const reading = parseDoubaoQuotaSummary(raw)
  if (!reading) throw new UsageFetchError('request-failed', '无法读取豆包额度余额')
  return reading
}
