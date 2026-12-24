import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { PluginCheckin, PluginInfo } from '@antumi/protocol'
import { useWindow } from '../window-store'
import { receivePluginCheckins } from '../plugin-checkins'
import { shownPluginQuotas, usePluginQuotas } from '../plugin-quotas'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'
import { ignoreHeldKey, PluginCheckinRow } from './PluginCheckinRow'
import { UsageBar } from './UsageBar'
import { UsageSettings } from './UsageSettings'
import { testCore, TEST_HOST, renderToStaticMarkup } from '../test-host'

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  return { ...zustand, create: <T>() => (initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

const plugin: PluginInfo = {
  id: 'demo.plan', name: 'Gateway', version: '1.0.0', sources: [], pages: [], enabled: true, versions: ['1.0.0'], origin: { kind: 'local', path: '/p' }, problem: null,
  icon: { path: 'M1 1h8' }, quotas: [{ id: 'plan', title: '网关套餐' }], checkins: [{ id: 'daily', target: { quota: 'plan' } }]
}
const reading = { plugin: 'demo.plan', id: 'plan', identity: 'mark', usage: { status: 'ok' as const, windows: [], plan: null, error: null, updatedAt: Date.now(), wallet: { balance: '1240', hasCredits: true, unlimited: false } } }
const checkin = (changes: Partial<PluginCheckin> = {}): PluginCheckin => ({ plugin: 'demo.plan', id: 'daily', quota: 'plan', phase: 'available', identity: 'mark', revision: 'r1', dayEndsAt: Date.now() + 3_600_000, ...changes })
const row = (changes: Partial<PluginCheckin>, place: 'card' | 'settings', actions?: boolean) => {
  const [quota] = shownPluginQuotas([reading], [plugin])
  if (!quota) throw new Error('no quota')
  return renderToStaticMarkup(createElement(PluginCheckinRow, { quota, checkin: checkin(changes), place, actions }))
}

beforeEach(() => {
  testCore.setState({ ...testCore.getInitialState(), connection: 'connected', plugins: [plugin] }, true)
  useWindow.setState(useWindow.getInitialState(), true)
  usePreferences.setState({ ...DEFAULT_PREFERENCES }, true)
  usePluginQuotas.of(TEST_HOST).setState({ quotas: [reading] })
  receivePluginCheckins(TEST_HOST, [])
})

describe('a quota\'s check-in', () => {
  it('has nothing to press while its card is only hovered', () => {
    for (const phase of ['off', 'available', 'pending'] as const) expect(row({ phase }, 'card', false)).not.toContain('<button')
    expect(row({ streakDays: 6 }, 'card', false)).toContain('今天还没签到 · 连续 6 天')
    expect(row({}, 'card', true)).toMatch(/<button[^>]*>签到<\/button>/)
  })

  it('is turned off in the settings, and managed there from the card', () => {
    expect(row({}, 'card', true)).toContain('管理')
    expect(row({}, 'card', true)).not.toContain('停用签到')
    expect(row({}, 'settings')).toContain('停用签到')
    expect(row({ phase: 'off' }, 'settings')).not.toContain('停用签到')
    expect(row({ phase: 'off' }, 'settings')).toContain('启用签到')
  })

  it('shows what the plugin says as text', () => {
    expect(row({ phase: 'needs_action', message: '<b>Verify</b>' }, 'settings')).toContain('&lt;b&gt;Verify&lt;/b&gt;')
  })

  it('cannot be used without core', () => {
    testCore.setState({ connection: 'connecting' })
    expect(row({}, 'settings')).toMatch(/<button[^>]*disabled=""[^>]*>签到<\/button>/)
  })

  it('stands under its own quota in the settings, with the status bar hidden too, and takes no room in the bar', () => {
    expect(renderToStaticMarkup(createElement(UsageSettings))).not.toContain('plugin-checkin')
    receivePluginCheckins(TEST_HOST, [checkin(), checkin({ quota: 'other', id: 'other' })])
    usePreferences.setState({ showUsage: false })
    expect(renderToStaticMarkup(createElement(UsageSettings)).match(/class="plugin-checkin"/g)).toHaveLength(1)
    usePreferences.setState({ showUsage: true })
    expect(renderToStaticMarkup(createElement(UsageBar))).not.toContain('签到')
  })

  it('says when a balance may be another account\'s', () => {
    usePluginQuotas.of(TEST_HOST).setState({ quotas: [{ ...reading, usage: { ...reading.usage, status: 'error', error: 'account-unconfirmed' } }] })
    expect(renderToStaticMarkup(createElement(UsageBar))).toContain('还不能确认是不是同一个账号')
    expect(renderToStaticMarkup(createElement(UsageSettings))).toContain('还不能确认是不是同一个账号')
  })

  it('presses nothing for a key held down', () => {
    const press = (key: string, repeat: boolean) => { const preventDefault = vi.fn(); Reflect.apply(ignoreHeldKey, undefined, [{ key, repeat, preventDefault }]); return preventDefault.mock.calls.length }
    expect([press('Enter', true), press(' ', true), press('Enter', false), press(' ', false), press('Tab', true)]).toEqual([1, 1, 0, 0, 0])
  })
})
