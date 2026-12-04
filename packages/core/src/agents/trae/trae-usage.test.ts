import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UsageFetchError, type UsageAccountContext } from '../../usage-source'
import { parseTraeRateLimits, readTraeUsage, type AppServerIo, type SpawnAppServer } from './trae-usage'

// TRAE's app server answers in the shape its generated GetAccountRateLimitsResponse describes. The
// figures below are made up: the real account used to verify this has no credits to print.
const snapshot = (overrides: Record<string, unknown> = {}) => ({
  limitId: 'trae_personal',
  limitName: null,
  planType: 'free',
  primary: null,
  secondary: null,
  rateLimitReachedType: null,
  spendControl: null,
  credits: { hasCredits: true, unlimited: false, balance: '1234.5' },
  ...overrides
})
const response = (overrides: Record<string, unknown> = {}) => {
  const rateLimits = overrides.rateLimits ?? snapshot()
  return {
    personalPlan: { type: 'noActiveSubscription' },
    rateLimits,
    // The historical single-bucket view is mirrored as the same bucket, unless a test says otherwise.
    rateLimitsByLimitId: { trae_personal: rateLimits },
    ...overrides
  }
}

describe('parseTraeRateLimits', () => {
  it('reads the wallet and the subscription beside the windows, counting the mirrored bucket once', () => {
    expect(parseTraeRateLimits(response())).toEqual({
      windows: [],
      plan: 'free',
      wallet: { balance: '1234.5', hasCredits: true, unlimited: false },
      subscription: { status: 'none', remainingPercent: null, endsAt: null }
    })
  })

  it('does not turn the rateLimitsByLimitId mirror into a second set of rows', () => {
    const windows = {
      primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 7, windowDurationMins: 10_080, resetsAt: 1_800_600_000 }
    }
    const reading = parseTraeRateLimits(response({
      rateLimits: snapshot(windows),
      rateLimitsByLimitId: { trae_personal: snapshot(windows) }
    }))
    expect(reading.windows).toEqual([
      { kind: 'session', model: null, usedPercent: 42, windowMinutes: 300, resetsAt: 1_800_000_000_000 },
      { kind: 'weekly', model: null, usedPercent: 7, windowMinutes: 10_080, resetsAt: 1_800_600_000_000 }
    ])
  })

  it('keeps a balance of zero apart from a balance the service left out', () => {
    const wallet = (credits: unknown) => parseTraeRateLimits(response({ rateLimits: snapshot({ credits }) })).wallet
    expect(wallet({ hasCredits: true, unlimited: false, balance: '0' })).toEqual({ balance: '0', hasCredits: true, unlimited: false })
    expect(wallet({ hasCredits: true, unlimited: false, balance: '' })).toEqual({ balance: null, hasCredits: true, unlimited: false })
    expect(wallet({ hasCredits: true, unlimited: false })).toEqual({ balance: null, hasCredits: true, unlimited: false })
    expect(wallet({ hasCredits: false, unlimited: false })).toEqual({ balance: null, hasCredits: false, unlimited: false })
    expect(wallet({ hasCredits: true, unlimited: true, balance: null })).toEqual({ balance: null, hasCredits: true, unlimited: true })
    expect(parseTraeRateLimits(response({ rateLimits: snapshot({ credits: null }) })).wallet).toBeUndefined()
  })

  it('reports an active plan’s remaining percentage and end, and the plans that have neither', () => {
    const plan = (personalPlan: unknown) => parseTraeRateLimits(response({ personalPlan })).subscription
    expect(plan({ type: 'active', remainingPercent: 37, endsAt: 1_800_000_000 })).toEqual({ status: 'active', remainingPercent: 37, endsAt: 1_800_000_000_000 })
    expect(plan({ type: 'active', remainingPercent: null, endsAt: null })).toEqual({ status: 'active', remainingPercent: null, endsAt: null })
    expect(plan({ type: 'unlimited', endsAt: 1_800_000_000 })).toEqual({ status: 'unlimited', remainingPercent: null, endsAt: 1_800_000_000_000 })
    expect(plan({ type: 'noActiveSubscription' })).toEqual({ status: 'none', remainingPercent: null, endsAt: null })
    expect(plan({ type: 'somethingNew' })).toBeUndefined()
    expect(plan(null)).toBeUndefined()
  })

  it('reads a window only by its own duration, clamping the percentage and converting its seconds', () => {
    const windows = (primary: unknown) => parseTraeRateLimits(response({ rateLimits: snapshot({ primary }) })).windows
    expect(windows({ usedPercent: 140, windowDurationMins: 1_440, resetsAt: 1_800_000_000 })).toEqual([
      { kind: 'daily', model: null, usedPercent: 100, windowMinutes: 1_440, resetsAt: 1_800_000_000_000 }
    ])
    expect(windows({ usedPercent: -5, windowDurationMins: 43_200, resetsAt: null })).toEqual([
      { kind: 'monthly', model: null, usedPercent: 0, windowMinutes: 43_200, resetsAt: null }
    ])
    // A release a minute off its nominal length still names the same period.
    expect(windows({ usedPercent: 10, windowDurationMins: 301, resetsAt: null })[0]?.kind).toBe('session')
    // No duration is no window: what period it would be is not something the response says.
    expect(windows({ usedPercent: 10, windowDurationMins: null, resetsAt: null })).toEqual([])
    expect(windows({ usedPercent: 10, windowDurationMins: 120, resetsAt: null })).toEqual([])
    expect(windows({ usedPercent: '10', windowDurationMins: 300 })).toEqual([])
  })

  it('names another metered bucket so its rows are told apart', () => {
    const reading = parseTraeRateLimits(response({
      rateLimits: snapshot({ primary: null, secondary: null }),
      rateLimitsByLimitId: {
        trae_personal: snapshot(),
        workspace: snapshot({ limitId: 'workspace', limitName: 'Workspace', credits: null, primary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: null } })
      }
    }))
    expect(reading.windows).toEqual([{ kind: 'weekly', model: 'Workspace', usedPercent: 20, windowMinutes: 10_080, resetsAt: null }])
  })

  it('refuses an answer it cannot recognise', () => {
    expect(() => parseTraeRateLimits({})).toThrow(UsageFetchError)
    expect(() => parseTraeRateLimits('nope')).toThrow(UsageFetchError)
  })
})

// A stand-in for the child process: writes are recorded and answered from the test's handler, stdout
// is the lines it pushes, and the process ends either at the handler's request or when killed.
class FakeServer {
  readonly writes: string[] = []
  stderrText = ''
  killCount = 0
  onWrite: (line: string) => void = () => {}
  readonly io: AppServerIo
  private readonly chunks: string[] = []
  private readonly waiting: Array<(result: IteratorResult<unknown>) => void> = []
  private ended = false
  private readonly exit: () => void
  readonly exited: Promise<void>

  constructor() {
    let resolveExit!: () => void
    this.exited = new Promise<void>((resolve) => { resolveExit = resolve })
    this.exit = resolveExit
    this.io = {
      send: (line) => {
        this.writes.push(line)
        this.onWrite(line)
      },
      stdout: { [Symbol.asyncIterator]: () => ({ next: () => this.next() }) },
      stderr: () => this.stderrText,
      exited: this.exited,
      kill: () => {
        this.killCount++
        this.end()
      }
    }
  }

  push(text: string): void {
    const waiter = this.waiting.shift()
    if (waiter) waiter({ value: text, done: false })
    else this.chunks.push(text)
  }

  frame(frame: unknown): void {
    this.push(`${JSON.stringify(frame)}\n`)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    this.exit()
    for (const waiter of this.waiting.splice(0)) waiter({ value: undefined, done: true })
  }

  private next(): Promise<IteratorResult<unknown>> {
    const chunk = this.chunks.shift()
    if (chunk !== undefined) return Promise.resolve({ value: chunk, done: false })
    if (this.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => this.waiting.push(resolve))
  }
}

const body = response()
const account: UsageAccountContext = { id: 'work', site: null, signedIn: true }

// A server that completes the handshake, answering `result` to the rate-limit read.
function answering(result: unknown = body): FakeServer {
  const server = new FakeServer()
  server.onWrite = (line) => {
    const frame = JSON.parse(line) as { id?: number; method?: string }
    if (frame.method === 'initialize') server.frame({ id: frame.id, result: { userAgent: 'traecli/0.219.0' } })
    else if (frame.method === 'account/rateLimits/read') server.frame({ id: frame.id, result })
  }
  return server
}

describe('readTraeUsage over the app server', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-trae-usage-'))
    delete process.env.TRAECLI_LOGIN_URL
    delete process.env.TRAECLI_ACCOUNT_API_HOST
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('initializes, reads the account’s rate limits, and stops the process', async () => {
    const server = answering()
    // A server request and a notification in between are its own traffic, not answers to Antumi.
    server.push('{"id":99,"method":"account/updated","params":{}}\n')
    server.push('{"method":"configWarning","params":{}}\n')
    const reading = await readTraeUsage(undefined, account, { command: process.execPath, spawn: () => server.io })
    expect(reading).toEqual({
      signedIn: true,
      windows: [],
      plan: 'free',
      wallet: { balance: '1234.5', hasCredits: true, unlimited: false },
      subscription: { status: 'none', remainingPercent: null, endsAt: null }
    })
    const [initialize, initialized, read] = server.writes.map((line) => JSON.parse(line))
    expect(initialize).toMatchObject({ id: 0, method: 'initialize', params: { capabilities: { experimentalApi: true } } })
    expect(initialized).toEqual({ method: 'initialized' })
    expect(read).toMatchObject({ id: 1, method: 'account/rateLimits/read' })
    expect(server.killCount).toBeGreaterThan(0)
  })

  it('is signed out when the CLI asks for a sign-in', async () => {
    const server = new FakeServer()
    server.onWrite = (line) => {
      const frame = JSON.parse(line) as { id?: number; method?: string }
      if (frame.method === 'initialize') server.frame({ id: frame.id, result: {} })
      else if (frame.method === 'account/rateLimits/read') server.frame({ id: frame.id, error: { code: -32600, message: 'TRAE CLI account authentication required to read rate limits' } })
    }
    expect(await readTraeUsage(undefined, account, { command: process.execPath, spawn: () => server.io })).toEqual({ signedIn: false })
    expect(server.killCount).toBeGreaterThan(0)
  })

  it('takes an old CLI that has no such method as signed in with nothing to show', async () => {
    const unsupported = new FakeServer()
    unsupported.onWrite = (line) => {
      const frame = JSON.parse(line) as { id?: number; method?: string }
      if (frame.method === 'initialize') unsupported.frame({ id: frame.id, error: { code: -32601, message: 'method not found' } })
    }
    expect(await readTraeUsage(undefined, account, { command: process.execPath, spawn: () => unsupported.io })).toEqual({ signedIn: true, windows: [], plan: null })

    const unrecognized = new FakeServer()
    unrecognized.onWrite = (line) => {
      const frame = JSON.parse(line) as { method?: string }
      if (frame.method === 'initialize') {
        unrecognized.stderrText = "error: unrecognized subcommand 'app-server'"
        unrecognized.end()
      }
    }
    expect(await readTraeUsage(undefined, account, { command: process.execPath, spawn: () => unrecognized.io })).toEqual({ signedIn: true, windows: [], plan: null })
  })

  it('reports a process that stops before answering, and a malformed answer, as failures', async () => {
    const stopped = new FakeServer()
    stopped.onWrite = (line) => {
      if ((JSON.parse(line) as { method?: string }).method === 'initialize') stopped.end()
    }
    await expect(readTraeUsage(undefined, account, { command: process.execPath, spawn: () => stopped.io })).rejects.toMatchObject({ code: 'request-failed' })

    const malformed = answering({ personalPlan: null })
    await expect(readTraeUsage(undefined, account, { command: process.execPath, spawn: () => malformed.io })).rejects.toMatchObject({ code: 'request-failed' })
  })

  it('gives up at its timeout and kills the process', async () => {
    const server = new FakeServer()
    const started = Date.now()
    await expect(readTraeUsage(undefined, account, { command: process.execPath, spawn: () => server.io, timeoutMs: 30 }))
      .rejects.toMatchObject({ code: 'request-failed' })
    expect(server.killCount).toBeGreaterThan(0)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('skips the process for an account the store says is signed out and its own folder agrees', async () => {
    const spawn: SpawnAppServer = vi.fn(() => { throw new Error('must not start the CLI') })
    expect(await readTraeUsage(root, { id: 'default', site: null, signedIn: false }, { command: process.execPath, spawn })).toEqual({ signedIn: false })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('starts the process when a sign-in the store has not checked is already in the folder', async () => {
    mkdirSync(path.join(root, 'cli'), { recursive: true })
    writeFileSync(path.join(root, 'cli', 'auth.json'), JSON.stringify({ trae: { refresh_token: 'fixture-token' } }))
    const server = answering()
    const spawn = vi.fn<SpawnAppServer>(() => server.io)
    expect(await readTraeUsage(root, { id: 'work', site: null, signedIn: false }, { command: process.execPath, spawn })).toMatchObject({ signedIn: true })
    expect(spawn).toHaveBeenCalledOnce()
  })

  it('gives each account its own folder and site variables, and reads them apart', async () => {
    const seen: Array<{ env: NodeJS.ProcessEnv; cwd: string }> = []
    const spawn: SpawnAppServer = (_file, _args, options) => {
      seen.push({ env: options.env, cwd: options.cwd })
      return answering().io
    }
    await readTraeUsage('/accounts/trae/a', { id: 'a', site: 'intl', signedIn: true }, { command: process.execPath, spawn })
    await readTraeUsage('/accounts/trae/b', { id: 'b', site: 'cn', signedIn: true }, { command: process.execPath, spawn })
    expect(seen[0]?.env.TRAE_HOME).toBe('/accounts/trae/a')
    expect(seen[0]?.env.TRAECLI_LOGIN_URL).toBe('https://www.trae.ai')
    expect(seen[0]?.env.TRAECLI_ACCOUNT_API_HOST).toBe('https://api-sg-central.trae.ai')
    expect(seen[1]?.env.TRAE_HOME).toBe('/accounts/trae/b')
    expect(seen[1]?.env.TRAECLI_LOGIN_URL).toBeUndefined()
    expect(seen[1]?.env.TRAECLI_ACCOUNT_API_HOST).toBeUndefined()
    expect(seen[0]?.env.TRAE_HOME).not.toBe(seen[1]?.env.TRAE_HOME)
  })

  it.skipIf(process.platform === 'win32')('speaks JSONL to a real separate process', async () => {
    const script = path.join(root, 'traecli')
    writeFileSync(script, `#!${process.execPath}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let end
  while ((end = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, end)
    buffer = buffer.slice(end + 1)
    if (!line.trim()) continue
    const frame = JSON.parse(line)
    if (frame.method === 'initialize') process.stdout.write(JSON.stringify({ id: frame.id, result: {} }) + '\\n')
    else if (frame.method === 'account/rateLimits/read') process.stdout.write(JSON.stringify({ id: frame.id, result: ${JSON.stringify(body)} }) + '\\n')
  }
})
`, { mode: 0o755 })
    expect(await readTraeUsage(undefined, account, { command: script })).toMatchObject({
      signedIn: true,
      plan: 'free',
      wallet: { balance: '1234.5', hasCredits: true, unlimited: false }
    })
  })
})
