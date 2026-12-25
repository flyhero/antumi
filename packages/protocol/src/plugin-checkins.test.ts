import { describe, expect, it } from 'vitest'
import { PluginInfo, PluginManifest } from './plugin'
import { enginesStartAt } from './plugin-engines'
import { PLUGIN_CHECKINS_SINCE, PluginCheckinInspection, PluginCheckinReceipt, PluginCheckins } from './plugin-checkins'
import { PluginQuotaReading } from './plugin-quotas'
import { CORE_FEATURES, MOBILE_METHODS, MOBILE_NOTIFICATIONS, PluginQuotas } from './index'

const checkinEnginesReady = (range: string) => enginesStartAt(range, PLUGIN_CHECKINS_SINCE)
const checkin = { id: 'daily', target: { quota: 'plan' }, timeZone: 'Asia/Shanghai' }
const manifest = (checkins: unknown[], antumi = `>=${PLUGIN_CHECKINS_SINCE} <1.0.0`) => ({
  id: 'demo.plan', version: '1.0.0', engines: { antumi }, entry: { runtime: 'node', main: 'main.mjs' },
  contributes: { quotas: [{ id: 'plan', title: 'Plan' }, { id: 'extra', title: 'Extra' }], checkins }
})
const problems = (value: unknown) => {
  const result = PluginManifest.safeParse(value)
  return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
}

describe('a plugin\'s check-ins in its manifest', () => {
  it('are each for a quota of the same plugin, one per quota', () => {
    const extra = { ...checkin, id: 'extra', target: { quota: 'extra' } }
    expect(PluginManifest.parse(manifest([checkin, extra])).contributes.checkins).toEqual([checkin, extra])
    expect(problems(manifest([{ ...checkin, target: { quota: 'other' } }]))).toEqual([expect.stringContaining('undeclared quota other')])
    expect(problems(manifest([checkin, { ...checkin, id: 'again' }]))).toHaveLength(1)
    expect(problems(manifest([checkin, { ...extra, id: 'daily' }]))).toHaveLength(1)
  })

  it('refuse what this version does not know, rather than leaving it out', () => {
    for (const changes of [{ mode: 'automatic' }, { target: { agent: 'codex' } }, { target: { quota: 'plan', agent: 'codex' } }, { timeZone: 'Mars/Base' }, { timeZone: '+08:00' }, { timeZone: undefined }]) {
      expect(problems(manifest([{ ...checkin, ...changes }]))).not.toEqual([])
    }
  })

  it('need a range no Antumi before them fits', () => {
    for (const range of [`>=${PLUGIN_CHECKINS_SINCE}`, '>=0.23.4-beta.10', '>=0.23.4 <1.0.0', '<1.0.0 >=0.24.0', '>=0.24.0 <0.25.0 || >=1.0.0']) expect([range, checkinEnginesReady(range)]).toEqual([range, true])
    for (const range of ['*', '>=0.23.4-beta.2', '>=0.23.4-alpha.9', '>=0.9.0', '^0.23.4', '~0.23.4', '0.24.0 - 1.0.0', '<1.0.0', '>=0.24.0 || *', '>0.24.0', '']) expect([range, checkinEnginesReady(range)]).toEqual([range, false])
    expect(problems(manifest([checkin], '>=0.20.0'))).toEqual([expect.stringMatching(/^engines\.antumi: .*check-ins/)])
    expect(problems(manifest([], '>=0.20.0'))).toEqual([])
  })

  it('are listed without what a client cannot read', () => {
    const base = { id: 'demo.plan', version: '1.0.0', enabled: true, sources: [], versions: ['1.0.0'], origin: { kind: 'bundled' }, problem: null }
    expect(PluginInfo.parse({ ...base, checkins: [checkin, { id: 'later', target: { agent: 'x' } }] }).checkins).toEqual([{ id: 'daily', target: { quota: 'plan' } }])
  })
})

describe('what a plugin says of a check-in', () => {
  it('names the account when it can be claimed or is done', () => {
    for (const state of ['available', 'done']) {
      expect(PluginCheckinInspection.safeParse({ state }).success).toBe(false)
      expect(PluginCheckinInspection.safeParse({ state, subject: 'user-1', serviceDay: '2026-02-28', streakDays: 3 }).success).toBe(true)
    }
    for (const state of ['inactive', 'ineligible', 'needs_action', 'unknown']) expect(PluginCheckinInspection.safeParse({ state }).success).toBe(true)
  })

  it('has no other states, impossible days or rewards without a unit', () => {
    expect(PluginCheckinInspection.safeParse({ state: 'claimed', subject: 'user-1' }).success).toBe(false)
    expect(PluginCheckinInspection.safeParse({ state: 'unknown', serviceDay: '2026-02-30' }).success).toBe(false)
    expect(PluginCheckinReceipt.safeParse({ state: 'claimed', reward: { amount: 200, unit: 'pts' } }).success).toBe(true)
    expect(PluginCheckinReceipt.safeParse({ state: 'claimed', reward: { amount: 200 } }).success).toBe(false)
    expect(PluginCheckinReceipt.safeParse({ state: 'available' }).success).toBe(false)
  })

  it('takes no address or constant for an account', () => {
    const wallet = { balance: '1' }
    expect(PluginQuotaReading.safeParse({ wallet, subject: 'org_1/user-2' }).success).toBe(true)
    for (const subject of ['someone@example.com', 'default', 'two words', '']) expect([subject, PluginQuotaReading.safeParse({ wallet, subject }).success]).toEqual([subject, false])
  })
})

it('goes to clients one by one, and never to a phone', () => {
  const shown = { plugin: 'demo.plan', id: 'daily', quota: 'plan', phase: 'available', revision: 'r', dayEndsAt: 1 }
  expect(PluginCheckins.parse({ checkins: [{ ...shown, problem: 'later', changed: 'later' }, { ...shown, phase: 'later' }] }).checkins).toEqual([shown])
  const usage = { status: 'ok', windows: [], plan: null, error: null, updatedAt: 1 }
  expect(PluginQuotas.parse({ quotas: [{ plugin: 'demo.plan', id: 'plan', usage, identity: 'mark' }] }).quotas[0]?.identity).toBe('mark')
  expect(CORE_FEATURES).toContain('plugin-checkins')
  for (const method of ['plugins.checkins', 'plugins.setCheckin', 'plugins.inspectCheckin', 'plugins.claimCheckin']) expect(Object.keys(MOBILE_METHODS)).not.toContain(method)
  expect(MOBILE_NOTIFICATIONS.has('plugins.checkinsChanged')).toBe(false)
})
