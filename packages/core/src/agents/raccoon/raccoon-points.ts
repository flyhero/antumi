import path from 'node:path'
import { z } from 'zod'
import { DEFAULT_ACCOUNT, type AgentKind, type AgentUsage } from '@antumi/protocol'
import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'
import { fetchUsageJson, UsageFetchError, type UsageReading } from '../../usage-source'
import { desktopProfile, raccoonHome, syncSignIn, tokenUser } from './raccoon-home'

const Device = z.object({ clientDeviceId: z.string().trim().min(1) })
const Balance = z.object({ code: z.literal(0), data: z.object({ available_points: z.number() }) })
const Grant = z.object({ code: z.literal(0), data: z.object({ granted: z.boolean() }) })
const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'

const failed = () => new UsageFetchError('request-failed', '无法读取小浣熊积分')

type PointsSignIn = { headers: Record<string, string>; user: string | null }

// syncSignIn returns the token of Antumi's box-agent copy and drops that copy on sign-out.
// 'no-device': a desktop app that keeps no device id (older versions), so there is nothing to ask with.
async function pointsSignIn(): Promise<PointsSignIn | 'signed-out' | 'no-device'> {
  const signIn = await syncSignIn(raccoonHome()).catch(() => { throw failed() })
  if (signIn.state === 'missing') return 'signed-out'
  if (signIn.state === 'expired') throw new UsageFetchError('auth-expired', '小浣熊登录已过期')
  const identity = path.join(desktopProfile(), 'desktop-device-identity.json')
  const device = Device.safeParse(await readJsonIfExists(identity).catch(() => null)).data
  if (!device) return 'no-device'
  return {
    headers: {
      Authorization: `Bearer ${signIn.token}`,
      'X-Client-Platform': `desktop-${platform}`,
      'X-Client-Device-ID': device.clientDeviceId
    },
    user: tokenUser(signIn.token)
  }
}

async function pointsRequest(route: string, headers: Record<string, string>, body?: string): Promise<unknown> {
  try {
    return await fetchUsageJson(`https://xiaohuanxiong.com/api/web/${route}`, headers, body)
  } catch (error) {
    if (error instanceof UsageFetchError && error.code === 'auth-expired') throw error
    // A header rejected by fetch or an invalid JSON body can put private data in the error.
    throw failed()
  }
}

export async function raccoonUsage(): Promise<UsageReading> {
  const signIn = await pointsSignIn()
  if (signIn === 'signed-out') return { signedIn: false }
  // Nothing to show rather than a warning that stays: the app is signed in, only its balance cannot be asked for.
  if (signIn === 'no-device') return { signedIn: true, windows: [], plan: null }
  const answer = Balance.safeParse(await pointsRequest('points/v1/balance', signIn.headers)).data
  if (!answer) throw failed()
  const balance = answer.data.available_points
  return { signedIn: true, windows: [], plan: null, wallet: { balance: String(balance), hasCredits: balance > 0, unlimited: false } }
}

// The desktop login reward is separate from the interactive daily claim.
// The desktop app sends its version only where it knows it; a version Antumi made up is not sent.
async function grantLoginPoints(headers: Record<string, string>, version: string | null): Promise<void> {
  const answer = await pointsRequest('desktop/v1/login/points/grant', {
    ...headers, ...(version ? { 'X-Client-Version': `v${version.replace(/^v/, '')}` } : {}), 'Content-Type': 'application/json'
  }, '{}')
  // Both true (just granted) and false (already granted) settle the day.
  if (!Grant.safeParse(answer).success) throw failed()
}

// The service day starts at midnight in Asia/Shanghai (UTC+8).
const DAY = 24 * 60 * 60_000
const SHANGHAI = 8 * 60 * 60_000
const RETRY = 10 * 60_000

// The day last settled, and for whom: another account signing in the same day still claims its own.
const Settled = z.object({ day: z.number(), user: z.string().nullable() })
type Settled = z.infer<typeof Settled>

export class RaccoonLoginPoints {
  private readonly agent: AgentKind = 'raccoon'
  private enabled = false
  private running = false
  private timer?: NodeJS.Timeout
  private due = 0
  private retry = RETRY
  private settled?: Settled | null

  constructor(private readonly version: (agent: AgentKind) => string | null, private readonly refresh: (agent: AgentKind, account: string) => void) {}

  setEnabled(enabled: boolean, delay = 0): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    clearTimeout(this.timer)
    if (enabled && !this.running) this.schedule(Date.now() + delay)
  }

  // A new sign-in or a computer waking past midnight can make the grant due before the timer fires.
  observed(entry: AgentUsage): void {
    if (this.enabled && entry.agent === this.agent && entry.status === 'ok' && !this.running && Date.now() >= this.due) {
      this.schedule(Date.now())
    }
  }

  private schedule(at: number): void {
    clearTimeout(this.timer)
    this.due = at
    this.timer = setTimeout(() => void this.run(), Math.max(0, at - Date.now()))
    this.timer.unref()
  }

  private async run(): Promise<void> {
    this.running = true
    const file = path.join(raccoonHome(), 'login-points-day.json')
    const day = Math.floor((Date.now() + SHANGHAI) / DAY)
    try {
      this.settled ??= Settled.safeParse(await readJsonIfExists(file).catch(() => null)).data ?? null
      const signIn = await pointsSignIn()
      // Without a login or a device id, wait for the next successful balance reading.
      if (typeof signIn === 'string' || !this.enabled) return
      if (this.settled?.day !== day || this.settled.user !== signIn.user) {
        await grantLoginPoints(signIn.headers, this.version(this.agent))
        this.settled = { day, user: signIn.user }
        await writePrivateJson(file, this.settled).catch(() => {})
        if (this.enabled) this.refresh(this.agent, DEFAULT_ACCOUNT)
      }
      this.retry = RETRY
      if (this.enabled) this.schedule((day + 1) * DAY - SHANGHAI + Math.floor(Math.random() * 15 * 60_000))
    } catch (error) {
      if (!this.enabled || (error instanceof UsageFetchError && error.code === 'auth-expired')) return
      this.schedule(Date.now() + this.retry)
      this.retry = Math.min(this.retry * 2, 60 * 60_000)
    } finally {
      this.running = false
    }
  }
}
