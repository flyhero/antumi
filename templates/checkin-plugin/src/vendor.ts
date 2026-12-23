import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'

export type Account = { account: string; day: string; points: number; checkedIn: boolean; streak: number }

export const text = ({ locale }: Pick<PluginCallFields, 'locale'>, zh: string, en: string): string => locale === 'en' ? en : zh

function request(context: PluginCallFields, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = { ...init.headers, authorization: `Bearer ${context.secrets.token ?? ''}` }
  return fetch(new URL(path, String(context.settings.endpoint)), { ...init, headers, signal: context.signal })
}

// Only what is needed is read from an answer, and an answer that is not one says so without its body.
function account(value: unknown): Account | undefined {
  if (typeof value !== 'object' || value === null) return
  const { account, day, points, checkedIn, streak } = value as Partial<Record<keyof Account, unknown>>
  if (typeof account !== 'string' || typeof day !== 'string' || typeof points !== 'number' || typeof checkedIn !== 'boolean' || typeof streak !== 'number') return
  return { account, day, points, checkedIn, streak }
}

export async function readAccount(context: PluginCallFields): Promise<Account> {
  let response: Response
  try { response = await request(context, '/me') } catch { throw new PluginError(text(context, '连不上服务', 'The service cannot be reached')) }
  if (response.status === 401) throw new PluginError(text(context, '访问令牌无效，请在插件设置里重新填写', 'The access token is not valid. Enter it again in the plugin\'s settings'))
  const read = response.ok ? account(await response.json().catch(() => undefined)) : undefined
  if (!read) throw new PluginError(text(context, `服务返回了看不懂的结果（${response.status}）`, `The service answered something unexpected (${response.status})`))
  return read
}

export type Submitted = { status: 'claimed'; reward: number; result: Account } | { status: 'already'; result: Account } | { status: 'captcha' | 'refused' | 'unknown' }

// Sends one claim and never a second: whatever is not a plain answer is unknown, for Antumi to look up.
export async function submitCheckin(context: PluginCallFields, attemptId: string): Promise<Submitted> {
  try {
    const response = await request(context, '/checkin', { method: 'POST', headers: { 'idempotency-key': attemptId } })
    if (response.status === 403) return { status: 'captcha' }
    if (response.status === 422) return { status: 'refused' }
    const body: unknown = response.ok || response.status === 409 ? await response.json() : undefined
    const done = account(body)
    if (!done?.checkedIn) return { status: 'unknown' }
    if (response.status === 409) return { status: 'already', result: done }
    const reward = typeof body === 'object' && body !== null && 'reward' in body ? body.reward : undefined
    return typeof reward === 'number' ? { status: 'claimed', reward, result: done } : { status: 'unknown' }
  } catch { return { status: 'unknown' } }
}
