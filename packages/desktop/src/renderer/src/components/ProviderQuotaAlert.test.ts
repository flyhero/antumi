import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { ModelProvider, QuotaAlert } from '@antumi/protocol'
import { dismissProviderQuotaAlert, providerAlertStillRelevant, receiveQuotaAlert, useCore } from '../core-store'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'
import { scheduleErrorToastDismiss } from './ErrorToast'
import { ProviderQuotaAlert, QUOTA_RESTORED_DURATION_MS } from './ProviderQuotaAlert'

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

const providerAlert = (level: QuotaAlert['level'], window: 'key' | 'balance' = 'key', id = '11111111-1111-4111-8111-111111111111'): QuotaAlert => ({
  id,
  target: { kind: 'provider', id: 'site-1' },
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

const provider = (newApiThreshold?: number): ModelProvider => ({
  id: 'site-1',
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
  useCore.setState({ ...useCore.getInitialState() }, true)
  usePreferences.setState({ ...DEFAULT_PREFERENCES, quotaAdvice: true }, true)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ProviderQuotaAlert', () => {
  it('renders low, exhausted, and restored New API provider alerts with matching level and role', () => {
    useCore.setState({ providerQuotaAlert: providerAlert('low', 'key') })
    const lowHtml = render()
    expect(lowHtml).toContain('data-level="low"')
    expect(lowHtml).toContain('role="alert"')
    expect(lowHtml).toContain('My New API')
    expect(lowHtml).toContain('Key 余量 · 额度偏低')

    useCore.setState({ providerQuotaAlert: providerAlert('exhausted', 'balance') })
    const exhaustedHtml = render()
    expect(exhaustedHtml).toContain('data-level="exhausted"')
    expect(exhaustedHtml).toContain('role="alert"')
    expect(exhaustedHtml).toContain('账户余额 · 额度耗尽')

    useCore.setState({ providerQuotaAlert: providerAlert('restored', 'key') })
    const restoredHtml = render()
    expect(restoredHtml).toContain('data-level="restored"')
    expect(restoredHtml).toContain('role="status"')
    expect(restoredHtml).toContain('Key 余量 · 额度恢复')
  })

  it('hides when quota advice is off, when viewing model providers, or for agent alerts', () => {
    const low = providerAlert('low')
    useCore.setState({ providerQuotaAlert: low })
    usePreferences.setState({ quotaAdvice: false })
    expect(render()).toBe('')

    usePreferences.setState({ quotaAdvice: true })
    useCore.setState({ settingsOpen: true, settingsSection: 'model-providers' })
    expect(render()).toBe('')

    useCore.setState({ settingsOpen: false, settingsSection: null, providerQuotaAlert: agentAlert })
    expect(render()).toBe('')
  })

  it('tracks provider quota alerts independently from agent alerts and cleans up removed, disabled, or non-provider alerts', () => {
    const low = providerAlert('low')
    receiveQuotaAlert(low)
    expect(useCore.getState().quotaAlert).toBe(low)
    expect(useCore.getState().providerQuotaAlert).toBe(low)

    // An agent quota alert must not overwrite an unread provider alert.
    receiveQuotaAlert(agentAlert)
    expect(useCore.getState().quotaAlert).toBe(agentAlert)
    expect(useCore.getState().providerQuotaAlert).toBe(low)

    dismissProviderQuotaAlert()
    expect(useCore.getState().providerQuotaAlert).toBeNull()
    expect(useCore.getState().quotaAlert).toBe(agentAlert)

    // While quota advice is off or while inspecting model providers, incoming alerts are not queued in-app.
    usePreferences.setState({ quotaAdvice: false })
    receiveQuotaAlert(providerAlert('exhausted'))
    expect(useCore.getState().providerQuotaAlert).toBeNull()

    usePreferences.setState({ quotaAdvice: true })
    useCore.setState({ settingsOpen: true, settingsSection: 'model-providers' })
    receiveQuotaAlert(providerAlert('exhausted'))
    expect(useCore.getState().providerQuotaAlert).toBeNull()

    expect(providerAlertStillRelevant(low, [provider(100)])).toBe(low)
    expect(providerAlertStillRelevant(low, [provider()])).toBeNull()
    expect(providerAlertStillRelevant(low, [])).toBeNull()
    expect(providerAlertStillRelevant(agentAlert, [provider(100)])).toBeNull()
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
