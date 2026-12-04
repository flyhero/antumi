import { spawn } from 'node:child_process'
import os from 'node:os'
import { z } from 'zod'
import type { UsageSubscription, UsageWallet, UsageWindow } from '@antumi/protocol'
import { planLaunch } from '@antumi/protocol/node'
import { buildActiveAgentChildEnv, refreshActiveAgentProxy } from '../../agent-proxy'
import { UsageFetchError, type UsageAccountContext, type UsageReading } from '../../usage-source'
import { hasTraeCredentials, TRAE_SITES } from './trae-account'

// TRAE CLI's app server speaks JSONL over stdio (no jsonrpc field), as its own schema describes:
// `app-server generate-json-schema --experimental` prints it. `account/rateLimits/read` answers the
// account's wallet, its personal subscription and its metered windows. Verified against 0.219.0
// public; whether an older release answers this method is probed, not assumed, and one that does not
// leaves the account with no reading rather than an error.

const INIT_ID = 0
const READ_ID = 1
const TIMEOUT_MS = 15_000
// The tail of stderr is all a failure is told by; the whole of it can run to a log.
const MAX_STDERR = 8_000

const SESSION_MINUTES = 300
const DAY_MINUTES = 1_440
const WEEK_MINUTES = 10_080
const MONTH_MINUTES = 43_200
// Releases have reported a window a minute off its nominal length.
const WINDOW_TOLERANCE_MINUTES = 1

const Window = z.looseObject({ usedPercent: z.number(), windowDurationMins: z.number().nullish(), resetsAt: z.number().nullish() })
const Credits = z.looseObject({ balance: z.string().nullish(), hasCredits: z.boolean().optional(), unlimited: z.boolean().optional() })
const Snapshot = z.looseObject({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  planType: z.string().nullish(),
  primary: z.unknown().optional(),
  secondary: z.unknown().optional(),
  credits: Credits.nullish()
})
const PersonalPlan = z.looseObject({ type: z.string().nullish(), remainingPercent: z.number().nullish(), endsAt: z.number().nullish() })
const Response = z.looseObject({
  personalPlan: PersonalPlan.nullish(),
  rateLimits: Snapshot,
  rateLimitsByLimitId: z.record(z.string(), Snapshot).nullish()
})
type Snapshot = z.infer<typeof Snapshot>

// Frames the server sends: a response to one of Antumi's request ids, or a notification with a
// method and no id (config warnings, status changes).
const Frame = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number().optional(), message: z.string().optional() }).optional()
})
type Frame = z.infer<typeof Frame>

// A failure with an answer of its own for the caller, not a transport error.
class TraeSignedOut extends Error {}
class TraeUnsupported extends Error {}
class TraeExited extends Error {
  constructor() { super('TRAE CLI 在回答额度查询前退出了') }
}
class TraeTimeout extends Error {
  constructor() { super('TRAE CLI 的额度查询超时') }
}

const AUTH_REQUIRED = /authentication required|not (?:logged|signed) in|unauthori[sz]ed|please (?:log|sign) in|login required/i
const UNSUPPORTED = /unrecognized subcommand|unknown subcommand|unexpected argument|invalid subcommand|method not found|unknown method/i
const METHOD_NOT_FOUND = -32601

function classifyWindow(minutes: number | null): UsageWindow['kind'] | null {
  if (minutes === null) return null
  if (Math.abs(minutes - SESSION_MINUTES) <= WINDOW_TOLERANCE_MINUTES) return 'session'
  if (Math.abs(minutes - DAY_MINUTES) <= WINDOW_TOLERANCE_MINUTES) return 'daily'
  if (Math.abs(minutes - WEEK_MINUTES) <= WINDOW_TOLERANCE_MINUTES) return 'weekly'
  if (Math.abs(minutes - MONTH_MINUTES) <= WINDOW_TOLERANCE_MINUTES) return 'monthly'
  return null
}

// The schema's timestamps are Unix seconds (as active.endsAt is); a value already in milliseconds is
// taken as such rather than pushed tens of thousands of years out.
function unixMs(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  return value > 1e12 ? value : value * 1000
}

// A window only where the service named its own length: without one, calling primary a 5-hour window
// would be Antumi's guess rather than TRAE's reading, so nothing is shown for it.
function windowOf(raw: unknown): UsageWindow | null {
  const parsed = Window.safeParse(raw)
  if (!parsed.success) return null
  const minutes = typeof parsed.data.windowDurationMins === 'number' && parsed.data.windowDurationMins > 0 ? Math.round(parsed.data.windowDurationMins) : null
  const kind = classifyWindow(minutes)
  if (kind === null || minutes === null) return null
  return {
    kind,
    model: null,
    usedPercent: Math.min(100, Math.max(0, parsed.data.usedPercent)),
    windowMinutes: minutes,
    resetsAt: unixMs(parsed.data.resetsAt)
  }
}

// What makes two snapshots the same reading: the mirror in rateLimitsByLimitId repeats the one in
// rateLimits, and both must not become two rows.
function fingerprint(snapshot: Snapshot): string {
  const window = (raw: unknown) => {
    const parsed = Window.safeParse(raw)
    return parsed.success ? [parsed.data.usedPercent, parsed.data.windowDurationMins ?? null, parsed.data.resetsAt ?? null] : null
  }
  const credits = snapshot.credits ? [snapshot.credits.balance ?? null, snapshot.credits.hasCredits ?? null, snapshot.credits.unlimited ?? null] : null
  return JSON.stringify([snapshot.limitId ?? null, snapshot.limitName ?? null, snapshot.planType ?? null, window(snapshot.primary), window(snapshot.secondary), credits])
}

function snapshotsOf(data: z.infer<typeof Response>): Snapshot[] {
  const seen = new Set<string>()
  return [data.rateLimits, ...Object.values(data.rateLimitsByLimitId ?? {})].filter((snapshot) => {
    const key = fingerprint(snapshot)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function subscriptionOf(plan: z.infer<typeof PersonalPlan> | null | undefined): UsageSubscription | null {
  switch (plan?.type) {
    case 'active': {
      const remaining = typeof plan.remainingPercent === 'number' && Number.isFinite(plan.remainingPercent)
        ? Math.min(100, Math.max(0, plan.remainingPercent))
        : null
      return { status: 'active', remainingPercent: remaining, endsAt: unixMs(plan.endsAt) }
    }
    case 'unlimited':
      return { status: 'unlimited', remainingPercent: null, endsAt: unixMs(plan.endsAt) }
    case 'noActiveSubscription':
      return { status: 'none', remainingPercent: null, endsAt: null }
    default:
      return null
  }
}

// A response as the reading Antumi shows: the metered windows, the plan's own name, and beside them
// the wallet and the subscription, each only where the service reported it.
export function parseTraeRateLimits(body: unknown): {
  windows: UsageWindow[]
  plan: string | null
  wallet?: UsageWallet
  subscription?: UsageSubscription
} {
  const parsed = Response.safeParse(body)
  if (!parsed.success) throw new UsageFetchError('request-failed', 'TRAE 的额度回答无法识别')
  const snapshots = snapshotsOf(parsed.data)
  const windows: UsageWindow[] = []
  const seen = new Set<string>()
  snapshots.forEach((snapshot, index) => {
    // The first bucket is the account's own; another metered bucket is named so its rows can be told apart.
    const label = index === 0 ? null : snapshot.limitName?.trim() || snapshot.limitId?.trim() || null
    for (const found of [windowOf(snapshot.primary), windowOf(snapshot.secondary)]) {
      if (!found) continue
      const window = label ? { ...found, model: label } : found
      const key = `${window.kind}/${window.model ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      windows.push(window)
    }
  })
  const planType = snapshots.map((snapshot) => snapshot.planType?.trim()).find((each) => each && each !== 'unknown')
  const credits = snapshots.map((snapshot) => snapshot.credits).find((each) => each != null)
  const balance = credits?.balance?.trim() ?? ''
  // A missing balance is the service not saying; "0" is a balance of zero, and stays as it was sent.
  const wallet = credits && (credits.balance !== undefined || credits.hasCredits !== undefined || credits.unlimited !== undefined)
    ? { balance: balance || null, hasCredits: credits.hasCredits ?? false, unlimited: credits.unlimited ?? false }
    : undefined
  const subscription = subscriptionOf(parsed.data.personalPlan)
  return {
    windows,
    plan: planType ?? null,
    ...(wallet ? { wallet } : {}),
    ...(subscription ? { subscription } : {})
  }
}

// The app server as a transport: what Antumi writes into it, its stdout lines, and what it said on
// stderr if it stopped before answering.
export type AppServerIo = {
  send(line: string): void
  stdout: AsyncIterable<unknown>
  stderr(): string
  exited: Promise<void>
  kill(): void
}

export type SpawnAppServer = (file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; cwd: string; windowsHide: boolean }) => AppServerIo

// The real process: an executable already resolved (a Windows shim read by launchFile), started
// without a shell, its stdin and stdout the protocol's two directions.
const spawnAppServer: SpawnAppServer = (file, args, options) => {
  const child = spawn(file, [...args], { env: options.env, cwd: options.cwd, windowsHide: options.windowsHide })
  let stderr = ''
  child.stderr.on('data', (chunk: unknown) => {
    if (stderr.length >= MAX_STDERR) return
    stderr += String(chunk).slice(0, MAX_STDERR - stderr.length)
  })
  // A stream that fails (the command vanished between the lookup and the start) ends the read below.
  child.stdin.on('error', () => {})
  child.stdout.on('error', () => {})
  child.stderr.on('error', () => {})
  const exited = new Promise<void>((resolve) => {
    child.once('error', () => resolve())
    child.once('exit', () => resolve())
  })
  return {
    send: (line) => { if (!child.stdin.destroyed) child.stdin.write(line + '\n') },
    stdout: child.stdout,
    stderr: () => stderr,
    exited,
    // A query is short and read-only: whatever it is doing, it does not outlive the read.
    kill: () => { try { child.kill('SIGKILL') } catch {} }
  }
}

function errorOf(frame: Frame): { code: number | null; message: string } | null {
  return frame.error ? { code: frame.error.code ?? null, message: frame.error.message ?? '' } : null
}

// Holds the handshake (initialize, initialized, account/rateLimits/read), answering only the request
// id Antumi asked with; notifications in between are the server's own. The child is killed either
// way, and a run that never answers ends at the timeout rather than at core's next poll.
async function rateLimitsFromAppServer(io: AppServerIo, timeoutMs = TIMEOUT_MS): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { io.kill(); reject(new TraeTimeout()) }, timeoutMs)
  })
  const read = (async (): Promise<unknown> => {
    io.send(JSON.stringify({ id: INIT_ID, method: 'initialize', params: { clientInfo: { name: 'antumi', version: '0.1.0' }, capabilities: { experimentalApi: true } } }))
    let initialized = false
    let buffer = ''
    try {
      for await (const chunk of io.stdout) {
        buffer += String(chunk)
        let end: number
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end).trim()
          buffer = buffer.slice(end + 1)
          if (!line) continue
          let frame: Frame
          try { frame = Frame.parse(JSON.parse(line)) } catch { continue }
          // A request of the server's own (an id and a method) is none of Antumi's answers.
          if (frame.method !== undefined) continue
          if (!initialized) {
            if (frame.id !== INIT_ID) continue
            const failure = errorOf(frame)
            if (failure) {
              if (failure.code === METHOD_NOT_FOUND || UNSUPPORTED.test(failure.message)) throw new TraeUnsupported()
              if (AUTH_REQUIRED.test(failure.message)) throw new TraeSignedOut()
              throw new Error(`initialize failed${failure.code !== null ? ` (${failure.code})` : ''}`)
            }
            initialized = true
            io.send(JSON.stringify({ method: 'initialized' }))
            io.send(JSON.stringify({ id: READ_ID, method: 'account/rateLimits/read', params: null }))
            continue
          }
          if (frame.id !== READ_ID) continue
          const failure = errorOf(frame)
          if (failure) {
            if (failure.code === METHOD_NOT_FOUND || UNSUPPORTED.test(failure.message)) throw new TraeUnsupported()
            if (AUTH_REQUIRED.test(failure.message)) throw new TraeSignedOut()
            throw new Error(`account/rateLimits/read failed${failure.code !== null ? ` (${failure.code})` : ''}`)
          }
          return frame.result
        }
      }
    } catch (error) {
      if (error instanceof TraeUnsupported || error instanceof TraeSignedOut) throw error
      throw new TraeExited()
    }
    await io.exited
    const stderr = io.stderr()
    if (UNSUPPORTED.test(stderr)) throw new TraeUnsupported()
    throw new TraeExited()
  })()
  try {
    return await Promise.race([read, timeout])
  } finally {
    if (timer) clearTimeout(timer)
    io.kill()
    // The losing side of the race must not surface as an unhandled rejection.
    read.catch(() => {})
  }
}

export type TraeUsageDeps = {
  // Resolved in the tests; otherwise the CLI on PATH.
  command?: string
  spawn?: SpawnAppServer
  timeoutMs?: number
}

// The CLI's own account: the folder it was signed in to (TRAE_HOME), and, for the international
// site, the two variables its sign-in and later calls use. Never its credentials.
function queryEnv(home: string | undefined, site: string | null): NodeJS.ProcessEnv {
  const siteEnv = site && TRAE_SITES[site] ? { ...TRAE_SITES[site] } : {}
  return buildActiveAgentChildEnv('trae', { ...(home ? { TRAE_HOME: home } : {}), ...siteEnv })
}

export async function readTraeUsage(home?: string, account?: UsageAccountContext, deps: TraeUsageDeps = {}): Promise<UsageReading> {
  // A signed-out account needs no process. The store's answer can lag a sign-in it has not checked
  // yet, so its own folder's sign-in file gets the last word.
  if (account?.signedIn === false && !(await hasTraeCredentials(home))) return { signedIn: false }
  await refreshActiveAgentProxy()
  let launch: ReturnType<typeof planLaunch>
  try {
    launch = planLaunch(deps.command ?? 'traecli', ['app-server', '--stdio'], os.tmpdir(), queryEnv(home, account?.site ?? null))
  } catch {
    throw new UsageFetchError('request-failed', '未找到 TRAE CLI，无法读取额度')
  }
  const io = (deps.spawn ?? spawnAppServer)(launch.file, launch.args, { env: launch.env, cwd: os.tmpdir(), windowsHide: true })
  try {
    const result = await rateLimitsFromAppServer(io, deps.timeoutMs)
    return { signedIn: true, ...parseTraeRateLimits(result) }
  } catch (error) {
    if (error instanceof TraeSignedOut) return { signedIn: false }
    // An older CLI (or one without the method) says nothing about quota, which is no error to show.
    if (error instanceof TraeUnsupported) return { signedIn: true, windows: [], plan: null }
    if (error instanceof TraeTimeout) throw new UsageFetchError('request-failed', `TRAE CLI 没有在 ${Math.max(1, Math.round((deps.timeoutMs ?? TIMEOUT_MS) / 1000))} 秒内回答额度查询`)
    if (error instanceof UsageFetchError) throw error
    throw new UsageFetchError('request-failed', error instanceof Error ? error.message : String(error))
  } finally {
    io.kill()
  }
}
