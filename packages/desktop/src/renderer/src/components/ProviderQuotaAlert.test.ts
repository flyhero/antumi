import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { ModelProvider, QuotaAlert } from '@antumi/protocol'
import { clearProviderQuotaAlerts, dismissProviderQuotaAlert, providerAlertsStillRelevant, receiveQuotaAlert } from '../core-store'
import { useWindow } from '../window-store'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'
import { scheduleErrorToastDismiss } from './ErrorToast'
import { ProviderQuotaAlert, QUOTA_RESTORED_DURATION_MS } from './ProviderQuotaAlert'
import { TEST_HOST, testCore, renderToStaticMarkup } from '../test-host'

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

const providerAlert = (level: QuotaAlert['level'], window: 'key' | 'balance' = 'key', id = '11111111-1111-4111-8111-111111111111', site = 'site-1'): QuotaAlert => ({
  id,
  target: { kind: 'provider', id: site },
  subject: 'My New API',
  window,
  model: null,
  level,
  resetsAt: null
})

const agentAlert: QuotaAlert = {
  id: '22222222-2222-4222-8222-222222222222',
  target: { kind: 'agent', agent: 'codex', account: 'work' },
  subject: 'Codex · work',
  window: 'weekly',
  model: null,
  level: 'low',
  resetsAt: null
}

const provider = (newApiThreshold?: number, id = 'site-1'): ModelProvider => ({
  id,
  name: 'My New API',
  preset: 'custom',
  agents: ['claude'],
  defaultModel: 'claude-sonnet-4-5',
  smallModel: '',
  anthropic: null,
  openai: null,
  models: [{ id: 'claude-sonnet-4-5', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
  hasKey: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...(newApiThreshold !== undefined ? { newApiThreshold } : {})
})

const render = () => renderToStaticMarkup(createElement(ProviderQuotaAlert))

beforeEach(() => {
  testCore.setState({ ...testCore.getInitialState() }, true)
  useWindow.setState(useWindow.getInitialState(), true)
  usePreferences.setState({ ...DEFAULT_PREFERENCES, quotaAdvice: true }, true)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ProviderQuotaAlert', () => {
  it('renders low, exhausted, and restored New API provider alerts with matching level and role', () => {
    testCore.setState({ providerQuotaAlerts: [providerAlert('low', 'key')] })
    const lowHtml = render()
    expect(lowHtml).toContain('data-level="low"')
    expect(lowHtml).toContain('role="alert"')
    expect(lowHtml).toContain('My New API')
    expect(lowHtml).toContain('Key 余量 · 额度偏低')

    testCore.setState({ providerQuotaAlerts: [providerAlert('exhausted', 'balance')] })
    const exhaustedHtml = render()
    expect(exhaustedHtml).toContain('data-level="exhausted"')
    expect(exhaustedHtml).toContain('role="alert"')
    expect(exhaustedHtml).toContain('账户余额 · 额度耗尽')

    testCore.setState({ providerQuotaAlerts: [providerAlert('restored', 'key')] })
    const restoredHtml = render()
    expect(restoredHtml).toContain('data-level="restored"')
    expect(restoredHtml).toContain('role="status"')
    expect(restoredHtml).toContain('Key 余量 · 额度恢复')
  })

  it('hides when quota advice is off, when viewing model providers, or for agent alerts', () => {
    const low = providerAlert('low')
    testCore.setState({ providerQuotaAlerts: [low] })
    usePreferences.setState({ quotaAdvice: false })
    expect(render()).toBe('')

    usePreferences.setState({ quotaAdvice: true })
    useWindow.setState({ settingsOpen: true, settingsSection: 'model-providers' })
    expect(render()).toBe('')

    testCore.setState({ providerQuotaAlerts: [agentAlert] })
    useWindow.setState({ settingsOpen: false, settingsSection: null })
    expect(render()).toBe('')
  })

  it('tracks provider quota alerts independently from agent alerts and cleans up removed, disabled, or non-provider alerts', () => {
    const low = providerAlert('low')
    receiveQuotaAlert(TEST_HOST, low)
    expect(testCore.getState().quotaAlert).toBe(low)
    expect(testCore.getState().providerQuotaAlerts).toEqual([low])

    // An agent quota alert must not overwrite an unread provider alert.
    receiveQuotaAlert(TEST_HOST, agentAlert)
    expect(testCore.getState().quotaAlert).toBe(agentAlert)
    expect(testCore.getState().providerQuotaAlerts).toEqual([low])

    dismissProviderQuotaAlert(TEST_HOST, low.id)
    expect(testCore.getState().providerQuotaAlerts).toEqual([])
    expect(testCore.getState().quotaAlert).toBe(agentAlert)

    // While quota advice is off or while inspecting model providers, incoming alerts are not queued in-app.
    usePreferences.setState({ quotaAdvice: false })
    receiveQuotaAlert(TEST_HOST, providerAlert('exhausted'))
    expect(testCore.getState().providerQuotaAlerts).toEqual([])

    usePreferences.setState({ quotaAdvice: true })
    useWindow.setState({ settingsOpen: true, settingsSection: 'model-providers' })
    receiveQuotaAlert(TEST_HOST, providerAlert('exhausted'))
    expect(testCore.getState().providerQuotaAlerts).toEqual([])

    const other = providerAlert('exhausted', 'key', '33333333-3333-4333-8333-333333333333', 'site-2')
    const alerts = [low, other]
    expect(providerAlertsStillRelevant(alerts, [provider(100), provider(100, 'site-2')])).toBe(alerts)
    expect(providerAlertsStillRelevant(alerts, [provider(), provider(100, 'site-2')])).toEqual([other])
    expect(providerAlertsStillRelevant(alerts, [])).toEqual([])
    expect(providerAlertsStillRelevant([agentAlert], [provider(100)])).toEqual([])
  })

  it('lets a restored alert replace only the warning it ends', () => {
    const exhaustedKey = providerAlert('exhausted', 'key', '44444444-4444-4444-8444-444444444444')
    const lowOther = providerAlert('low', 'key', '55555555-5555-4555-8555-555555555555', 'site-2')
    receiveQuotaAlert(TEST_HOST, exhaustedKey)
    receiveQuotaAlert(TEST_HOST, lowOther)

    // Another provider recovering, or this provider's balance, leaves the key warning waiting.
    const restoredOther = providerAlert('restored', 'key', '66666666-6666-4666-8666-666666666666', 'site-2')
    const restoredBalance = providerAlert('restored', 'balance', '77777777-7777-4777-8777-777777777777')
    receiveQuotaAlert(TEST_HOST, restoredOther)
    receiveQuotaAlert(TEST_HOST, restoredBalance)
    expect(testCore.getState().providerQuotaAlerts).toEqual([exhaustedKey, restoredOther, restoredBalance])
    expect(render()).toContain('data-level="restored"')

    // Once the restored alerts clear themselves, the warning shows again.
    dismissProviderQuotaAlert(TEST_HOST, restoredBalance.id)
    dismissProviderQuotaAlert(TEST_HOST, restoredOther.id)
    expect(render()).toContain('data-level="exhausted"')

    const restoredKey = providerAlert('restored', 'key', '88888888-8888-4888-8888-888888888888')
    receiveQuotaAlert(TEST_HOST, restoredKey)
    expect(testCore.getState().providerQuotaAlerts).toEqual([restoredKey])

    receiveQuotaAlert(TEST_HOST, lowOther)
    clearProviderQuotaAlerts(TEST_HOST)
    expect(testCore.getState().providerQuotaAlerts).toEqual([])
  })

  it('pauses and resumes the restored alert auto-dismiss timer', () => {
    vi.useFakeTimers()
    const dismiss = vi.fn()
    const timer = scheduleErrorToastDismiss(dismiss, QUOTA_RESTORED_DURATION_MS)

    vi.advanceTimersByTime(2_000)
    timer.pause()
    vi.advanceTimersByTime(QUOTA_RESTORED_DURATION_MS)
    expect(dismiss).not.toHaveBeenCalled()

    timer.resume()
    vi.advanceTimersByTime(3_999)
    expect(dismiss).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(dismiss).toHaveBeenCalledOnce()
  })
})
