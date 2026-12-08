import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, type ModelProvider, type QuotaAlert, type RpcConnection } from '@antumi/protocol'
import { refreshModelProviderQuota, useCore } from '../core-store'
import { setLocale } from '../i18n'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'
import { canRefreshProviderQuota, draftOf, draftOfPreset, ModelProviderSettings, ProviderForm } from './ModelProviderSettings'

vi.hoisted(() => {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('window', { antumi: undefined, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})

vi.mock('zustand', async (original) => {
  const actual = await original<typeof import('zustand')>()
  return { ...actual, create: <T>() => (initializer: StateCreator<T>) => {
    const store = actual.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

function connect(features: string[]): void {
  const rpc: RpcConnection = { ...createRpcClient(() => {}), features, close() {}, closed: new Promise(() => {}) }
  useCore.setState({ ...useCore.getInitialState(), connection: 'connected', rpc }, true)
}

function makeRpc(features: readonly string[], onCall?: (frame: { id: number; method: string; params: unknown }, client: ReturnType<typeof createRpcClient>) => void): RpcConnection {
  let client!: ReturnType<typeof createRpcClient>
  client = createRpcClient((raw) => {
    const frame: unknown = JSON.parse(raw)
    if (onCall && typeof frame === 'object' && frame !== null && 'id' in frame && 'method' in frame && 'params' in frame && typeof frame.id === 'number' && typeof frame.method === 'string') {
      onCall({ id: frame.id, method: frame.method, params: frame.params }, client)
    }
  })
  return { ...client, features, close() {}, closed: Promise.resolve() }
}

const geminiProvider = (): ModelProvider => ({
  id: 'gemini-custom',
  name: 'Gemini',
  preset: 'custom',
  anthropic: null,
  openai: null,
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com' },
  models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'gemini-2.5-pro',
  smallModel: 'gemini-2.5-pro',
  agents: ['antigravity'],
  headers: {},
  smallJobs: 'provider',
  hasKey: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1
})

const customProvider = (changes: Partial<ModelProvider> = {}): ModelProvider => ({
  id: 'custom-1',
  name: 'My New API',
  preset: 'custom',
  anthropic: { baseUrl: 'https://relay.example.com/anthropic', auth: 'auth_token', env: {} },
  openai: null,
  models: [{ id: 'claude-sonnet-4-5', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'claude-sonnet-4-5',
  smallModel: 'claude-sonnet-4-5',
  agents: ['claude'],
  hasKey: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  newApiThreshold: 50_000,
  newApiQuota: { status: 'ok', key: 12_000, balance: 80_000 },
  ...changes
})

const presetProvider = (changes: Partial<ModelProvider> = {}): ModelProvider => ({
  ...customProvider(),
  id: 'zhipu-1',
  name: '智谱 GLM',
  preset: 'zhipu-glm-coding',
  newApiThreshold: undefined,
  newApiQuota: undefined,
  ...changes
})

const renderSettings = () => renderToStaticMarkup(createElement(ModelProviderSettings))

beforeEach(() => {
  setLocale('zh-CN')
  usePreferences.setState(DEFAULT_PREFERENCES, true)
})

describe('ModelProviderSettings Gemini support', () => {
  it('enables fetching models and saving for a Gemini-only custom provider when core supports it', () => {
    connect(['model-providers', 'model-provider-models', 'model-provider-gemini'])
    const html = renderToStaticMarkup(createElement(ProviderForm, { initial: draftOf(geminiProvider()), onDone() {} }))
    expect(html).toContain('Gemini API 地址')
    expect(html).toContain('placeholder="https://generativelanguage.googleapis.com"')
    expect(html).toContain('x-goog-api-key')
    expect(html).toContain('Authorization: Bearer')
    expect(html).toContain('跟随全局代理')
    expect(html).toContain('直连（绕过代理）')
    expect(html).toContain('可能无法切换：gemini-2.5-pro')
    expect(html).toContain('<button type="button" class="link-button">从接口获取模型</button>')
    expect(html).toContain('<input type="checkbox" checked=""/>Antigravity')
    expect(html).toContain('<button type="submit" class="button primary">保存并测试</button>')
  })

  it('omits the non-builtin Antigravity model hint when all models are built-in agy IDs', () => {
    connect(['model-providers', 'model-provider-models', 'model-provider-gemini'])
    const html = renderToStaticMarkup(createElement(ProviderForm, {
      initial: draftOf({
        ...geminiProvider(),
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', contextWindow: null, maxOutput: null, efforts: [] }],
        defaultModel: 'gemini-4-neon',
        smallModel: 'gemini-4-neon'
      }),
      onDone() {}
    }))
    expect(html).not.toContain('可能无法切换')
  })

  it('hides the Gemini endpoint input when connected to an older core without model-provider-gemini', () => {
    connect(['model-providers', 'model-provider-models'])
    const html = renderToStaticMarkup(createElement(ProviderForm, { initial: draftOfPreset('custom'), onDone() {} }))
    expect(html).not.toContain('Gemini API 地址')
    expect(html).toContain('Cursor、Antigravity、Kimi Code')
    expect(html).toContain('用不了这个服务商的接口')
  })
})

describe('ModelProviderSettings quota refresh', () => {
  beforeEach(() => {
    useCore.setState({ ...useCore.getInitialState(), connection: 'connected', rpc: makeRpc(['new-api-quota', 'new-api-quota-refresh']) }, true)
  })

  it('allows manual refresh only for monitored custom providers when core supports it', () => {
    expect(canRefreshProviderQuota({ preset: 'custom', newApiThreshold: 50_000 }, true)).toBe(true)
    expect(canRefreshProviderQuota({ preset: 'custom', newApiThreshold: 0 }, true)).toBe(true)
    expect(canRefreshProviderQuota({ preset: 'custom', newApiThreshold: null }, true)).toBe(false)
    expect(canRefreshProviderQuota({ preset: 'custom', newApiThreshold: undefined }, true)).toBe(false)
    expect(canRefreshProviderQuota({ preset: 'zhipu-glm-coding', newApiThreshold: 50_000 }, true)).toBe(false)
    expect(canRefreshProviderQuota({ preset: 'custom', newApiThreshold: 50_000 }, false)).toBe(false)
  })

  it('shows the refresh button only on monitored custom providers and hides it on older cores', () => {
    const monitored = customProvider()
    const unmonitored = customProvider({ id: 'custom-2', name: 'Plain Relay', newApiThreshold: null, newApiQuota: undefined })
    const presetWithThreshold = presetProvider({ newApiThreshold: 50_000 })
    useCore.setState({ modelProviders: [monitored, unmonitored, presetWithThreshold] })

    const zh = renderSettings()
    expect(zh.match(/provider-quota-refresh/g)).toHaveLength(1)
    expect(zh).toContain('刷新额度')
    expect(zh).toContain('aria-label="刷新 My New API 的 New API 额度"')
    expect(zh).toContain('title="立即刷新 New API 额度"')
    expect(zh).not.toContain('data-loading=')
    expect(zh).not.toContain('aria-busy=')

    setLocale('en')
    const en = renderSettings()
    expect(en).toContain('Refresh quota')
    expect(en).toContain('aria-label="Refresh New API quota for My New API"')
    expect(en).toContain('title="Refresh New API quota now"')

    // Older core without new-api-quota-refresh hides the button completely.
    useCore.setState({ rpc: makeRpc(['new-api-quota']) })
    expect(renderSettings()).not.toContain('provider-quota-refresh')
  })

  it('disables the refresh button when a monitored custom provider has no API key', () => {
    useCore.setState({ modelProviders: [customProvider({ hasKey: false, newApiQuota: { status: 'no-key' } })] })
    const html = renderSettings()
    expect(html).toContain('class="button provider-quota-refresh"')
    expect(html).toMatch(/<button[^>]*provider-quota-refresh[^>]*disabled=""/)
  })

  it('deduplicates concurrent clicks, renders loading accessibility state, and updates store on completion', async () => {
    const provider = customProvider({ newApiQuota: { status: 'ok', key: 5_000, balance: 10_000 } })
    const refreshed = customProvider({ newApiQuota: { status: 'ok', key: 120_000, balance: 200_000 } })
    const calls: number[] = []
    let finish!: () => void
    const rpc = makeRpc(['new-api-quota', 'new-api-quota-refresh'], (frame, client) => {
      if (frame.method !== 'modelProviders.refreshQuota') return
      calls.push(frame.id)
      finish = () => client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: refreshed }))
    })
    useCore.setState({ rpc, modelProviders: [provider] })

    const first = refreshModelProviderQuota(provider.id)
    const duplicate = refreshModelProviderQuota(provider.id)
    expect(calls).toHaveLength(1)
    expect(useCore.getState().refreshingProviderQuotas).toEqual([provider.id])

    const loadingZh = renderSettings()
    expect(loadingZh).toContain('data-loading="true"')
    expect(loadingZh).toContain('aria-busy="true"')
    expect(loadingZh).toContain('aria-label="正在刷新 My New API 的 New API 额度"')
    expect(loadingZh).toContain('刷新中…')
    expect(loadingZh).toMatch(/<button[^>]*provider-quota-refresh[^>]*disabled=""/)

    setLocale('en')
    const loadingEn = renderSettings()
    expect(loadingEn).toContain('aria-label="Refreshing New API quota for My New API"')
    expect(loadingEn).toContain('Refreshing…')

    finish()
    expect(await first).toEqual(refreshed)
    expect(await duplicate).toEqual(refreshed)
    expect(useCore.getState().refreshingProviderQuotas).toEqual([])
    expect(useCore.getState().modelProviders[0]?.newApiQuota).toEqual(refreshed.newApiQuota)

    const settled = renderSettings()
    expect(settled).toContain('120,000')
    expect(settled).not.toContain('data-loading=')
    expect(settled).not.toContain('aria-busy=')
  })

  it('avoids redundant state updates, preserves newer revisions and removals, and surfaces errors without getting stuck', async () => {
    const provider = customProvider({ revision: 1 })
    const alert: QuotaAlert = {
      id: '11111111-1111-4111-8111-111111111111',
      target: { kind: 'provider', id: provider.id },
      subject: provider.name,
      window: 'key',
      model: null,
      level: 'low',
      resetsAt: null
    }

    // 1. Unchanged reading keeps modelProviders array reference intact.
    useCore.setState({
      rpc: makeRpc(['new-api-quota-refresh'], (frame, client) => {
        client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: provider }))
      }),
      modelProviders: [provider],
      providerQuotaAlerts: [alert]
    })
    const before = useCore.getState().modelProviders
    await refreshModelProviderQuota(provider.id)
    expect(useCore.getState().modelProviders).toBe(before)

    // 2. When updated provider disables monitoring, stale provider quota alerts are pruned.
    const unmonitored = customProvider({ revision: 1, newApiThreshold: null, newApiQuota: undefined })
    useCore.setState({
      rpc: makeRpc(['new-api-quota-refresh'], (frame, client) => {
        client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: unmonitored }))
      }),
      modelProviders: [provider],
      providerQuotaAlerts: [alert]
    })
    await refreshModelProviderQuota(provider.id)
    expect(useCore.getState().providerQuotaAlerts).toEqual([])

    // 3. Newer revision in store is never overwritten by a stale refresh response.
    let finishStale!: () => void
    useCore.setState({
      rpc: makeRpc(['new-api-quota-refresh'], (frame, client) => {
        finishStale = () => client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { ...provider, newApiQuota: { status: 'ok', key: 999, balance: null } } }))
      }),
      modelProviders: [provider]
    })
    const staleRefresh = refreshModelProviderQuota(provider.id)
    const edited = customProvider({ revision: 2, name: 'Edited', newApiQuota: { status: 'ok', key: 50_000, balance: null } })
    useCore.setState({ modelProviders: [edited] })
    finishStale()
    await staleRefresh
    expect(useCore.getState().modelProviders).toEqual([edited])

    // 4. Removed provider is never written back.
    let finishRemoved!: () => void
    useCore.setState({
      rpc: makeRpc(['new-api-quota-refresh'], (frame, client) => {
        finishRemoved = () => client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: edited }))
      }),
      modelProviders: [edited]
    })
    const removedRefresh = refreshModelProviderQuota(edited.id)
    useCore.setState({ modelProviders: [] })
    finishRemoved()
    await removedRefresh
    expect(useCore.getState().modelProviders).toEqual([])

    // 5. RPC rejection surfaces an error message and clears loading so retry remains possible.
    useCore.setState({
      rpc: makeRpc(['new-api-quota-refresh'], (frame, client) => {
        client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: '没有这个服务商', data: { reason: 'model-provider-unknown' } } }))
      }),
      modelProviders: [provider],
      error: null
    })
    expect(await refreshModelProviderQuota(provider.id)).toBeNull()
    expect(useCore.getState().error).toBe('没有这个服务商')
    expect(useCore.getState().refreshingProviderQuotas).toEqual([])
  })
})
