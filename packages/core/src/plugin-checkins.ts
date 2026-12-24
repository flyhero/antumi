import { randomUUID } from 'node:crypto'
import type { PluginCheckin, PluginCheckinClaim, PluginCheckinInspection, PluginCheckinMode, PluginCheckinPhase, PluginCheckinProblem, PluginCheckinReceipt } from '@antumi/protocol'
import type { CheckinAttempt, CheckinLink, PluginCheckinRecords } from './plugin-checkin-records'
import type { PluginSendGate } from './plugin-process'
import type { PluginQuotas } from './plugin-quotas'
import { Rejection } from './rejection'
import { serviceDay, serviceDayEnd } from './service-day'

const INSPECT_MS = 30_000
// A card opened again shortly after asks nothing new.
const REUSE_MS = 30_000
// No claim starts this close to the day's end: it is sent within 20 seconds and has 60 to run, and
// must not land on the next day.
const DAY_END_MS = 2 * 60_000
// Between looking a check-in up and sending its claim, waiting for its turn included. Longer, or
// backwards, means the computer slept or its clock was set.
const SEND_MS = 45_000
const KEPT_OPERATIONS = 20

// A check-in to offer, of an enabled plugin with what it needs to run. process and settings: as
// PluginQuotaTarget's. declaration: all of what the user agrees to, as text to compare.
export type PluginCheckinTarget = { plugin: string; id: string; quota: string; timeZone: string; process: object; settings: string; declaration: string }

export type PluginCheckinDeps = {
  targets(): PluginCheckinTarget[]
  inspect(plugin: string, id: string, signal: AbortSignal): Promise<PluginCheckinInspection>
  claim(plugin: string, id: string, claim: PluginCheckinClaim, gate: PluginSendGate, signal: AbortSignal): Promise<PluginCheckinReceipt>
  quotas: Pick<PluginQuotas, 'accountOf' | 'vouch' | 'doubt' | 'reread'>
  records: PluginCheckinRecords
  changed(checkins: PluginCheckin[]): void
  now?(): number
}

type Inspected = { account?: string; day: string; state: PluginCheckinInspection['state']; streakDays?: number; message?: string; at: number }
// One check-in as one version, one set of settings and one consent have it. Replaced whole when any
// changes, which ends its calls; what they leave behind is in the records.
type Slot = {
  target: PluginCheckinTarget
  serial: number
  ended: AbortController
  inspected?: Inspected
  // The last look at it failed, or what it said could not be used.
  problem?: PluginCheckinProblem
  // What the day's claim told the user.
  told?: { day: string; message: string }
  // The plugin was on this account while the quota read as another's.
  elsewhere?: string
  inspecting?: Promise<void>
  claiming?: Promise<void>
}

// The daily check-ins plugins offer (contributes.checkins). Core runs none on its own: a look needs
// the user's consent, and a claim their click as well. It holds each claim to the account and the
// day the user saw, and writes it down before it is sent, so whatever happens then it is only
// looked up again, never sent again.
export class PluginCheckins {
  private readonly slots = new Map<string, Slot>()
  private readonly running = new Set<Promise<unknown>>()
  private readonly operations = new Map<string, string>()
  private readonly boot = randomUUID()
  private serial = 0
  private told = '[]'

  constructor(private readonly deps: PluginCheckinDeps) {}

  async stop(): Promise<void> {
    for (const slot of this.slots.values()) slot.ended.abort()
    await Promise.allSettled(this.running)
    await this.deps.records.close()
  }

  // Asks no plugin anything.
  list(): PluginCheckin[] {
    return [...this.slots.values()].map((slot) => this.view(slot))
  }

  // The plugins, their settings or a quota's account may have changed.
  sync(): void {
    const targets = new Map(this.deps.targets().map((target) => [`${target.plugin}/${target.id}`, target]))
    for (const [key, slot] of [...this.slots]) {
      const target = targets.get(key)
      if (target && target.process === slot.target.process && target.settings === slot.target.settings) continue
      slot.ended.abort()
      this.slots.delete(key)
    }
    for (const [key, target] of targets) if (!this.slots.has(key)) this.open(key, target)
    this.publish()
  }

  // Tells clients, where anything they see is different.
  publish(): void {
    const list = this.list()
    const text = JSON.stringify(list)
    if (text === this.told) return
    this.told = text
    this.deps.changed(list)
  }

  async set(plugin: string, id: string, mode: PluginCheckinMode, revision: string): Promise<PluginCheckin> {
    const { records } = this.deps
    let slot = this.slot(plugin, id)
    if (mode === 'off') {
      // First, so nothing not yet sent goes out while this is being written.
      slot.ended.abort()
      slot = this.open(`${plugin}/${id}`, slot.target)
      await records.disconnect(plugin, id)
      this.publish()
      return this.view(slot)
    }
    this.current(slot, revision)
    const account = this.account(slot)
    if (!account || !this.deps.quotas.accountOf(plugin, slot.target.quota)?.confirmed) throw new Rejection('checkin-account', '还不知道这份额度是哪个账号的，请先刷新额度')
    slot.ended.abort()
    slot = this.open(`${plugin}/${id}`, slot.target)
    await records.connect({ plugin, checkin: id, account, declaration: this.declaration(slot), at: this.now() })
    if (!this.isCurrent(slot) || slot.ended.signal.aborted) throw new Rejection('checkin-stale', '签到的状态已经变化，请重新查看')
    this.publish()
    await this.inspect(plugin, id, true)
    return this.view(this.slot(plugin, id))
  }

  async inspect(plugin: string, id: string, force = false): Promise<PluginCheckin> {
    const slot = this.slot(plugin, id)
    const phase = this.allowed(slot)
    // The claim looks it up itself once it is through.
    if (slot.claiming) return this.view(slot)
    const { inspected } = slot
    const fresh = inspected && inspected.day === this.day(slot) && phase !== 'identity' && !slot.problem && (inspected.state === 'done' || this.within(inspected.at, REUSE_MS))
    if (force || !fresh) await (slot.inspecting ?? this.look(slot))
    return this.view(slot)
  }

  async claim(plugin: string, id: string, revision: string, operation: string): Promise<PluginCheckin> {
    const slot = this.slot(plugin, id)
    const key = `${plugin}/${id}`
    const seen = this.operations.get(operation)
    if (seen !== undefined && seen !== key) throw new Rejection('checkin-stale', '签到的状态已经变化，请重新查看')
    // A second click, from this window or another, waits for the one there is.
    if (seen === undefined && !slot.claiming) {
      this.current(slot, revision)
      this.allowed(slot)
      this.operations.set(operation, key)
      for (const oldest of this.operations.keys()) if (this.operations.size > KEPT_OPERATIONS) this.operations.delete(oldest)
      slot.claiming = this.track(this.submit(slot).finally(() => { delete slot.claiming; this.publish() }))
      this.publish()
    }
    await slot.claiming
    return this.view(slot)
  }

  private async submit(slot: Slot): Promise<void> {
    const { records, quotas } = this.deps
    const { plugin, id, quota } = slot.target
    const link = records.link(plugin, id)
    // As the user saw them (current).
    const day = this.day(slot)
    const revision = this.revision(slot)
    // What it said then may be old: only what it says now counts.
    await slot.inspecting
    await this.look(slot)
    const subject = quotas.accountOf(plugin, quota)?.subject
    if (!link || subject === undefined || this.standing(slot).phase !== 'available' || !this.claimable(slot, revision, day)) return
    // The computer may sleep or core may stop before a reply can tell us which day counted.
    const startedAt = this.now()
    const nextDay = serviceDay(serviceDayEnd(startedAt, slot.target.timeZone), slot.target.timeZone)
    const attempt: CheckinAttempt = { plugin, quota, account: link.account, days: [day, nextDay], attemptId: randomUUID(), startedAt, result: 'pending' }
    let sent = false
    let receipt: PluginCheckinReceipt
    const check = () => { if (!this.claimable(slot, revision, day)) throw new Rejection('checkin-stale', '签到的状态已经变化，没有提交') }
    try {
      receipt = await this.deps.claim(plugin, id, { expectedSubject: subject, expectedDay: day, attemptId: attempt.attemptId }, {
        prepare: async () => {
          check()
          await records.begin(attempt)
          check()
        },
        sending: () => { sent = true }
      }, slot.ended.signal)
    } catch (error) {
      if (!sent) {
        // Waits its turn behind begin, so this holds even if the call ended while that was writing.
        await records.release(attempt.attemptId).catch(() => {})
        slot.problem = 'request-failed'
        return
      }
      // It may have arrived. The record says so already.
      receipt = { state: 'unconfirmed' }
      console.error(`[plugins] the result of ${plugin}'s check-in is not known: ${error instanceof Error ? error.message : String(error)}`)
    }
    try { await this.receive(slot, attempt, subject, receipt) }
    catch (error) { console.error(`[plugins] could not record ${plugin}'s check-in result: ${error instanceof Error ? error.message : String(error)}`) }
    if (this.isCurrent(slot)) await this.look(slot)
  }

  // What the plugin says of its claim. Only a look afterwards settles that it is done.
  private async receive(slot: Slot, attempt: CheckinAttempt, subject: string, receipt: PluginCheckinReceipt): Promise<void> {
    const { records, quotas } = this.deps
    const [day = ''] = attempt.days
    if (receipt.message) slot.told = { day, message: receipt.message }
    if (receipt.subject !== undefined && receipt.subject !== subject) {
      if (this.isCurrent(slot)) this.goneElsewhere(slot, receipt.subject)
      return
    }
    const received = receipt.state === 'claimed' ? { claimed: true as const, ...(receipt.reward ? { reward: receipt.reward } : {}) } : {}
    const streak = receipt.streakDays === undefined ? {} : { streakDays: receipt.streakDays }
    // For another day than was asked: neither may be claimed again.
    const countedDay = receipt.serviceDay ?? this.day(slot)
    if (countedDay !== day) { await records.settle(attempt.attemptId, { ...received, days: [day, countedDay] }); return }
    const { state } = receipt
    await records.settle(attempt.attemptId, {
      ...received, ...streak, days: [day],
      result: state === 'captcha' || state === 'action_required' ? 'needs_action' : state === 'claimed' || state === 'done' || state === 'unconfirmed' ? 'pending' : state
    })
  }

  // Whether the claim the user asked for may still go out, asked again right before it does. Its own
  // record exists by then, so that there is no other is for the caller and records.begin to see to.
  private claimable(slot: Slot, revision: string, day: string): boolean {
    const { inspected } = slot
    const { plugin, quota } = slot.target
    return this.isCurrent(slot) && !slot.ended.signal.aborted && this.revision(slot) === revision && this.day(slot) === day && this.obstacle(slot) === undefined &&
      slot.elsewhere === undefined && this.deps.quotas.accountOf(plugin, quota)?.confirmed === true &&
      inspected?.state === 'available' && inspected.day === day && inspected.account === this.account(slot) && this.within(inspected.at, SEND_MS)
  }

  private look(slot: Slot): Promise<void> {
    const looking = this.track(this.ask(slot).finally(() => { delete slot.inspecting; this.publish() }))
    slot.inspecting = looking
    this.publish()
    return looking
  }

  private async ask(slot: Slot, again = true): Promise<void> {
    const { records, quotas } = this.deps
    const { plugin, id, quota } = slot.target
    const day = this.day(slot)
    let answer: PluginCheckinInspection
    try {
      answer = await this.deps.inspect(plugin, id, AbortSignal.any([slot.ended.signal, AbortSignal.timeout(INSPECT_MS)]))
    } catch {
      // Why is in the plugin's run record. That it was done today still stands; that it could be claimed does not.
      if (slot.inspected?.state !== 'done') delete slot.inspected
      slot.problem = 'request-failed'
      return
    }
    if (!this.isCurrent(slot)) return
    if (this.day(slot) !== day) {
      delete slot.inspected
      if (again) await this.ask(slot, false)
      return
    }
    const { subject, state, serviceDay: told, streakDays, message } = answer
    const link = records.link(plugin, id)
    const read = quotas.accountOf(plugin, quota)
    if (subject !== undefined && read && read.subject !== subject) { this.goneElsewhere(slot, subject); return }
    delete slot.elsewhere
    delete slot.problem
    if (told !== undefined && told !== day) {
      delete slot.inspected
      slot.problem = 'clock'
      return
    }
    const account = subject === undefined ? undefined : records.seal('account', plugin, subject)
    slot.inspected = { day, state, at: this.now(), ...(account ? { account } : {}), ...(streakDays === undefined ? {} : { streakDays }), ...(message ? { message } : {}) }
    if (subject === undefined || account === undefined || account !== link?.account) return
    quotas.vouch(plugin, quota, subject)
    const attempt = state === 'done' ? records.attempt({ plugin, quota, account }, day) : undefined
    if (!attempt || attempt.result === 'done') return
    // One that may be for either of two days is settled by the service naming this one.
    if (attempt.days.length > 1 && told === undefined) return
    try { await records.settle(attempt.attemptId, { result: 'done', days: [day], ...(streakDays === undefined ? {} : { streakDays }) }) }
    catch (error) { console.error(`[plugins] could not record ${plugin}'s check-in as done: ${error instanceof Error ? error.message : String(error)}`) }
    void quotas.reread(plugin, quota)
  }

  // The plugin is on another account than the quota was read for: nothing of the old one is shown,
  // and nothing claimed until a new reading names the same one.
  private goneElsewhere(slot: Slot, subject: string): void {
    slot.elsewhere = this.deps.records.seal('account', slot.target.plugin, subject)
    delete slot.inspected
    this.deps.quotas.doubt(slot.target.plugin, slot.target.quota)
  }

  private view(slot: Slot): PluginCheckin {
    const { plugin, id, quota, timeZone } = slot.target
    const { phase, changed, attempt, inspected } = this.standing(slot)
    const mark = this.deps.quotas.accountOf(plugin, quota)?.mark
    const day = this.day(slot)
    const problem = phase === 'off' || phase === 'changed' ? undefined : slot.problem ?? (phase === 'available' ? this.obstacle(slot) : undefined)
    const streakDays = inspected?.streakDays ?? attempt?.streakDays
    const message = inspected?.state !== 'done' && slot.told?.day === day && attempt ? slot.told.message : inspected?.message
    return {
      plugin, id, quota, phase, revision: this.revision(slot), dayEndsAt: serviceDayEnd(this.now(), timeZone),
      ...(slot.claiming ? { busy: 'claim' as const } : slot.inspecting ? { busy: 'inspect' as const } : {}),
      ...(changed ? { changed } : {}), ...(problem ? { problem } : {}), ...(mark ? { identity: mark } : {}),
      ...(streakDays === undefined ? {} : { streakDays }), ...(message ? { message } : {}),
      ...(phase === 'done' && attempt?.claimed && attempt.reward ? { reward: attempt.reward } : {}),
      ...(inspected ? { checkedAt: inspected.at } : {})
    }
  }

  private standing(slot: Slot): { phase: PluginCheckinPhase; changed?: 'account' | 'declaration'; attempt?: CheckinAttempt; inspected?: Inspected } {
    const { records, quotas } = this.deps
    const { plugin, id, quota } = slot.target
    const link = records.link(plugin, id)
    if (!link) return { phase: 'off' }
    if (link.declaration !== this.declaration(slot)) return { phase: 'changed', changed: 'declaration' }
    const account = this.account(slot)
    if (!account || (slot.elsewhere && slot.elsewhere !== account)) return { phase: 'identity' }
    if (link.account !== account) return { phase: 'changed', changed: 'account' }
    if (!quotas.accountOf(plugin, quota)?.confirmed) return { phase: 'identity' }
    const day = this.day(slot)
    const attempt = records.attempt({ plugin, quota, account }, day)
    const inspected = slot.inspected?.day === day && (slot.inspected.account ?? account) === account ? slot.inspected : undefined
    // A claim that may count for two days is not taken as this one's by the state alone (ask).
    const open = attempt && attempt.result !== 'done' && attempt.days.length > 1
    const phase = inspected?.state === 'done' && !open ? 'done' : attempt ? attempt.result : inspected?.state ?? (slot.problem ? 'unknown' : 'unchecked')
    return { phase, ...(attempt ? { attempt } : {}), ...(inspected ? { inspected } : {}) }
  }

  // Why a check-in that could be claimed is not to be now.
  private obstacle(slot: Slot): PluginCheckinProblem | undefined {
    const { records } = this.deps
    const { timeZone } = slot.target
    const day = this.day(slot)
    if (!records.usable || (records.damagedAt !== undefined && day <= serviceDay(records.damagedAt, timeZone))) return 'records'
    return serviceDay(this.now() + DAY_END_MS, timeZone) === day ? undefined : 'day-end'
  }

  // What the user was looking at: the account, the consent, the day, and this version of the plugin.
  private revision(slot: Slot): string {
    const { plugin, id, quota } = slot.target
    const { records, quotas } = this.deps
    return records.seal('revision', this.boot, String(slot.serial), quotas.accountOf(plugin, quota)?.mark ?? '', String(records.link(plugin, id)?.at ?? ''), this.day(slot))
  }

  private current(slot: Slot, revision: string): void {
    if (this.revision(slot) !== revision) throw new Rejection('checkin-stale', '签到的状态已经变化，请重新查看')
  }

  // Nothing is asked of the plugin without the user's consent to it as it is now.
  private allowed(slot: Slot): PluginCheckinPhase {
    const { phase } = this.standing(slot)
    if (phase === 'off' || phase === 'changed') throw new Rejection('checkin-off', '请先启用这个签到')
    return phase
  }

  private account(slot: Slot): string | undefined {
    const subject = this.deps.quotas.accountOf(slot.target.plugin, slot.target.quota)?.subject
    return subject === undefined ? undefined : this.deps.records.seal('account', slot.target.plugin, subject)
  }

  private declaration(slot: Slot): CheckinLink['declaration'] {
    return this.deps.records.seal('declaration', slot.target.declaration, slot.target.settings)
  }

  private open(key: string, target: PluginCheckinTarget): Slot {
    const slot: Slot = { target, serial: this.serial += 1, ended: new AbortController() }
    this.slots.set(key, slot)
    return slot
  }

  private slot(plugin: string, id: string): Slot {
    const slot = this.slots.get(`${plugin}/${id}`)
    if (!slot) throw new Rejection('checkin-unavailable', '插件没有提供这个签到，或者已经停用')
    return slot
  }

  private isCurrent(slot: Slot): boolean { return this.slots.get(`${slot.target.plugin}/${slot.target.id}`) === slot }
  private day(slot: Slot): string { return serviceDay(this.now(), slot.target.timeZone) }
  private within(at: number, span: number): boolean { const since = this.now() - at; return since >= 0 && since <= span }
  private now(): number { return this.deps.now?.() ?? Date.now() }

  private track<T>(work: Promise<T>): Promise<T> {
    this.running.add(work)
    void work.finally(() => this.running.delete(work)).catch(() => {})
    return work
  }
}
