import { describe, expect, it } from 'vitest'
import { PluginInfo, PluginManifest } from './plugin'
import { PluginQuotaReading } from './plugin-quotas'
import { CORE_FEATURES, MOBILE_METHODS, MOBILE_NOTIFICATIONS } from './index'
import { PluginQuotas } from './usage'

const manifest = { id: 'demo.plan', version: '1.0.0', engines: { antumi: '*' }, entry: { runtime: 'node', main: 'main.mjs' } }
const problems = (schema: typeof PluginManifest | typeof PluginQuotaReading, value: unknown) => {
  const result = schema.safeParse(value)
  return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
}

describe('a plugin\'s quotas in its manifest', () => {
  const quota = { id: 'plan', title: '网关套餐', translations: { en: { title: 'Gateway plan' } } }

  it('takes up to four on a plugin with code, asking for no access', () => {
    expect(PluginManifest.parse({ ...manifest, contributes: { quotas: [quota] } }).contributes.quotas).toEqual([quota])
    expect(problems(PluginManifest, { ...manifest, entry: undefined, contributes: { quotas: [quota] } })).toEqual([expect.stringContaining('need an entry')])
    expect(problems(PluginManifest, { ...manifest, contributes: { quotas: [quota, quota] } })).toHaveLength(1)
    expect(problems(PluginManifest, { ...manifest, contributes: { quotas: Array.from({ length: 5 }, (_, n) => ({ id: `q${n}`, title: 'Q' })) } })).toHaveLength(1)
    expect(problems(PluginManifest, { ...manifest, contributes: { quotas: [{ id: 'Bad Id', title: 'Q' }] } })).toHaveLength(1)
  })

  it('is listed without what a client cannot read, rather than losing the plugin', () => {
    const base = { id: 'demo.plan', version: '1.0.0', enabled: true, sources: [], versions: ['1.0.0'], origin: { kind: 'bundled' }, problem: null }
    expect(PluginInfo.parse({ ...base, quotas: [quota, { id: 'Bad Id', title: 'x' }, { id: 'later', title: 'Later', icon: { shape: 'new' } }] }).quotas).toEqual([quota, { id: 'later', title: 'Later' }])
  })
})

describe('a quota reading', () => {
  const window = { windowMinutes: 300, usedPercent: 12.5, resetsAt: 1_800_000_000_000 }

  it('has windows, a balance or both, never neither', () => {
    expect(problems(PluginQuotaReading, { plan: 'Pro', windows: [window, { ...window, model: 'large' }, { ...window, windowMinutes: 90, resetsAt: null }], wallet: { balance: '$3.20' } })).toEqual([])
    expect(problems(PluginQuotaReading, { wallet: { balance: '0' } })).toEqual([])
    for (const empty of [{}, { windows: [] }, { plan: 'Pro', windows: [], wallet: null }]) expect(problems(PluginQuotaReading, empty)).toEqual([': A reading has at least one window or a wallet'])
    expect(problems(PluginQuotaReading, { wallet: { balance: '  ' } })).toHaveLength(1)
  })

  it('refuses a reset in seconds, a percentage out of range and the same window twice, saying which', () => {
    expect(problems(PluginQuotaReading, { windows: [{ ...window, resetsAt: 1_800_000_000 }] })).toEqual([expect.stringMatching(/^windows\.0\.resetsAt: .*milliseconds/)])
    expect(problems(PluginQuotaReading, { windows: [{ ...window, usedPercent: 101 }] })).toHaveLength(1)
    expect(problems(PluginQuotaReading, { windows: [{ ...window, windowMinutes: 0 }] })).toHaveLength(1)
    expect(problems(PluginQuotaReading, { windows: [window, { ...window, model: null }] })).toEqual([expect.stringContaining('windows.1: Two windows')])
  })

  it('tells windows of one length apart by what they are called', () => {
    const pack = { ...window, label: '加量包' }
    expect(problems(PluginQuotaReading, { windows: [window, pack, { ...pack, model: 'large' }, { ...window, label: '赠送包' }] })).toEqual([])
    expect(problems(PluginQuotaReading, { windows: [pack, { ...pack, label: ' 加量包 ' }] })).toEqual([expect.stringContaining('windows.1: Two windows')])
    for (const label of [' ', 'x'.repeat(25)]) expect(problems(PluginQuotaReading, { windows: [{ ...window, label }] })).toHaveLength(1)
  })

  it('takes any time to the next read above zero', () => {
    const at = (nextReadMinutes: unknown) => problems(PluginQuotaReading, { windows: [window], nextReadMinutes })
    for (const minutes of [undefined, null, 0.5, 5, 100_000]) expect(at(minutes)).toEqual([])
    for (const minutes of [0, -5, Number.NaN, '5']) expect(at(minutes)).toHaveLength(1)
  })
})

it('goes to clients one by one, and never to a phone', () => {
  const usage = { status: 'ok', windows: [], plan: null, error: null, updatedAt: 1 }
  expect(PluginQuotas.parse({ quotas: [{ plugin: 'demo.plan', id: 'plan', usage }, { plugin: 'demo.plan', id: 'next', usage: { ...usage, status: 'later' } }] }).quotas.map(({ id }) => id)).toEqual(['plan'])
  expect(CORE_FEATURES).toContain('plugin-quotas')
  expect(Object.keys(MOBILE_METHODS)).not.toContain('plugins.quotas')
  expect(MOBILE_NOTIFICATIONS.has('plugins.quotasChanged')).toBe(false)
})
