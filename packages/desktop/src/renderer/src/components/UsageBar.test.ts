import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { AgentKind, AgentUsage, ModelProvider, PluginInfo, ProviderPlanUsage } from '@antumi/protocol'
import { useCore } from '../core-store'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'
import { usePluginQuotas } from '../plugin-quotas'
import { UsageBar } from './UsageBar'
import { UsageSettings } from './UsageSettings'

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

const session = { kind: 'session' as const, model: null, usedPercent: 10, windowMinutes: 300, resetsAt: null }
const reading = (agent: AgentKind, status: AgentUsage['status'] = 'ok'): AgentUsage => ({ agent, status, plan: null, error: null, updatedAt: Date.now(), resetCredits: null, windows: status === 'ok' ? [session] : [] })
const walletOnly = (agent: AgentKind): AgentUsage => ({ ...reading(agent), windows: [], wallet: { balance: '12.5', hasCredits: true, unlimited: false }, subscription: { status: 'none', remainingPercent: null, endsAt: null } })
const render = () => renderToStaticMarkup(createElement(UsageBar))
const provider = (planUsage?: ProviderPlanUsage): ModelProvider => ({
  id: 'minimax-cn-1', name: 'MiniMax 套餐', preset: 'minimax-cn', anthropic: null, openai: null,
  models: [{ id: 'm', label: null, contextWindow: null, maxOutput: null, efforts: [] }], defaultModel: 'm', smallModel: 'm', agents: [],
  hasKey: true, revision: 1, createdAt: 0, updatedAt: 0, ...(planUsage ? { planUsage } : {})
})
const plan = (changes: Partial<ProviderPlanUsage> = {}): ProviderPlanUsage => ({ status: 'ok', windows: [{ ...session, usedPercent: 35 }], plan: 'Plus', error: null, updatedAt: Date.now(), ...changes })

const plugin: PluginInfo = {
  id: 'demo.gateway', name: 'Gateway', version: '1.0.0', sources: [], pages: [], enabled: true, versions: ['1.0.0'], origin: { kind: 'local', path: '/p' }, problem: null,
  icon: { path: 'M1 1h8' }, quotas: [{ id: 'plan', title: '网关套餐' }, { id: 'extra', title: '加油包', icon: { path: 'M2 2h9' } }]
}

beforeEach(() => {
  usePluginQuotas.setState({ quotas: [] })
  useCore.setState({ ...useCore.getInitialState(), usage: { claude: reading('claude'), codex: reading('codex') } }, true)
  usePreferences.setState({ ...DEFAULT_PREFERENCES, quotaAdvice: false }, true)
})

describe('status bar usage visibility', () => {
  it('leaves out an agent turned off, in the bar and in settings', () => {
    useCore.setState({ connection: 'connected', usage: { claude: reading('claude'), codex: reading('codex') } })
    usePreferences.setState({ ...DEFAULT_PREFERENCES, disabledAgents: ['codex'] })
    expect(render().match(/class="usage-segment"/g)).toHaveLength(1)
    const settings = renderToStaticMarkup(createElement(UsageSettings))
    expect(settings).toContain('Claude Code')
    expect(settings).not.toContain('Codex')
    usePreferences.setState({ ...DEFAULT_PREFERENCES, disabledAgents: ['claude', 'codex'] })
    expect(render()).toBe('')
  })

  it('shows every reported Agent by default and hides only the selected one', () => {
    expect(render()).toContain('aria-label="Claude Code"')
    expect(render()).toContain('aria-label="Codex"')
    const usage = useCore.getState().usage
    usePreferences.setState({ hiddenUsageAgents: ['claude'] })
    expect(render()).not.toContain('Claude Code')
    expect(render()).toContain('aria-label="Codex"')
    expect(useCore.getState().usage).toBe(usage)
  })

  it('renders nothing when every reported Agent is hidden, without a sign-in warning', () => {
    usePreferences.setState({ hiddenUsageAgents: ['claude', 'codex'] })
    expect(render()).toBe('')
  })

  it('keeps individual choices when the main switch is turned off and back on', () => {
    usePreferences.setState({ showUsage: false, hiddenUsageAgents: ['claude'] })
    expect(render()).toBe('')
    usePreferences.setState({ showUsage: true })
    expect(render()).not.toContain('Claude Code')
    expect(render()).toContain('aria-label="Codex"')
  })

  it('only names visible Agents in a sign-in hint', () => {
    useCore.setState({ usage: { claude: reading('claude', 'signed-out'), codex: reading('codex', 'signed-out') } })
    usePreferences.setState({ hiddenUsageAgents: ['claude'] })
    expect(render()).toContain('未检测到 Codex 的登录')
    expect(render()).not.toContain('Claude Code')
  })

  it('shows a reading that is only a wallet, and hides one with nothing to show', () => {
    useCore.setState({ usage: { claude: walletOnly('claude') } })
    expect(render()).toContain('12.5')
    // An older CLI that answered nothing is no sign-in failure, and draws no segment.
    useCore.setState({ usage: { claude: { ...reading('claude'), windows: [] } } })
    expect(render()).toBe('')
  })

  it('shows a zero balance for Raccoon without a subscription or quota windows', () => {
    useCore.setState({ usage: { raccoon: { ...reading('raccoon'), windows: [], wallet: { balance: '0', hasCredits: false, unlimited: false } } } })
    const html = render()
    expect(html).toContain('小浣熊')
    expect(html).toContain('>0<')
    expect(html).not.toContain('usage-meter')
  })

  it('keeps a failed read with nothing read yet, so its warning still shows', () => {
    useCore.setState({ usage: { claude: { ...reading('claude', 'error'), error: 'auth-expired' } } })
    expect(render()).toContain('usage-stale')
  })

  it('shows a provider plan beside the agents, hidden by its own choice and the main switch', () => {
    useCore.setState({ modelProviders: [provider(plan()), { ...provider(), id: 'other', name: '无读数' }] })
    expect(render()).toContain('aria-label="MiniMax 套餐"')
    expect(render()).toContain('35%')
    expect(render()).not.toContain('无读数')
    usePreferences.setState({ hiddenUsageProviders: ['minimax-cn-1'] })
    expect(render()).not.toContain('MiniMax 套餐')
    usePreferences.setState({ hiddenUsageProviders: [], showUsage: false })
    expect(render()).toBe('')
  })

  it('shows a provider balance without a percentage, including zero and stale amounts', () => {
    const wallet = { balance: '$0.00', toppedUp: '$0.00', granted: '$0.00', hasCredits: false, unlimited: false }
    const usage = plan({ windows: [], plan: null, wallet })
    const deepseek = { ...provider(usage), id: 'ds', name: 'DeepSeek', preset: 'deepseek' } as const
    useCore.setState({ modelProviders: [deepseek] })
    usePreferences.setState({ hiddenUsageAgents: ['claude', 'codex'] })
    expect(render()).toContain('$0.00')
    expect(render()).not.toContain('usage-meter')
    useCore.setState({ modelProviders: [{ ...deepseek, planUsage: { ...usage, status: 'error', error: 'request-failed' } }] })
    expect(render()).toContain('usage-stale')
    expect(render()).toContain('$0.00')
    usePreferences.setState({ hiddenUsageProviders: ['ds'] })
    expect(render()).toBe('')
  })

  it('shows the quotas plugins read, with their own mark or the plugin\'s, while the plugin is on', () => {
    usePreferences.setState({ hiddenUsageAgents: ['claude', 'codex'] })
    const odd = { ...session, kindFromLength: true as const }
    usePluginQuotas.setState({ quotas: [
      { plugin: 'demo.gateway', id: 'extra', usage: plan({ windows: [], plan: null, wallet: { balance: '$4.50', hasCredits: true, unlimited: false } }) },
      { plugin: 'demo.gateway', id: 'plan', usage: plan({ windows: [{ ...odd, usedPercent: 35 }, { ...odd, windowMinutes: 90, usedPercent: 60 }] }) }
    ] })
    expect(render()).toBe('')
    useCore.setState({ plugins: [plugin] })
    const html = render()
    expect(html.indexOf('网关套餐')).toBeLessThan(html.indexOf('加油包'))
    // No agent signed in: the quotas there are take the hint's place.
    usePreferences.setState({ hiddenUsageAgents: ['claude'] })
    useCore.setState({ usage: { codex: reading('codex', 'signed-out') } })
    expect(render()).toContain('网关套餐')
    expect(render()).not.toContain('未检测到')
    useCore.setState({ usage: { claude: reading('claude'), codex: reading('codex') } })
    usePreferences.setState({ hiddenUsageAgents: ['claude', 'codex'] })
    for (const text of ['M1 1h8', 'M2 2h9', '5h 35%', '1 小时 30 分 60%', '$4.50']) expect(html.replaceAll('<!-- -->', '')).toContain(text)
    const settings = renderToStaticMarkup(createElement(UsageSettings))
    expect(settings).toContain('来自插件 Gateway')
    expect(settings.match(/quota-agent-row/g)).toHaveLength(4)
    usePreferences.setState({ hiddenUsagePluginQuotas: ['demo.gateway/plan'] })
    expect(render()).not.toContain('网关套餐')
    expect(render()).toContain('加油包')
    useCore.setState({ plugins: [{ ...plugin, enabled: false }] })
    expect(render()).toBe('')
  })

  it('keeps a custom provider icon on its own row while plugin quota rows keep the plugin icon', () => {
    const providerIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const pluginIcon = 'data:image/svg+xml;base64,PHN2Zy8+'
    usePreferences.setState({ hiddenUsageAgents: ['claude', 'codex'] })
    useCore.setState({ modelProviders: [{ ...provider(plan()), id: 'custom-1', name: 'Gateway', preset: 'custom', icon: providerIcon }] })
    useCore.setState({ plugins: [{ ...plugin, icon: { data: pluginIcon } }] })
    usePluginQuotas.setState({ quotas: [{ plugin: 'demo.gateway', id: 'plan', usage: plan() }] })
    const html = render()
    expect(html).toContain(`class="provider-logo provider-icon" src="${providerIcon}"`)
    expect(html).toContain(`class="provider-mark" data-vendor="custom"`)
    expect(html).toContain(`class="plugin-icon-image" src="${pluginIcon}"`)
    expect(html).not.toContain(`provider-icon" src="${pluginIcon}"`)
    const settings = renderToStaticMarkup(createElement(UsageSettings))
    expect(settings).toContain(`class="provider-logo provider-icon" src="${providerIcon}"`)
    expect(settings).toContain(`class="plugin-icon-image" src="${pluginIcon}"`)
  })

  it('shows a plan alone when every agent is hidden, and its refused key as one to update', () => {
    usePreferences.setState({ hiddenUsageAgents: ['claude', 'codex'] })
    useCore.setState({ modelProviders: [provider(plan({ status: 'error', error: 'auth-expired', windows: [] }))] })
    const html = render()
    expect(html).toContain('usage-stale')
    expect(html).toContain('Key 无效或已过期')
    expect(html).not.toContain('Claude Code')
  })
})
