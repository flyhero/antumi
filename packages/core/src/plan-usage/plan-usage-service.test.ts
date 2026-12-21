import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelProvider, ProviderPlanUsage, UsageWindow } from '@antumi/protocol'
import { UsageFetchError } from '../usage-source'
import type { PlanUsageReader } from './plan-usage-reader'
import { PlanUsageService, type PlanUsageTarget } from './plan-usage-service'

const window = (usedPercent: number): UsageWindow => ({ kind: 'session', model: null, usedPercent, windowMinutes: 300, resetsAt: null })
const provider = (id: string, preset: ModelProvider['preset'] = 'minimax-cn'): ModelProvider => ({
  id, name: id, preset, anthropic: null, openai: null, models: [{ id: 'm', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'm', smallModel: 'm', agents: [], hasKey: true, revision: 1, createdAt: 0, updatedAt: 0
})
const target = (id: string, identity = 'a', apiKey: string | null = 'key', preset?: ModelProvider['preset']): PlanUsageTarget => ({ provider: provider(id, preset), apiKey, identity })

// A reader whose answers the test hands out one by one.
function pendingReader() {
  const calls: Array<{ id: string; key: string; resolve: (value: { windows: UsageWindow[]; plan: string | null }) => void; reject: (error: unknown) => void }> = []
  const reader: PlanUsageReader = (target, key) => new Promise((resolve, reject) => { calls.push({ id: target.id, key, resolve, reject }) })
  return { calls, reader }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

let service: PlanUsageService | undefined
afterEach(async () => { await service?.stop(); service = undefined })

function setup(targets: PlanUsageTarget[], reader: PlanUsageReader, clock = { now: 1000 }, externalReader: ((provider: ModelProvider) => PlanUsageReader | null) | null = null) {
  const list = { targets }
  const changes: Array<[string, string, ProviderPlanUsage | undefined]> = []
  service = new PlanUsageService({ 'minimax-cn': reader }, () => list.targets, (id, identity, usage) => { changes.push([id, identity, usage]) }, () => clock.now, externalReader)
  return { list, changes, service, clock }
}

describe('PlanUsageService', () => {
  it('reads only providers with a reader and a key', async () => {
    const reader = vi.fn<PlanUsageReader>(async () => ({ windows: [window(10)], plan: 'Plus' }))
    const { changes, service } = setup([target('keyed'), target('keyless', 'a', null), target('other', 'a', 'key', 'deepseek')], reader)
    service.start()
    await flush()
    expect(reader).toHaveBeenCalledTimes(1)
    expect(changes).toEqual([['keyed', 'a', { status: 'ok', windows: [window(10)], plan: 'Plus', error: null, updatedAt: 1000 }]])
    expect(service.get('keyless')).toBeUndefined()
  })

  it('writes nothing from a read started before the provider was edited or removed', async () => {
    const { calls, reader } = pendingReader()
    const { list, changes, service } = setup([target('edited'), target('removed')], reader)
    service.start()
    expect(calls.map((call) => call.id)).toEqual(['edited', 'removed'])
    list.targets = [target('edited', 'b')]
    service.sync()
    // The edit is read at once; the removed provider is not read again.
    expect(calls.map((call) => call.id)).toEqual(['edited', 'removed', 'edited'])
    calls[0]?.resolve({ windows: [window(90)], plan: null })
    calls[1]?.resolve({ windows: [window(90)], plan: null })
    await flush()
    expect(changes).toEqual([])
    calls[2]?.resolve({ windows: [window(5)], plan: null })
    await flush()
    expect(changes).toEqual([['edited', 'b', expect.objectContaining({ windows: [window(5)] })]])
    expect(service.get('removed')).toBeUndefined()
  })

  it('keeps the last windows, marked stale, when a read fails', async () => {
    const reader = vi.fn<PlanUsageReader>()
      .mockResolvedValueOnce({ windows: [window(40)], plan: 'Plus' })
      .mockRejectedValueOnce(new UsageFetchError('auth-expired', 'refused'))
      .mockRejectedValueOnce(new UsageFetchError('auth-expired', 'refused'))
    const { changes, service, clock } = setup([target('p')], reader)
    service.start()
    await flush()
    clock.now += 60_000
    await service.refresh()
    expect(service.get('p')).toEqual({ status: 'error', windows: [window(40)], plan: 'Plus', error: 'auth-expired', updatedAt: 1000 })
    clock.now += 60_000
    await service.refresh()
    // The same failure again changes nothing.
    expect(changes).toHaveLength(2)
  })

  it('answers a refresh within 30 seconds of the last with what it holds', async () => {
    const reader = vi.fn<PlanUsageReader>(async () => ({ windows: [window(10)], plan: null }))
    const { service, clock } = setup([target('p')], reader)
    service.start()
    await flush()
    clock.now += 10_000
    await service.refresh()
    expect(reader).toHaveBeenCalledTimes(1)
    clock.now += 30_000
    await service.refresh()
    expect(reader).toHaveBeenCalledTimes(2)
  })

  it('drops a reading whose provider lost its reader or was removed', async () => {
    const reader = vi.fn<PlanUsageReader>(async () => ({ windows: [window(10)], plan: null }))
    const { list, changes, service } = setup([target('p')], reader)
    service.start()
    await flush()
    list.targets = []
    service.sync()
    expect(changes.at(-1)).toEqual(['p', 'a', undefined])
    expect(service.get('p')).toBeUndefined()
  })

  it('coalesces reads per provider identity and starts a fresh read at once when configuration changes', async () => {
    const { calls, reader } = pendingReader()
    const list = { targets: [target('p', 'one')] }
    const changes: Array<[string, string, ProviderPlanUsage | undefined]> = []
    let now = 1000
    service = new PlanUsageService({ 'minimax-cn': reader }, () => list.targets, (id, identity, usage) => { changes.push([id, identity, usage]) }, () => now)

    service.start()
    expect(calls).toHaveLength(1)
    void service.refresh()
    service.sync()
    expect(calls).toHaveLength(1)

    // A changed identity starts immediately even while the old read is still in flight.
    list.targets = [target('p', 'two')]
    service.sync()
    expect(calls).toHaveLength(2)
    void service.refresh()
    expect(calls).toHaveLength(2)

    // The late answer for the old identity writes nothing.
    calls[0]?.resolve({ windows: [window(90)], plan: 'old' })
    await flush()
    expect(service.get('p')).toBeUndefined()
    expect(changes).toEqual([])

    calls[1]?.resolve({ windows: [window(5)], plan: 'new' })
    await flush()
    expect(service.get('p')).toMatchObject({ status: 'ok', plan: 'new', windows: [window(5)] })
    expect(changes).toEqual([['p', 'two', expect.objectContaining({ plan: 'new' })]])

    // Even within the refresh throttle, a configuration change starts its read at once.
    now += 1000
    list.targets = [target('p', 'one')]
    const readOne = service.refresh()
    expect(calls).toHaveLength(3)
    list.targets = [target('p', 'three')]
    const readThree = service.refresh()
    expect(calls).toHaveLength(4)
    // Refreshing the same identity while it is in flight coalesces.
    void service.refresh()
    expect(calls).toHaveLength(4)
    calls[2]?.resolve({ windows: [window(80)], plan: 'old' })
    await flush()
    expect(service.get('p')).toBeUndefined()
    calls[3]?.resolve({ windows: [window(1)], plan: 'final' })
    await flush()
    expect(service.get('p')).toMatchObject({ plan: 'final', windows: [window(1)] })
    await Promise.all([readOne, readThree])
  })

  it('reads an authorized external reader for a custom provider without a model key', async () => {
    const external = vi.fn<PlanUsageReader>(async () => ({ windows: [window(30)], plan: 'External', wallet: { balance: '5.00', hasCredits: true, unlimited: false } }))
    const custom = {
      ...provider('ext', 'custom'), hasKey: false,
      quotaReader: { enabled: true, command: '/usr/bin/q', args: ['--profile', 'a b'] }, quotaReaderAuthorized: true
    }
    const pick = (entry: ModelProvider) => entry.preset === 'custom' && entry.quotaReader?.enabled && entry.quotaReaderAuthorized ? external : null
    const { changes, service } = setup([{ provider: custom, apiKey: null, identity: 'ext' }], vi.fn(), undefined, pick)
    service.start()
    await flush()
    expect(external).toHaveBeenCalledWith(custom, '')
    expect(changes).toEqual([['ext', 'ext', {
      status: 'ok', windows: [window(30)], plan: 'External',
      wallet: { balance: '5.00', hasCredits: true, unlimited: false }, error: null, updatedAt: 1000
    }]])
  })

  it('keeps an external reading marked stale on failure and drops it when disabled or changed in flight', async () => {
    const reader = vi.fn<PlanUsageReader>()
      .mockResolvedValueOnce({ windows: [window(40)], plan: 'External', wallet: { balance: '5.00', hasCredits: true, unlimited: false } })
      .mockRejectedValueOnce(new UsageFetchError('request-failed', '外部额度读取程序超时'))
    let pendingResolve: (value: { windows: UsageWindow[]; plan: string | null }) => void = () => { throw new Error('no pending read') }
    const late: PlanUsageReader = () => new Promise((resolve) => { pendingResolve = resolve })
    let allowPending = false
    const pick = (entry: ModelProvider) => entry.preset === 'custom' && entry.quotaReader?.enabled && entry.quotaReaderAuthorized
      ? (allowPending ? late : reader)
      : null
    const custom = {
      ...provider('ext', 'custom'), hasKey: false,
      quotaReader: { enabled: true, command: '/usr/bin/q', args: [] }, quotaReaderAuthorized: true
    }
    const list = { targets: [{ provider: custom, apiKey: null, identity: 'one' }] as PlanUsageTarget[] }
    const changes: Array<[string, string, ProviderPlanUsage | undefined]> = []
    let now = 1000
    service = new PlanUsageService({}, () => list.targets, (id, identity, usage) => { changes.push([id, identity, usage]) }, () => now, pick)
    service.start()
    await flush()
    expect(service.get('ext')).toEqual({
      status: 'ok', windows: [window(40)], plan: 'External',
      wallet: { balance: '5.00', hasCredits: true, unlimited: false }, error: null, updatedAt: 1000
    })
    now += 60_000
    await service.refresh()
    expect(service.get('ext')).toEqual({
      status: 'error', windows: [window(40)], plan: 'External',
      wallet: { balance: '5.00', hasCredits: true, unlimited: false }, error: 'request-failed', updatedAt: 1000
    })

    // Disabling drops the slot at once. Enabling a changed program starts a fresh read; removing
    // the provider while it runs drops its slot, and the late answer writes nothing.
    allowPending = true
    list.targets = [{ provider: { ...custom, quotaReader: { enabled: false, command: '/usr/bin/q', args: [] } }, apiKey: null, identity: 'two' }]
    service.sync()
    expect(service.get('ext')).toBeUndefined()
    expect(changes.at(-1)).toEqual(['ext', 'one', undefined])
    list.targets = [{ provider: { ...custom, quotaReader: { enabled: true, command: '/usr/bin/q2', args: [] } }, apiKey: null, identity: 'three' }]
    service.sync()
    const before = changes.length
    list.targets = []
    service.sync()
    expect(service.get('ext')).toBeUndefined()
    expect(changes.slice(before)).toEqual([])
    pendingResolve({ windows: [window(90)], plan: null })
    await flush()
    expect(service.get('ext')).toBeUndefined()
  })
})
