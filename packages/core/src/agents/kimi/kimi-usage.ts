import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'smol-toml'
import { z } from 'zod'
import type { UsageWindow } from '@antumi/protocol'
import { fetchUsageJson, parseJson, UsageFetchError, type UsageReading } from '../../usage-source'
import { kimiHome } from './kimi-transcripts'

// Kimi Code's quota is on the managed provider's /usages endpoint, the one its own /usage panel reads with the
// CLI's OAuth sign-in. Antumi reads that sign-in and says what it read, or why it could not. It never refreshes
// the token itself: Kimi rotates refresh tokens, and using one here would make the CLI's next refresh fail.

const DEFAULT_BASE_URL = 'https://api.kimi.com/coding/v1'
const DEFAULT_OAUTH_HOST = 'https://auth.kimi.com'
const MANAGED_PROVIDER = 'managed:kimi-code'
const EARLY_MS = 60_000

const Config = z.object({
  default_model: z.string().optional(),
  models: z.record(z.string(), z.object({ provider: z.string().optional() })).optional(),
  providers: z.record(z.string(), z.object({
    base_url: z.string().optional(),
    api_key: z.string().optional(),
    api_key_env: z.string().optional(),
    oauth: z.object({
      storage: z.string().optional(),
      key: z.string().optional(),
      oauthHost: z.string().optional()
    }).optional()
  })).optional()
})

const Token = z.looseObject({
  access_token: z.string().default(''),
  refresh_token: z.string().default(''),
  expires_at: z.number().optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
  expires_in: z.number().optional(),
  revoked_reason_code: z.string().optional()
})
type KimiToken = z.infer<typeof Token>

// configured: a provider is set up, whether or not Antumi can see how it signs in.
// elsewhere: the managed sign-in is kept somewhere other than a file.
type KimiAuth = { baseUrl: string; tokenFile: string | null; apiKey: boolean; configured: boolean; elsewhere: boolean }

const normalize = (value: string): string => value.trim().replace(/\/+$/, '')

// The CLI's credential key: the shared default site keeps oauth/kimi-code; another site gets a scoped key.
export function kimiOAuthKey(oauthHost: string, baseUrl: string): string {
  const host = normalize(oauthHost)
  const base = normalize(baseUrl)
  if (host === DEFAULT_OAUTH_HOST && base === DEFAULT_BASE_URL) return 'oauth/kimi-code'
  const digest = createHash('sha256').update(JSON.stringify({ oauthHost: host, baseUrl: base })).digest('hex').slice(0, 16)
  return `oauth/kimi-code-env-${digest}`
}

function tokenStorageName(key: string): string | null {
  if (key === 'kimi-code' || key === 'oauth/kimi-code') return 'kimi-code'
  if (key.startsWith('oauth/') && key.length > 'oauth/'.length) return key.slice('oauth/'.length)
  if (!key.includes('/') && !key.startsWith('.')) return key
  return null
}

async function resolveKimiAuth(home?: string): Promise<KimiAuth> {
  const dir = home ?? kimiHome()
  const raw = await readFile(path.join(dir, 'config.toml'), 'utf8').catch(() => null)
  let config: z.infer<typeof Config> = {}
  if (raw !== null) {
    try { config = Config.safeParse(parse(raw)).data ?? {} } catch { config = {} }
  }
  const selected = config.default_model ? config.models?.[config.default_model]?.provider : undefined
  const provider = config.providers?.[MANAGED_PROVIDER] ?? (selected ? config.providers?.[selected] : undefined)
  const baseUrl = normalize(process.env.KIMI_CODE_BASE_URL ?? provider?.base_url ?? DEFAULT_BASE_URL)
  const oauthHost = normalize(process.env.KIMI_CODE_OAUTH_HOST ?? process.env.KIMI_OAUTH_HOST ?? provider?.oauth?.oauthHost ?? DEFAULT_OAUTH_HOST)
  const apiKey = Boolean(provider?.api_key?.trim() || (provider?.api_key_env && process.env[provider.api_key_env]?.trim()))
  const oauth = provider?.oauth ?? (config.providers ? undefined : { storage: 'file', key: 'oauth/kimi-code' })
  const known = { baseUrl, apiKey, configured: provider !== undefined }
  if (!oauth) return { ...known, tokenFile: null, elsewhere: false }
  const name = (oauth.storage ?? 'file') === 'file' ? tokenStorageName(oauth.key ?? kimiOAuthKey(oauthHost, baseUrl)) : null
  return { ...known, tokenFile: name ? path.join(dir, 'credentials', `${name}.json`) : null, elsewhere: name === null }
}

type TokenRead = { state: 'missing' } | { state: 'unreadable' } | { state: 'ok'; token: KimiToken }

async function readToken(file: string): Promise<TokenRead> {
  let text: string
  try { text = await readFile(file, 'utf8') } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    return missing ? { state: 'missing' } : { state: 'unreadable' }
  }
  const token = Token.safeParse(parseJson(text))
  return token.success ? { state: 'ok', token: token.data } : { state: 'unreadable' }
}

function expiresAtMs(token: KimiToken): number | null {
  if (typeof token.expires_at === 'number' && token.expires_at > 0) return token.expires_at * 1000
  const payload = token.access_token.split('.')[1]
  if (!payload) return null
  try {
    const claims = z.object({ exp: z.number().optional() }).safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
    return claims.success && claims.data.exp ? claims.data.exp * 1000 : null
  } catch {
    return null
  }
}

function fresh(token: KimiToken, now: number): boolean {
  if (!token.access_token) return false
  const at = expiresAtMs(token)
  return at === null || at > now + EARLY_MS
}

function accessTokenOf(token: KimiToken, now = Date.now()): string {
  if (!fresh(token, now)) throw new UsageFetchError('auth-expired', 'Kimi Code 的访问令牌已过期，运行一次 kimi 后会自动续期')
  return token.access_token
}

export async function kimiSignedIn(home?: string): Promise<boolean | null> {
  const auth = await resolveKimiAuth(home)
  if (auth.apiKey) return true
  if (auth.tokenFile === null) return null
  const read = await readToken(auth.tokenFile)
  if (read.state === 'missing') return false
  if (read.state === 'unreadable') return null
  return Boolean(read.token.access_token || read.token.refresh_token)
}

const QuotaEntry = z.looseObject({
  used_ratio: z.union([z.number(), z.string()]).nullish(),
  reset_time: z.string().nullish()
})
const UsageResponse = z.looseObject({
  usages: z.looseObject({
    limit_5h: QuotaEntry.nullish(),
    limit_7d: QuotaEntry.nullish(),
    limit_month_total: QuotaEntry.nullish(),
    limit_month_code: QuotaEntry.nullish()
  }).nullish()
})

const WINDOWS: ReadonlyArray<{ key: 'limit_5h' | 'limit_7d' | 'limit_month_total'; kind: UsageWindow['kind']; minutes: number }> = [
  { key: 'limit_5h', kind: 'session', minutes: 300 },
  { key: 'limit_7d', kind: 'weekly', minutes: 10_080 },
  { key: 'limit_month_total', kind: 'monthly', minutes: 43_200 }
]

function ratioOf(value: string | number | null | undefined): number | null {
  const ratio = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : null
}

// month_total is the account's monthly limit (Kimi Code's own panel shows month_code as part of it), so only the
// total is shown as the monthly window.
export function parseKimiUsage(body: unknown): UsageWindow[] {
  const parsed = UsageResponse.safeParse(body)
  const usages = parsed.success ? parsed.data.usages : undefined
  if (!usages) return []
  return WINDOWS.flatMap(({ key, kind, minutes }) => {
    const entry = usages[key]
    const ratio = ratioOf(entry?.used_ratio)
    if (!entry || ratio === null) return []
    const reset = entry.reset_time ? Date.parse(entry.reset_time) : Number.NaN
    return [{ kind, model: null, usedPercent: Math.round(ratio * 1000) / 10, windowMinutes: minutes, resetsAt: Number.isFinite(reset) ? reset : null }]
  })
}

export async function readKimiUsage(home?: string): Promise<UsageReading> {
  const auth = await resolveKimiAuth(home)
  if (auth.tokenFile === null) {
    if (auth.elsewhere && !auth.apiKey) throw new UsageFetchError('request-failed', 'Kimi Code 的登录凭据不在文件里，无法读取额度')
    // Signed out of Kimi, or on a provider of the user's own: no quota to read, which is not a failed reading.
    return auth.configured ? { signedIn: true, windows: [], plan: null } : { signedIn: false }
  }
  const read = await readToken(auth.tokenFile)
  if (read.state === 'missing') return { signedIn: false }
  if (read.state === 'unreadable') throw new UsageFetchError('request-failed', '无法读取 Kimi Code 的登录凭据')
  const { token } = read
  if (token.revoked_reason_code) throw new UsageFetchError('auth-expired', 'Kimi Code 登录已失效，请在终端运行 kimi login')
  if (!token.access_token && !token.refresh_token) return { signedIn: false }
  const accessToken = accessTokenOf(token)
  let body: unknown
  try {
    body = await fetchUsageJson(`${auth.baseUrl}/usages`, { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }, undefined, undefined, 'kimi')
  } catch (error) {
    // A provider without the managed quota endpoint has no windows to show, which is not a failed reading.
    if (error instanceof UsageFetchError && error.details?.httpStatus === 404) return { signedIn: true, windows: [], plan: null }
    throw error
  }
  const response = UsageResponse.safeParse(body)
  if (!response.success || response.data.usages == null) throw new UsageFetchError('request-failed', 'Kimi 的额度响应无法识别')
  return { signedIn: true, windows: parseKimiUsage(body), plan: null }
}
