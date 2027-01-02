import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { kimiOAuthKey, kimiSignedIn, parseKimiUsage, readKimiUsage } from './kimi-usage'

const config = `default_model = "kimi-code/k3.2-flash"
[providers."managed:kimi-code"]
base_url = "https://api.kimi.com/coding/v1"
type = "kimi"
api_key = ""
[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code"
[models."kimi-code/k3.2-flash"]
provider = "managed:kimi-code"
model = "k3.2-flash"
`

// Shaped as api.kimi.com/coding/v1/usages answers the CLI's managed sign-in.
const usage = {
  limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', used: '1', remaining: '99', resetTime: '2027-01-01T10:46:25.979796Z' } }],
  usages: {
    limit_5h: { used_ratio: 0.0133, reset_time: '2027-01-01T10:46:25Z' },
    limit_7d: { used_ratio: 0.2, reset_time: '2027-01-08T08:46:25Z' },
    limit_month_total: { used_ratio: 0.0564, reset_time: '2027-01-29T08:46:25Z' },
    limit_month_code: { used_ratio: 0.0492, reset_time: '2027-01-29T08:46:25Z' }
  }
}

describe('Kimi usage', () => {
  let home: string
  const tokenFile = () => path.join(home, 'credentials', 'kimi-code.json')
  const signIn = async (token: Record<string, unknown>) => {
    await mkdir(path.dirname(tokenFile()), { recursive: true })
    await writeFile(tokenFile(), JSON.stringify(token))
  }
  const future = () => Math.floor(Date.now() / 1000) + 3600
  const freshToken = { access_token: 'access-fresh', refresh_token: 'refresh-1', expires_at: future(), expires_in: 900, scope: 'kimi-code', token_type: 'Bearer' }

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'antumi-kimi-usage-'))
    await writeFile(path.join(home, 'config.toml'), config)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    await rm(home, { recursive: true, force: true })
  })

  it('reads the 5-hour, weekly and monthly windows from the managed usage answer', () => {
    expect(parseKimiUsage(usage)).toEqual([
      { kind: 'session', model: null, usedPercent: 1.3, windowMinutes: 300, resetsAt: Date.parse('2027-01-01T10:46:25Z') },
      { kind: 'weekly', model: null, usedPercent: 20, windowMinutes: 10_080, resetsAt: Date.parse('2027-01-08T08:46:25Z') },
      { kind: 'monthly', model: null, usedPercent: 5.6, windowMinutes: 43_200, resetsAt: Date.parse('2027-01-29T08:46:25Z') }
    ])
    expect(parseKimiUsage({ usages: { limit_5h: { used_ratio: '0.25' } } })).toEqual([
      { kind: 'session', model: null, usedPercent: 25, windowMinutes: 300, resetsAt: null }
    ])
    expect(parseKimiUsage({ usages: {} })).toEqual([])
    expect(parseKimiUsage({ limits: [] })).toEqual([])
  })

  it('reports a stored Kimi Code sign-in as signed in and a missing one as signed out', async () => {
    expect(await kimiSignedIn(home)).toBe(false)
    await signIn(freshToken)
    expect(await kimiSignedIn(home)).toBe(true)
    await signIn({ access_token: '', refresh_token: '' })
    expect(await kimiSignedIn(home)).toBe(false)
  })

  it('uses a fresh access token, reads the quota and does not rewrite the saved sign-in', async () => {
    await signIn(freshToken)
    const before = await readFile(tokenFile(), 'utf8')
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return Response.json(usage)
    }))
    const reading = await readKimiUsage(home)
    expect(reading).toMatchObject({ signedIn: true, plan: null })
    expect(reading.signedIn && reading.windows).toHaveLength(3)
    expect(calls.map((call) => call.url)).toEqual(['https://api.kimi.com/coding/v1/usages'])
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer access-fresh')
    expect(await readFile(tokenFile(), 'utf8')).toBe(before)
  })

  it('reports an expired access token as expired without using the CLI’s refresh token', async () => {
    await signIn({ ...freshToken, access_token: 'access-old', expires_at: Math.floor(Date.now() / 1000) - 60 })
    const before = await readFile(tokenFile(), 'utf8')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await expect(readKimiUsage(home)).rejects.toMatchObject({ code: 'auth-expired' })
    expect(fetch).not.toHaveBeenCalled()
    expect(await readFile(tokenFile(), 'utf8')).toBe(before)
  })

  it('reports a token the CLI marked revoked as expired even when both tokens were cleared', async () => {
    await signIn({ access_token: '', refresh_token: '', revoked_reason_code: 'invalid_grant' })
    vi.stubGlobal('fetch', vi.fn())
    await expect(readKimiUsage(home)).rejects.toMatchObject({ code: 'auth-expired' })
  })

  it('agrees with the sign-in check when the credential is not a readable file', async () => {
    await writeFile(path.join(home, 'config.toml'), `default_model = "kimi-code/k3.2-flash"
[providers."managed:kimi-code"]
base_url = "https://api.kimi.com/coding/v1"
type = "kimi"
[providers."managed:kimi-code".oauth]
storage = "keyring"
key = "oauth/kimi-code"
[models."kimi-code/k3.2-flash"]
provider = "managed:kimi-code"
model = "k3.2-flash"
`)
    expect(await kimiSignedIn(home)).toBeNull()
    await expect(readKimiUsage(home)).rejects.toMatchObject({ code: 'request-failed' })
  })

  it('does not report a failed reading after signing out, or on a provider whose key it cannot see', async () => {
    await writeFile(path.join(home, 'config.toml'), '[providers]\n')
    expect(await readKimiUsage(home)).toEqual({ signedIn: false })
    await writeFile(path.join(home, 'config.toml'), `default_model = "own/m"
[providers.own]
type = "openai"
base_url = "https://models.example.com/v1"
[models."own/m"]
provider = "own"
model = "m"
`)
    expect(await readKimiUsage(home)).toEqual({ signedIn: true, windows: [], plan: null })
  })

  it('is signed out without a stored token, and reads no quota for a provider signed in by API key', async () => {
    expect(await readKimiUsage(home)).toEqual({ signedIn: false })
    await writeFile(path.join(home, 'config.toml'), `default_model = "kimi-code/k3.2-flash"
[providers."managed:kimi-code"]
base_url = "https://api.kimi.com/coding/v1"
type = "kimi"
api_key = "sk-test"
[models."kimi-code/k3.2-flash"]
provider = "managed:kimi-code"
model = "k3.2-flash"
`)
    expect(await kimiSignedIn(home)).toBe(true)
    expect(await readKimiUsage(home)).toEqual({ signedIn: true, windows: [], plan: null })
  })

  it('uses the CLI’s scoped credential key on another Kimi site', async () => {
    const baseUrl = 'https://api.kimi.ai/coding/v1'
    const oauthHost = 'https://auth.kimi.ai'
    const key = kimiOAuthKey(oauthHost, baseUrl)
    expect(key).toMatch(/^oauth\/kimi-code-env-[0-9a-f]{16}$/)
    const name = key.slice('oauth/'.length)
    await writeFile(path.join(home, 'config.toml'), `default_model = "kimi-code/k3.2-flash"
[providers."managed:kimi-code"]
base_url = "${baseUrl}"
type = "kimi"
[providers."managed:kimi-code".oauth]
storage = "file"
key = "${key}"
oauthHost = "${oauthHost}"
[models."kimi-code/k3.2-flash"]
provider = "managed:kimi-code"
model = "k3.2-flash"
`)
    await mkdir(path.join(home, 'credentials'), { recursive: true })
    await writeFile(path.join(home, 'credentials', `${name}.json`), JSON.stringify({ ...freshToken, access_token: 'access-ai' }))
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access-ai')
      return Response.json(usage)
    }))
    const reading = await readKimiUsage(home)
    expect(reading.signedIn && reading.windows).toHaveLength(3)
    expect(calls).toEqual([`${baseUrl}/usages`])
  })

  it('shows no windows when the provider has no managed quota endpoint', async () => {
    await signIn(freshToken)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })))
    expect(await readKimiUsage(home)).toEqual({ signedIn: true, windows: [], plan: null })
  })
})
