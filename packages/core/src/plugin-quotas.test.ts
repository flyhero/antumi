import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { quotaVerdict, type PluginQuota, type PluginQuotaReading } from '@antumi/protocol'
import { backendService, pluginFixture } from './plugin-fixtures'
import { PluginNeverRan } from './plugin-process-slots'
import { PluginQuotas, type PluginQuotaTarget } from './plugin-quotas'

const reading = (usedPercent: number): PluginQuotaReading => ({ windows: [{ windowMinutes: 300, usedPercent }] })
const target = (id: string, settings = '', process: object = PROCESS): PluginQuotaTarget => ({ plugin: 'demo.plan', id, process, settings })
const PROCESS = {}
const MINUTE = 60_000
const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve() }

describe('PluginQuotas', () => {
  let quotas: PluginQuotas
  let targets: PluginQuotaTarget[]
  let calls: Array<{ id: string; signal: AbortSignal; resolve(value: PluginQuotaReading): void; reject(error: Error): void }>
  let told: PluginQuota[][]
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    targets = [target('plan')]
    calls = []
    told = []
    quotas = new PluginQuotas({
      targets: () => targets, changed: (list) => { told.push(list) },
      read: (_plugin, id, signal) => new Promise((resolve, reject) => { calls.push({ id, signal, resolve, reject }) })
    })
  })
  afterEach(async () => {
    const stopped = quotas.stop()
    for (const call of calls) call.reject(new Error('stopped'))
    await stopped
    vi.useRealTimers()
  })
  const answer = async (at: number, value: PluginQuotaReading | Error) => {
    if (value instanceof Error) calls[at]!.reject(value)
    else calls[at]!.resolve(value)
    await flush()
  }
  const used = () => quotas.list().map(({ usage }) => usage.windows[0]?.usedPercent)

  it('reads once core is up and every 15 minutes, giving each window the kind nearest its length', async () => {
    quotas.sync()
    await flush()
    expect(calls).toHaveLength(0)
    quotas.start()
    await flush()
    expect(calls).toHaveLength(1)
    await answer(0, { plan: 'Pro', wallet: { balance: '$3' }, windows: [300, 90, 1440, 10_080, 44_640].map((windowMinutes, n) => ({ windowMinutes, usedPercent: n, model: n ? null : 'large', ...(n ? {} : { resetsAt: 1_800_000_100_000 }) })) })
    expect(told).toEqual([[{ plugin: 'demo.plan', id: 'plan', usage: {
      status: 'ok', plan: 'Pro', error: null, updatedAt: 1_800_000_000_000, wallet: { balance: '$3', hasCredits: true, unlimited: false },
      windows: [['session', 300], ['session', 90], ['daily', 1440], ['weekly', 10_080], ['monthly', 44_640]].map(([kind, windowMinutes], n) => ({ kind, kindFromLength: true, windowMinutes, usedPercent: n, model: n ? null : 'large', resetsAt: n ? null : 1_800_000_100_000 }))
    } }]])
    await vi.advanceTimersByTimeAsync(15 * MINUTE)
    expect(calls).toHaveLength(2)
  })

  it('reads again when the last reading said to, within bounds, and as often after a failure', async () => {
    quotas.start()
    await flush()
    let read = 0
    const next = async (nextReadMinutes: number | undefined, minutes: number) => {
      await answer(read++, { ...reading(1), nextReadMinutes })
      await vi.advanceTimersByTimeAsync(minutes * MINUTE - 1)
      expect(calls).toHaveLength(read)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(read + 1)
    }
    await next(1, 5)
    await next(60, 60)
    await next(100_000, 1440)
    await next(undefined, 15)
    await next(5, 5)
    await answer(read++, new Error('no network'))
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    expect(calls).toHaveLength(read + 1)
  })

  it('counts from the last read, a manual one included', async () => {
    quotas.start()
    await flush()
    await answer(0, reading(1))
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    void quotas.refresh()
    await flush()
    await answer(1, reading(2))
    await vi.advanceTimersByTimeAsync(14 * MINUTE)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(calls).toHaveLength(3)
  })

  it('lets numbers read less often stand for longer, and passes on what a window is called', async () => {
    quotas.start()
    await flush()
    await answer(0, { nextReadMinutes: 60, windows: [{ windowMinutes: 43_200, usedPercent: 1 }, { windowMinutes: 43_200, usedPercent: 2, label: '加量包' }] })
    const usage = quotas.list()[0]!.usage
    expect(usage.windows.map(({ label }) => label)).toEqual([undefined, '加量包'])
    expect([110, 130].map((minutes) => quotaVerdict(usage, usage.updatedAt + minutes * MINUTE).stale)).toEqual([false, true])
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    await answer(1, { ...reading(1), nextReadMinutes: 5 })
    expect(quotas.list()[0]!.usage.staleAfterMs).toBeUndefined()
  })

  it('keeps the last numbers and when they were read through a failure, and says so with nothing read yet', async () => {
    quotas.start()
    await flush()
    await answer(0, new Error('no network'))
    expect(quotas.list()[0]?.usage).toEqual({ status: 'error', error: 'request-failed', windows: [], plan: null, updatedAt: 1_800_000_000_000 })
    await vi.advanceTimersByTimeAsync(MINUTE)
    void quotas.refresh()
    await flush()
    await answer(1, reading(40))
    await vi.advanceTimersByTimeAsync(MINUTE)
    void quotas.refresh()
    await flush()
    await answer(2, new Error('no network'))
    expect(quotas.list()[0]?.usage).toMatchObject({ status: 'error', error: 'request-failed', windows: [{ usedPercent: 40 }], updatedAt: 1_800_000_000_000 + MINUTE })
  })

  it('changes nothing over a read that never got a process, and lets it be asked for again at once', async () => {
    quotas.start()
    await flush()
    await answer(0, new PluginNeverRan('timeout', 'too many'))
    expect(told).toEqual([])
    void quotas.refresh()
    await flush()
    expect(calls).toHaveLength(2)
  })

  it('writes nothing of a read whose plugin was turned off, and drops what it had read', async () => {
    quotas.start()
    await flush()
    await answer(0, reading(10))
    await vi.advanceTimersByTimeAsync(MINUTE)
    void quotas.refresh()
    await flush()
    targets = []
    quotas.sync()
    expect(told.at(-1)).toEqual([])
    expect(calls[1]?.signal.aborted).toBe(true)
    await answer(1, reading(90))
    expect(quotas.list()).toEqual([])
    expect(told).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reads again at once with new settings or a new version, the older read writing nothing', async () => {
    quotas.start()
    await flush()
    targets = [target('plan', 'new key')]
    quotas.sync()
    await flush()
    expect(calls).toHaveLength(2)
    await answer(1, reading(20))
    await answer(0, reading(90))
    expect(used()).toEqual([20])
    targets = [target('plan', 'new key', {})]
    quotas.sync()
    await flush()
    expect(calls).toHaveLength(3)
    expect(quotas.list()).toEqual([])
    // Another plugin changing asks nothing of this one.
    quotas.sync()
    await flush()
    expect(calls).toHaveLength(3)
  })

  it('joins a refresh to the read running, and leaves one just read', async () => {
    quotas.start()
    await flush()
    let joined = false
    void quotas.refresh().then(() => { joined = true })
    await flush()
    expect([calls.length, joined]).toEqual([1, false])
    await answer(0, reading(10))
    expect(joined).toBe(true)
    await quotas.refresh()
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30_000)
    void quotas.refresh()
    await flush()
    expect(calls).toHaveLength(2)
  })

  it('runs two at a time, each with its own 30 seconds', async () => {
    targets = ['a', 'b', 'c'].map((id) => target(id))
    quotas.start()
    await flush()
    expect(calls.map(({ id }) => id)).toEqual(['a', 'b'])
    await answer(0, reading(1))
    expect(calls.map(({ id }) => id)).toEqual(['a', 'b', 'c'])
  })

  it('has no timer while no plugin declares a quota', async () => {
    targets = []
    quotas.start()
    expect(vi.getTimerCount()).toBe(0)
    targets = [target('plan')]
    quotas.sync()
    await flush()
    await answer(0, reading(1))
    expect(vi.getTimerCount()).toBe(1)
    targets = []
    quotas.sync()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('quotas read through real plugin processes', () => {
  let root: string
  let backend: Awaited<ReturnType<typeof backendService>>
  let quotas: PluginQuotas | undefined
  const open = async () => {
    backend = await backendService(root, { events: { installed: () => {}, updated: () => {}, uninstalling: async () => {}, reset: () => {}, paused: () => null, learned: () => quotas?.sync() } }, () => quotas?.sync())
    quotas = new PluginQuotas({ targets: () => backend.plugins.quotaTargets(), read: (id, quota, signal) => backend.plugins.readQuota(id, quota, signal), changed: () => {} })
    quotas.start()
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-quotas-'))
    await open()
  })
  afterEach(async () => { await quotas?.stop(); await backend.close(); await rm(root, { recursive: true, force: true }) })

  const install = async (behavior: Record<string, unknown>, settings: unknown[] = []) => {
    const from = path.join(root, 'input')
    await pluginFixture(from, { id: 'demo.plan', source: null, behavior, extra: { contributes: { quotas: [{ id: 'plan', title: 'Plan' }], settings } } })
    return backend.plugins.install({ kind: 'local', path: from })
  }
  const installed = (file: string) => path.join(root, 'plugins', 'demo.plan', '1.0.0', file)
  const calls = async () => (await readFile(installed('calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length

  it('reads one when it is installed and again when its settings change, and forgets it when it is turned off', async () => {
    const info = await install({ features: ['quota'], quota: { wallet: { balance: '$7' } } }, [{ key: 'token', type: 'secret', label: 'Token', required: true }])
    expect(info.quotas).toEqual([{ id: 'plan', title: 'Plan' }])
    // Not called while it lacks a setting it requires.
    expect(backend.plugins.quotaTargets()).toEqual([])
    await backend.plugins.saveSettings('demo.plan', { token: 'one' })
    await vi.waitFor(() => expect(quotas?.list()).toMatchObject([{ plugin: 'demo.plan', id: 'plan', usage: { status: 'ok', wallet: { balance: '$7' } } }]))
    await writeFile(installed('behavior.json'), JSON.stringify({ features: ['quota'], replyError: 'refused one' }))
    await backend.plugins.saveSettings('demo.plan', { token: 'two' })
    await vi.waitFor(() => expect(quotas?.list()).toMatchObject([{ usage: { status: 'error', windows: [] } }]))
    expect(backend.plugins.runs('demo.plan').runs[0]).toMatchObject({ kind: 'quota', name: 'plan', outcome: 'failed' })
    await backend.plugins.setEnabled('demo.plan', false)
    expect(quotas?.list()).toEqual([])
  })

  it('leaves out one whose SDK does not answer quotas', async () => {
    await install({ features: ['event'] })
    await quotas?.refresh()
    expect(quotas?.list()).toEqual([])
    // After a restart what it answers is unknown until its first start, which is the read itself.
    await quotas?.stop()
    await backend.close()
    await open()
    expect(backend.plugins.quotaTargets()).toHaveLength(1)
    await vi.waitFor(() => expect(backend.plugins.quotaTargets()).toEqual([]))
    await quotas?.refresh()
    expect(quotas?.list()).toEqual([])
    expect(await calls()).toBe(0)
  })
})
