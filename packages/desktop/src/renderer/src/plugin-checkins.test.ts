import { describe, expect, it } from 'vitest'
import type { PluginCheckin } from '@antumi/protocol'
import { checkinLook, checkinOn } from './plugin-checkins'
import { runKind, runName } from './plugin-runs-view'

const NOW = 1_800_000_000_000
const checkin = (changes: Partial<PluginCheckin> = {}): PluginCheckin => ({ plugin: 'demo.plan', id: 'daily', quota: 'plan', phase: 'available', identity: 'mark', revision: 'r1', dayEndsAt: NOW + 60_000, ...changes })
const look = (changes: Partial<PluginCheckin> = {}, identity: string | undefined = 'mark', now = NOW) => checkinLook(checkin(changes), identity, now)

describe('what a check-in says and offers', () => {
  it('offers a claim only where core says it is there for the taking', () => {
    const phases = ['off', 'changed', 'identity', 'unchecked', 'available', 'done', 'inactive', 'ineligible', 'needs_action', 'unknown', 'pending', 'failed'] as const
    expect(Object.fromEntries(phases.map((phase) => [phase, look({ phase }).action]))).toEqual({
      off: 'enable', changed: 'enable', identity: undefined, unchecked: 'inspect', available: 'claim', done: undefined,
      inactive: 'inspect', ineligible: 'inspect', needs_action: 'inspect', unknown: 'inspect', pending: 'inspect', failed: 'inspect'
    })
    for (const problem of ['day-end', 'records', 'clock'] as const) expect(look({ problem }).action).toBeUndefined()
    // Never sent, so it may be sent again.
    expect(look({ problem: 'request-failed' })).toMatchObject({ action: 'claim', tone: 'problem' })
  })

  it('offers nothing beside another account\'s balance, turning it on included', () => {
    for (const phase of ['available', 'off', 'changed', 'pending'] as const) {
      expect(look({ phase }, 'other').action).toBeUndefined()
      expect(checkinLook(checkin({ phase }), undefined, NOW).action).toBeUndefined()
      expect(checkinLook(checkin({ phase, identity: undefined }), undefined, NOW).action).toBeUndefined()
    }
    expect(look({ phase: 'done', streakDays: 7, message: 'Hello' }, 'other')).toEqual({ status: '还不能确认是哪个账号，请先刷新额度', tone: 'problem', facts: [] })
  })

  it('drops what it knew of a day that has ended, and keeps the consent', () => {
    expect(look({ phase: 'done', streakDays: 7, message: 'Hello' }, 'mark', NOW + 60_000)).toEqual({ status: '今天还没查询', action: 'inspect', facts: [] })
    expect(look({ phase: 'available' }, 'mark', NOW + 60_000).action).toBe('inspect')
    expect(look({ phase: 'off' }, 'mark', NOW + 60_000).action).toBe('enable')
  })

  it('says the days in a row, and a reward only where there is one', () => {
    expect(look({ phase: 'done', streakDays: 7 })).toEqual({ status: '已签到', tone: 'done', facts: ['连续 7 天'] })
    expect(look({ phase: 'done', reward: { amount: 1200, unit: '积分' } }).facts).toEqual(['+1,200 积分'])
  })

  it('says a claim is unconfirmed rather than that the lookup after it failed', () => {
    expect(look({ phase: 'pending', problem: 'request-failed' }).status).toBe('已提交，结果待确认')
    expect(look({ phase: 'unknown', problem: 'request-failed' }).status).toBe('查询失败，原因见插件的运行记录')
  })

  it('offers nothing while a call is under way', () => {
    expect(look({ busy: 'claim' })).toEqual({ status: '正在签到…', facts: [] })
    expect(look({ phase: 'pending', busy: 'inspect' })).toEqual({ status: '正在查询…', facts: [] })
  })

  it('counts as on from the consent, whatever the day', () => {
    expect(checkinOn(checkin({ phase: 'off' }))).toBe(false)
    expect(checkinOn(checkin({ phase: 'changed' }))).toBe(false)
    expect(checkinOn(checkin({ phase: 'identity' }))).toBe(true)
  })
})

it('names a check-in\'s runs after its quota', () => {
  const plugin = { sources: [], quotas: [{ id: 'plan', title: '网关套餐' }], checkins: [{ id: 'daily', target: { quota: 'plan' } }] }
  for (const [kind, text] of [['checkinInspect', '查询签到'], ['checkinClaim', '提交签到']] as const) {
    expect(runKind({ kind })).toBe(text)
    expect(runName({ kind, name: 'daily' }, plugin)).toBe('网关套餐')
    expect(runName({ kind, name: 'gone' }, plugin)).toBe('gone')
  }
  expect(runName({ kind: 'quota', name: 'plan' }, plugin)).toBe('网关套餐')
})
