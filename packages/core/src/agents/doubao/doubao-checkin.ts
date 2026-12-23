import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fetchWithAgentProxy } from '../../agent-proxy'
import { UsageFetchError } from '../../usage-source'
import type { CheckinReading } from '../agent-adapter'
import { buildDoubaoHeaders, buildDoubaoRequestContext, DOUBAO_AID, DOUBAO_ORIGIN } from './doubao-api'
import { readDoubaoCliSession, type DoubaoCliSession } from './doubao-auth'
import { resolveDoubaoClientVersions, type DoubaoClientVersions } from './doubao-client-versions'

// Doubao daily check-in status, read-only: launch -> campaign detail uses the local Doubao CLI sign-in
// (Windows DPAPI, read-only) and the CLI's own device id, with the version of the local desktop app. No
// signed request and no claim: the user checks in in the Doubao desktop app.

const TIMEZONE = 'Asia/Shanghai'
const LAUNCH_PATH = '/alice/user/launch'
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
const REQUEST_TIMEOUT_MS = 15_000
const SIGNED_OUT_CODES = new Set([10003, 100001, 100005, 710010101])

const Envelope = z.looseObject({
  code: z.union([z.number(), z.string()]).optional(),
  msg: z.string().optional(),
  data: z.unknown().optional()
})

const LaunchData = z.looseObject({
  ug_campaign_info: z.looseObject({
    campaign_group_code: z.string().nullish()
  }).nullish()
})

const DailyCheckin = z.looseObject({
  checked_in_today: z.boolean().optional(),
  continuous_days: z.number().int().nonnegative().optional()
})

const DetailData = z.looseObject({
  tasks: z.array(z.looseObject({
    campaign_code: z.string().optional(),
    daily_checkin: DailyCheckin.nullish()
  })).nullable()
})

function normalizeCode(code: number | string | undefined): number | null {
  if (typeof code === 'number' && Number.isSafeInteger(code)) return code
  if (typeof code === 'string' && /^-?\d+$/.test(code.trim())) return Number(code.trim())
  return null
}

export type DoubaoHttpResponse = {
  status: number
  json(): Promise<unknown>
}

export type DoubaoCheckinDeps = {
  readSession?: () => Promise<DoubaoCliSession | 'unsupported-sign-in' | null>
  resolveVersions?: () => Promise<DoubaoClientVersions | null>
  fetch?: (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<DoubaoHttpResponse>
}

async function postReadOnly(session: DoubaoCliSession, versions: DoubaoClientVersions, route: string, body: Record<string, unknown>, deps: DoubaoCheckinDeps): Promise<z.infer<typeof Envelope>> {
  const ctx = buildDoubaoRequestContext(session.deviceId, {
    pc_version: versions.pcVersion,
    runtime_version: versions.runtimeVersion
  })
  const query = new URLSearchParams({ ...ctx.params, web_tab_id: randomUUID() })
  const url = `${DOUBAO_ORIGIN}${route}?${query.toString()}`
  const headers = buildDoubaoHeaders(session.cookieHeader)
  const doFetch = deps.fetch ?? ((target, init) => fetchWithAgentProxy('doubao', target, init))
  let response: DoubaoHttpResponse
  try {
    response = await doFetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (error) {
    throw new UsageFetchError('request-failed', error instanceof Error ? error.message : String(error))
  }
  if (response.status === 401 || response.status === 403) {
    throw new UsageFetchError('auth-expired', `豆包登录已过期（HTTP ${response.status}）`, { httpStatus: response.status })
  }
  if (response.status < 200 || response.status >= 300) {
    throw new UsageFetchError('request-failed', `豆包接口返回 HTTP ${response.status}`, { httpStatus: response.status })
  }
  const parsed = Envelope.safeParse(await response.json().catch(() => null))
  if (!parsed.success) throw new UsageFetchError('request-failed', '豆包签到回答无法识别')
  const code = normalizeCode(parsed.data.code)
  if (code !== null && SIGNED_OUT_CODES.has(code)) {
    throw new UsageFetchError('auth-expired', `豆包不接受当前登录态（错误码 ${code}）`, { serviceCode: code })
  }
  return parsed.data
}

// An answer without a code is left to its data, which is checked next.
function requireSuccess(answer: z.infer<typeof Envelope>): void {
  const code = normalizeCode(answer.code)
  if (code === null || code === 0) return
  throw new UsageFetchError('request-failed', `豆包签到状态查询失败（错误码 ${code}）`, { serviceCode: code })
}

export async function readDoubaoCheckinStatus(deps: DoubaoCheckinDeps = {}): Promise<CheckinReading | 'unsupported-sign-in' | 'device-missing' | null> {
  const session = await (deps.readSession ?? readDoubaoCliSession)()
  if (session === 'unsupported-sign-in') return 'unsupported-sign-in'
  if (!session) return null
  const versions = await (deps.resolveVersions ?? resolveDoubaoClientVersions)()
  if (!versions) return 'device-missing'
  const launch = await postReadOnly(session, versions, LAUNCH_PATH, { aid: DOUBAO_AID }, deps)
  requireSuccess(launch)
  // Only an answer that was understood says there is no campaign: anything else is a failed query, which can be retried.
  const launched = LaunchData.safeParse(launch.data)
  if (!launched.success) throw new UsageFetchError('request-failed', '豆包签到活动信息无法识别')
  const group = launched.data.ug_campaign_info?.campaign_group_code?.trim()
  if (!group) return { active: false, checkedIn: false, streakDays: null }
  const detail = await postReadOnly(session, versions, DETAIL_PATH, { campaign_group_code: group }, deps)
  requireSuccess(detail)
  const detailed = DetailData.safeParse(detail.data)
  if (!detailed.success) throw new UsageFetchError('request-failed', '豆包活动详情无法识别')
  const task = detailed.data.tasks?.find((entry) => entry.campaign_code === 'daily_signin')
  if (!task) return { active: false, checkedIn: false, streakDays: null }
  const checkin = task.daily_checkin
  if (!checkin || checkin.checked_in_today === undefined) {
    throw new UsageFetchError('request-failed', '豆包活动详情中未找到每日签到任务')
  }
  return {
    active: true,
    checkedIn: checkin.checked_in_today,
    streakDays: checkin.continuous_days ?? null
  }
}

export const DOUBAO_CHECKIN_TIMEZONE = TIMEZONE
