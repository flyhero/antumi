import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginCheckin, PluginCheckinInspection, PluginCheckinReceipt, PluginQuotaReading } from '@antumi/protocol'
import { PluginCheckinRecords } from './plugin-checkin-records'
import { PluginCheckins, type PluginCheckinTarget } from './plugin-checkins'
import { PluginQuotas } from './plugin-quotas'
import type { PluginSendGate } from './plugin-process'
import { serviceDay, serviceDayEnd } from './service-day'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const NOON = Date.parse('2026-12-22T04:00:00Z') // 12:00 in Shanghai
const PLUGIN = 'demo.plan'

// A service the plugin talks to: whoever is signed in, what each account claimed on which day.
type Vendor = { account: string; claims: Array<{ account: string; day: string; attemptId: string }>; reports: boolean }

describe('PluginCheckins', () => {
  let root: string
  let now: number
  let vendor: Vendor
  let targets: PluginCheckinTarget[]
  let quotas: PluginQuotas
  let checkins: PluginCheckins
  let records: PluginCheckinRecords
  let told: PluginCheckin[][]
  let quotaReads: number
  let inspections: number
  // What a test puts in the way of the plugin.
  let readQuota: () => PluginQuotaReading | Promise<PluginQuotaReading>
  let inspect: () => PluginCheckinInspection | Promise<PluginCheckinInspection>
  let submit: (submitted: PluginCheckinReceipt) => PluginCheckinReceipt | Promise<PluginCheckinReceipt>
  let beforeGate: () => void | Promise<void>

  const today = () => serviceDay(now, 'Asia/Shanghai')
  const file = () => path.join(root, 'plugin-checkins.json')
  const saved = async () => JSON.parse(await readFile(file(), 'utf8'))
  const target = (changes: Partial<PluginCheckinTarget> = {}): PluginCheckinTarget => ({ plugin: PLUGIN, id: 'daily', quota: 'plan', timeZone: 'Asia/Shanghai', process: PROCESS, settings: '', declaration: 'v1', ...changes })
  const PROCESS = {}

  // Core starting with what is on the disk.
  const start = async () => {
    records = new PluginCheckinRecords(file(), () => now)
    await records.load()
    quotas = new PluginQuotas({
      targets: () => targets.map(({ plugin, quota, process, settings }) => ({ plugin, id: quota, process, settings })), now: () => now,
      read: async () => { quotaReads += 1; return readQuota() }, identified: () => checkins.publish(), changed: () => {}
    })
    checkins = new PluginCheckins({
      targets: () => targets, quotas, records, now: () => now, changed: (list) => { told.push(list) },
      inspect: async () => { inspections += 1; return inspect() },
      claim: async (_plugin, _id, { expectedSubject, expectedDay, attemptId }, gate: PluginSendGate, signal) => {
        await beforeGate()
        await gate.prepare()
        signal.throwIfAborted()
        gate.sending()
        vendor.claims.push({ account: vendor.account, day: expectedDay, attemptId })
        return submit({ state: 'claimed', subject: expectedSubject, serviceDay: expectedDay, reward: { amount: 200, unit: '额度' }, streakDays: 7 })
      }
    })
    quotas.start()
    checkins.sync()
    await vi.waitFor(() => expect(quotas.accountOf(PLUGIN, 'plan')).toBeDefined())
  }
  const stop = async () => { await checkins.stop(); await quotas.stop() }
  const shown = () => checkins.list()[0]!
  const on = () => checkins.set(PLUGIN, 'daily', 'manual', shown().revision)
  const claim = (revision = shown().revision, operation: string = crypto.randomUUID()) => checkins.claim(PLUGIN, 'daily', revision, operation)
  const look = (force = true) => checkins.inspect(PLUGIN, 'daily', force)

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-checkins-'))
    now = NOON
    vendor = { account: 'user-a', claims: [], reports: true }
    targets = [target()]
    told = []
    quotaReads = 0
    inspections = 0
    readQuota = () => ({ subject: vendor.account, wallet: { balance: '6320' } })
    inspect = () => {
      const done = vendor.reports && vendor.claims.some((each) => each.account === vendor.account && each.day === today())
      return { subject: vendor.account, state: done ? 'done' : 'available', serviceDay: today(), streakDays: done ? 7 : 6 }
    }
    submit = (receipt) => receipt
    beforeGate = () => {}
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await start()
  })
  afterEach(async () => { await stop(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

  it('asks the plugin nothing about check-ins until the user turns one on, and claims nothing then', async () => {
    await quotas.reread(PLUGIN, 'plan')
    checkins.sync()
    expect(shown()).toMatchObject({ phase: 'off', identity: expect.any(String) })
    await expect(look()).rejects.toMatchObject({ reason: 'checkin-off' })
    await expect(claim()).rejects.toMatchObject({ reason: 'checkin-off' })
    expect([inspections, vendor.claims]).toEqual([0, []])
  })

  it('looks it up once turned on, for the account the quota is of, storing neither name', async () => {
    const view = await on()
    expect(view).toMatchObject({ phase: 'available', streakDays: 6, dayEndsAt: Date.parse('2026-12-22T16:00:00Z') })
    expect([inspections, vendor.claims.length]).toEqual([1, 0])
    expect(await readFile(file(), 'utf8')).not.toContain('user-a')
    expect(JSON.stringify([view, quotas.list()])).not.toContain('user-a')
    // A card opened again soon after asks nothing; later, or when told to, it does.
    await look(false)
    expect(inspections).toBe(1)
    now += MINUTE
    await look(false)
    expect(inspections).toBe(2)
  })

  it('claims once, shows what came of it, and reads that one quota again', async () => {
    await on()
    const reads = quotaReads
    expect(await claim()).toMatchObject({ phase: 'done', streakDays: 7, reward: { amount: 200, unit: '额度' } })
    expect(vendor.claims).toHaveLength(1)
    await vi.waitFor(() => expect(quotaReads).toBe(reads + 1))
    await claim()
    expect(vendor.claims).toHaveLength(1)
    expect(told.some(([checkin]) => checkin?.busy === 'claim')).toBe(true)
    // Done for the day: nothing more to ask until it ends.
    const asked = inspections
    now += 60 * MINUTE
    await look(false)
    expect(inspections).toBe(asked)
  })

  it('submits once for clicks from two places, a repeated operation and a stale screen', async () => {
    await on()
    const { revision } = shown()
    const operation = crypto.randomUUID()
    let answer = () => {}
    submit = (receipt) => new Promise((resolve) => { answer = () => resolve(receipt) })
    const both = [claim(revision, operation), claim(revision), claim(revision, operation)]
    await vi.waitFor(() => expect(vendor.claims).toHaveLength(1))
    // A quota refreshed meanwhile starts nothing either.
    await quotas.reread(PLUGIN, 'plan')
    answer()
    for (const view of await Promise.all(both)) expect(view.phase).toBe('done')
    expect((await claim(revision, operation)).phase).toBe('done')
    await expect(claim('older')).rejects.toMatchObject({ reason: 'checkin-stale' })
    expect(vendor.claims).toHaveLength(1)
  })

  it('reserves both days until a claim comes back, even if core stops in flight', async () => {
    await on()
    let before: unknown
    submit = async (receipt) => { before = await saved(); return receipt }
    await claim()
    expect(before).toMatchObject({ attempts: [{ plugin: PLUGIN, quota: 'plan', days: ['2026-12-22', '2026-12-23'], result: 'pending', attemptId: vendor.claims[0]!.attemptId }] })
    expect(await saved()).toMatchObject({ attempts: [{ days: ['2026-12-22'], result: 'done', claimed: true }] })
    await stop()
    await writeFile(file(), JSON.stringify(before))
    now += DAY
    await start()
    expect((await claim()).phase).toBe('pending')
    expect(vendor.claims).toHaveLength(1)
  })

  it('sends nothing when it cannot be written down', async () => {
    await on()
    vi.spyOn(records, 'begin').mockRejectedValue(new Error('disk full'))
    expect(await claim()).toMatchObject({ phase: 'available', problem: 'request-failed' })
    expect(vendor.claims).toEqual([])
  })

  it.each([['never got a process', new Error('waited too long')], ['was refused at the handshake', new Error('cannot')]])('frees the day when the claim %s', async (_name, error) => {
    await on()
    beforeGate = () => { throw error }
    expect(await claim()).toMatchObject({ phase: 'available', problem: 'request-failed' })
    expect((await saved()).attempts).toEqual([])
    beforeGate = () => {}
    expect((await claim()).phase).toBe('done')
    expect(vendor.claims).toHaveLength(1)
  })

  it('never submits a second when the result of the first is not known, across restarts too', async () => {
    await on()
    vendor.reports = false
    submit = () => { throw new Error('connection reset') }
    expect((await claim()).phase).toBe('pending')
    expect((await claim()).phase).toBe('pending')
    // Reading as claimable again proves nothing.
    expect((await look()).phase).toBe('pending')
    await stop()
    await start()
    expect(shown().phase).toBe('pending')
    expect((await claim()).phase).toBe('pending')
    expect(vendor.claims).toHaveLength(1)
    // Nor does turning it off and on, or installing the plugin again.
    await checkins.set(PLUGIN, 'daily', 'off', '')
    await records.retain(new Set())
    expect((await on()).phase).toBe('pending')
    await claim()
    expect(vendor.claims).toHaveLength(1)
    vendor.reports = true
    const reads = quotaReads
    const settled = await look()
    expect(settled.phase).toBe('done')
    // Nobody said how much it was.
    expect(settled.reward).toBeUndefined()
    await vi.waitFor(() => expect(quotaReads).toBe(reads + 1))
  })

  it('takes a claim the service confirms but a look does not as unconfirmed', async () => {
    await on()
    vendor.reports = false
    expect(await claim()).toMatchObject({ phase: 'pending' })
    vendor.reports = true
    expect(await look()).toMatchObject({ phase: 'done', reward: { amount: 200, unit: '额度' } })
  })

  it.each([['failed', 'failed'], ['captcha', 'needs_action'], ['action_required', 'needs_action'], ['ineligible', 'ineligible'], ['inactive', 'inactive'], ['unconfirmed', 'pending']] as const)('stops for the day after %s', async (state, phase) => {
    await on()
    vendor.reports = false
    submit = () => ({ state, message: '请在官网完成验证' })
    expect(await claim()).toMatchObject({ phase, message: '请在官网完成验证' })
    await claim()
    expect(vendor.claims).toHaveLength(1)
    // The user finished it with the service.
    vendor.reports = true
    expect((await look()).phase).toBe('done')
  })

  it('starts afresh the next day, with the old screen refused', async () => {
    await on()
    const { revision } = shown()
    await claim()
    now += DAY
    expect(shown().phase).toBe('unchecked')
    await expect(claim(revision)).rejects.toMatchObject({ reason: 'checkin-stale' })
    expect((await claim()).phase).toBe('done')
    expect(vendor.claims.map(({ day }) => day)).toEqual(['2026-12-22', '2026-12-23'])
  })

  it('does not claim near the end of the day, nor one that would leave after it', async () => {
    now = Date.parse('2026-12-22T15:58:30Z')
    await on()
    expect(shown()).toMatchObject({ phase: 'available', problem: 'day-end' })
    await claim()
    now = Date.parse('2026-12-22T15:50:00Z')
    beforeGate = () => { now = Date.parse('2026-12-22T16:00:01Z') }
    await claim()
    expect(vendor.claims).toEqual([])
    expect((await saved()).attempts).toEqual([])
  })

  it('does not send a claim the computer slept through', async () => {
    await on()
    beforeGate = () => { now += 2 * 60 * MINUTE }
    await claim()
    beforeGate = () => { now -= 60 * MINUTE }
    await claim()
    expect(vendor.claims).toEqual([])
  })

  it('claims nothing while the service is on another day than this computer', async () => {
    inspect = () => ({ subject: 'user-a', state: 'available', serviceDay: '2026-12-21' })
    expect(await on()).toMatchObject({ phase: 'unknown', problem: 'clock' })
    await claim()
    expect(vendor.claims).toEqual([])
  })

  it('guards both days when the claim counted for another than was asked, until the service says which', async () => {
    await on()
    vendor.reports = false
    submit = (receipt) => ({ ...receipt, serviceDay: '2026-12-23' })
    expect((await claim()).phase).toBe('pending')
    now += DAY
    expect(shown().phase).toBe('pending')
    await claim()
    // A done without a day may be either.
    inspect = () => ({ subject: 'user-a', state: 'done' })
    expect((await look()).phase).toBe('pending')
    inspect = () => ({ subject: 'user-a', state: 'done', serviceDay: today() })
    expect((await look()).phase).toBe('done')
    expect(vendor.claims).toHaveLength(1)
  })

  it.each(['lost', 'undated'])('keeps both days if a claim crosses midnight and the reply is %s', async (reply) => {
    await on()
    submit = () => {
      now += DAY
      if (reply === 'lost') throw new Error('disconnected')
      return { state: 'claimed', subject: vendor.account }
    }
    await claim()
    expect((await claim()).phase).toBe('pending')
    expect(vendor.claims).toHaveLength(1)
  })

  it('throws away a look that crossed midnight and looks again', async () => {
    await on()
    now = Date.parse('2026-12-22T15:59:59Z')
    const before = inspections
    inspect = () => {
      if (inspections === before + 1) { now += 2000; return { subject: 'user-a', state: 'done' } }
      return { subject: 'user-a', state: 'available' }
    }
    expect((await look()).phase).toBe('available')
    expect(inspections).toBe(before + 2)
  })

  describe('another account', () => {
    it('drops the old one\'s balance and check-in when the plugin turns out to be on another', async () => {
      await on()
      let answer = (_reading: PluginQuotaReading) => {}
      readQuota = () => new Promise((resolve) => { answer = resolve })
      vendor.account = 'user-b'
      const old = shown()
      await look()
      expect(shown().phase).toBe('identity')
      expect(shown().identity).toBeUndefined()
      expect(quotas.list()[0]).toMatchObject({ usage: { status: 'error', error: 'account-unconfirmed', windows: [] } })
      expect(quotas.list()[0]?.usage.wallet).toBeUndefined()
      readQuota = () => ({ subject: vendor.account, wallet: { balance: '1' } })
      answer({ subject: 'user-b', wallet: { balance: '1' } })
      await vi.waitFor(() => expect(shown()).toMatchObject({ phase: 'changed', changed: 'account' }))
      expect(shown().identity).toBe(quotas.list()[0]?.identity)
      expect(shown().identity).not.toBe(old.identity)
      await expect(claim(old.revision)).rejects.toMatchObject({ reason: 'checkin-stale' })
      await expect(claim()).rejects.toMatchObject({ reason: 'checkin-off' })
      expect(vendor.claims).toEqual([])
      expect((await on()).phase).toBe('available')
      expect((await claim()).phase).toBe('done')
      expect(vendor.claims).toMatchObject([{ account: 'user-b' }])
    })

    it('stays closed while the two reads name different ones', async () => {
      await on()
      readQuota = () => ({ subject: 'user-a', wallet: { balance: '1' } })
      vendor.account = 'user-b'
      await look()
      await vi.waitFor(() => expect(quotas.accountOf(PLUGIN, 'plan')?.confirmed).toBe(true))
      expect(shown().phase).toBe('identity')
      await claim()
      expect(vendor.claims).toEqual([])
    })

    it('takes the check-in away as soon as a new balance is another\'s', async () => {
      await on()
      await claim()
      vendor.account = 'user-b'
      await quotas.reread(PLUGIN, 'plan')
      expect(shown()).toMatchObject({ phase: 'changed', changed: 'account' })
      expect([shown().streakDays, shown().reward]).toEqual([undefined, undefined])
    })

    it('sends nothing when the account changes while the claim waits its turn', async () => {
      await on()
      beforeGate = async () => { vendor.account = 'user-b'; await quotas.reread(PLUGIN, 'plan') }
      await claim()
      expect(vendor.claims).toEqual([])
      expect((await saved()).attempts).toEqual([])
    })

    it('is not taken for granted after a failed read, until the plugin names it again', async () => {
      await on()
      readQuota = () => { throw new Error('offline') }
      await quotas.reread(PLUGIN, 'plan')
      expect(quotas.list()[0]?.usage).toMatchObject({ error: 'account-unconfirmed', wallet: { balance: '6320' } })
      expect(shown().phase).toBe('identity')
      await expect(on()).rejects.toMatchObject({ reason: 'checkin-account' })
      expect((await look()).phase).toBe('available')
      expect(quotas.list()[0]?.usage.error).toBe('request-failed')
    })

    it('ignores a read of the old one that comes back late', async () => {
      await on()
      const waiting: Array<(reading: PluginQuotaReading) => void> = []
      readQuota = () => new Promise((resolve) => { waiting.push(resolve) })
      void quotas.reread(PLUGIN, 'plan')
      await vi.waitFor(() => expect(waiting).toHaveLength(1))
      vendor.account = 'user-b'
      await look()
      waiting[0]!({ subject: 'user-a', wallet: { balance: 'old' } })
      await vi.waitFor(() => expect(waiting).toHaveLength(2))
      expect(JSON.stringify(quotas.list())).not.toContain('old')
      waiting[1]!({ subject: 'user-b', wallet: { balance: 'new' } })
      await vi.waitFor(() => expect(quotas.list()[0]?.usage.wallet?.balance).toBe('new'))
    })
  })

  describe('the user\'s consent', () => {
    it('stays through an update that changes nothing it rests on, and no further', async () => {
      await on()
      targets = [target({ process: {} })]
      quotas.sync(); checkins.sync()
      await vi.waitFor(() => expect(shown().phase).toBe('unchecked'))
      const asked = inspections
      for (const changes of [{ declaration: 'v2' }, { settings: 'another token' }, { timeZone: 'UTC', declaration: 'utc' }]) {
        targets = [target({ process: {}, ...changes })]
        quotas.sync(); checkins.sync()
        await vi.waitFor(() => expect(shown()).toMatchObject({ phase: 'changed', changed: 'declaration', identity: expect.any(String) }))
        await expect(look()).rejects.toMatchObject({ reason: 'checkin-off' })
      }
      expect(inspections).toBe(asked)
      expect((await on()).phase).toBe('available')
    })

    it.each(['off', 'uninstall'])('revokes consent even when enabling is still being saved (%s)', async (action) => {
      const enabling = on()
      if (action === 'uninstall') {
        targets = []
        checkins.sync()
      }
      const revoking = action === 'off' ? checkins.set(PLUGIN, 'daily', 'off', '') : records.retain(new Set())
      const [enabled, revoked] = await Promise.allSettled([enabling, revoking])
      expect(revoked.status).toBe('fulfilled')
      expect((await saved()).links).toEqual([])
      expect(inspections).toBe(0)
      expect(enabled).toMatchObject({ status: 'rejected', reason: { reason: 'checkin-stale' } })
      await stop()
      targets = [target()]
      await start()
      expect(shown().phase).toBe('off')
    })

    it('ends with the plugin, whose claims are remembered', async () => {
      await on()
      await claim()
      targets = []
      checkins.sync()
      expect(checkins.list()).toEqual([])
      await expect(claim('any')).rejects.toMatchObject({ reason: 'checkin-unavailable' })
      await records.retain(new Set())
      targets = [target({ process: {} })]
      quotas.sync(); checkins.sync()
      await vi.waitFor(() => expect(quotas.accountOf(PLUGIN, 'plan')).toBeDefined())
      expect(shown().phase).toBe('off')
      expect(await on()).toMatchObject({ phase: 'done' })
      expect(vendor.claims).toHaveLength(1)
    })

    it('stops a claim not yet sent when it is turned off, and keeps one that was', async () => {
      await on()
      beforeGate = async () => { await checkins.set(PLUGIN, 'daily', 'off', '') }
      await claim()
      expect(vendor.claims).toEqual([])
      expect((await saved()).attempts).toEqual([])
      beforeGate = () => {}
      await on()
      submit = async () => { await checkins.set(PLUGIN, 'daily', 'off', ''); throw new Error('ended') }
      await claim()
      vendor.reports = false
      expect((await on()).phase).toBe('pending')
      await claim()
      expect(vendor.claims).toHaveLength(1)
    })
  })

  it('sets a damaged record aside and claims nothing until the next day', async () => {
    await on()
    await claim()
    await stop()
    await writeFile(file(), '{"version":1,"links":[')
    await start()
    expect(await readFile(`${file()}.damaged`, 'utf8')).toContain('"links":[')
    expect(shown().phase).toBe('off')
    vendor.reports = false
    expect(await on()).toMatchObject({ phase: 'available', problem: 'records' })
    await claim()
    await stop()
    await start()
    await claim()
    expect(vendor.claims).toHaveLength(1)
    now += DAY
    vendor.reports = true
    expect((await claim()).phase).toBe('done')
  })

  it('has nothing running and no timer while no plugin offers one', async () => {
    targets = []
    checkins.sync()
    expect(checkins.list()).toEqual([])
    vi.useFakeTimers()
    checkins.sync()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  })
})

describe('a service\'s day', () => {
  it('ends where its zone says, clock changes included', () => {
    expect(serviceDay(Date.parse('2026-12-22T16:00:00Z'), 'Asia/Shanghai')).toBe('2026-12-23')
    expect(serviceDayEnd(NOON, 'Asia/Shanghai')).toBe(Date.parse('2026-12-22T16:00:00Z'))
    expect(serviceDayEnd(Date.parse('2026-03-08T06:00:00Z'), 'America/New_York')).toBe(Date.parse('2026-03-09T04:00:00Z'))
    expect(serviceDayEnd(Date.parse('2026-11-01T05:00:00Z'), 'America/New_York')).toBe(Date.parse('2026-11-02T05:00:00Z'))
  })
})
