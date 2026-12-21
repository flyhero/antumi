import type { ModelProvider, ModelProviderPreset, ProviderPlanUsage } from '@antumi/protocol'
import { UsageFetchError } from '../usage-source'
import type { PlanUsageReader } from './plan-usage-reader'

const POLL_MS = 15 * 60_000
// Manual refreshes come in bursts, and the plan endpoints are rate-limited too.
const MIN_REFRESH_MS = 30_000

// A provider as the store has it, with its key (null without one) and an identity that changes when
// anything a reading depends on does: the key, the preset, the address or the headers.
export type PlanUsageTarget = { provider: ModelProvider; apiKey: string | null; identity: string }

// token: the newest read's, taken before it first waits; a read writes only while it is still the
// slot's, so one started before an edit or a removal writes nothing.
type Slot = { identity: string; token: object; usage: ProviderPlanUsage | undefined }
// One provider instance and identity read at a time: a second request for the same identity joins
// it; a changed identity starts its own read at once and invalidates the older token.
type Reading = { identity: string; token: object; promise: Promise<void> }

// Each provider's plan usage: a preset with a registered reader and a saved key, or a custom
// provider whose external reader is enabled and authorized on this computer.
export class PlanUsageService {
  private readonly slots = new Map<string, Slot>()
  private readonly readings = new Map<string, Reading>()
  private readonly reads = new Set<Promise<void>>()
  private inFlight: Promise<void> | null = null
  private lastRefresh = Number.NEGATIVE_INFINITY
  private timer: ReturnType<typeof setInterval> | undefined
  private running = false

  constructor(
    private readonly readers: Partial<Record<ModelProviderPreset, PlanUsageReader>>,
    private readonly targets: () => PlanUsageTarget[],
    private readonly onChange: (id: string, identity: string, usage: ProviderPlanUsage | undefined) => void,
    private readonly now: () => number = Date.now,
    private readonly externalReader: ((provider: ModelProvider) => PlanUsageReader | null) | null = null
  ) {}

  private readerFor(target: PlanUsageTarget): PlanUsageReader | null {
    const external = target.provider.preset === 'custom' ? this.externalReader?.(target.provider) ?? null : null
    if (external) return external
    if (target.apiKey === null) return null
    return this.readers[target.provider.preset] ?? null
  }

  start(): void {
    this.running = true
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), POLL_MS)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    this.running = false
    clearInterval(this.timer)
    await Promise.all([this.inFlight, ...this.reads])
  }

  get(id: string): ProviderPlanUsage | undefined {
    return this.slots.get(id)?.usage
  }

  // Every provider's plan, unless the last refresh was under MIN_REFRESH_MS ago. A provider whose
  // identity changed is read at once; the same identity joins a read already in flight.
  refresh(): Promise<void> {
    if (!this.running) return Promise.resolve()
    const now = this.now()
    const within = now - this.lastRefresh < MIN_REFRESH_MS
    const targets = this.readable()
    const work = targets.flatMap((target) => {
      const pending = this.pendingFor(target)
      if (pending) return [pending]
      // A new or changed identity has no slot yet and is read at once; an unchanged one waits for
      // the refresh throttle to pass.
      if (within && this.slots.get(target.provider.id)?.identity === target.identity) return []
      return [this.ensureRead(target)]
    })
    if (!within) this.lastRefresh = now
    if (work.length === 0) return Promise.resolve()
    const batch = Promise.all(work).then(() => {})
    const tracked = batch.finally(() => { if (this.inFlight === tracked) this.inFlight = null })
    this.inFlight = tracked
    return tracked
  }

  // The provider list changed: one saved with a new key, preset, address or reader is read at once,
  // and one removed or disabled is dropped.
  sync(): void {
    if (!this.running) return
    for (const target of this.readable()) {
      if (this.slots.get(target.provider.id)?.identity !== target.identity) void this.ensureRead(target)
    }
  }

  // The providers there is a reader for; a slot of any other, or of an older identity, goes.
  private readable(): PlanUsageTarget[] {
    const targets = this.targets().filter((target) => this.readerFor(target) !== null)
    const kept = new Map(targets.map((target) => [target.provider.id, target.identity]))
    for (const [id, slot] of [...this.slots]) {
      if (kept.get(id) === slot.identity) continue
      this.slots.delete(id)
      if (slot.usage) this.onChange(id, slot.identity, undefined)
    }
    return targets
  }

  private pendingFor(target: PlanUsageTarget): Promise<void> | null {
    const id = target.provider.id
    const reading = this.readings.get(id)
    const slot = this.slots.get(id)
    return reading !== undefined && reading.identity === target.identity && slot?.identity === target.identity && slot.token === reading.token
      ? reading.promise
      : null
  }

  private ensureRead(target: PlanUsageTarget): Promise<void> {
    const pending = this.pendingFor(target)
    if (pending) return pending
    const reader = this.readerFor(target)
    if (!reader) return Promise.resolve()
    const id = target.provider.id
    const token = {}
    const before = this.slots.get(id)
    this.slots.set(id, { identity: target.identity, token, usage: before?.identity === target.identity ? before.usage : undefined })
    const entry: Reading = { identity: target.identity, token, promise: Promise.resolve() }
    const promise = this.runRead(target, reader, token).finally(() => {
      if (this.readings.get(id) === entry) this.readings.delete(id)
    })
    entry.promise = promise
    this.readings.set(id, entry)
    this.track(promise)
    return promise
  }

  private track(work: Promise<void>): Promise<void> {
    this.reads.add(work)
    const done = () => { this.reads.delete(work) }
    work.then(done, done)
    return work
  }

  private async runRead(target: PlanUsageTarget, reader: PlanUsageReader, token: object): Promise<void> {
    const id = target.provider.id
    let reading: Awaited<ReturnType<PlanUsageReader>> | UsageFetchError
    try {
      reading = await reader(target.provider, target.apiKey ?? '')
    } catch (error) {
      console.error(`[antumi-core] ${target.provider.name} plan usage refresh failed:`, error instanceof Error ? error.message : error)
      reading = error instanceof UsageFetchError ? error : new UsageFetchError('request-failed', String(error))
    }
    const slot = this.slots.get(id)
    if (!slot || slot.token !== token) return
    const previous = slot.usage
    const next: ProviderPlanUsage = reading instanceof UsageFetchError
      // The numbers last read stay, marked stale, with when they really were read.
      ? { ...(previous ?? { windows: [], plan: null, updatedAt: this.now() }), status: 'error', error: reading.code }
      : { status: 'ok', ...reading, error: null, updatedAt: this.now() }
    slot.usage = next
    if (JSON.stringify(previous) !== JSON.stringify(next)) this.onChange(id, target.identity, next)
  }
}
