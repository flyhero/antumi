import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { AgentAccount, AgentKind, AgentUsage, Environment, EnvironmentCheck } from '@antumi/protocol'
import { useWindow } from '../window-store'
import { UsageSettings } from './UsageSettings'
import { accountPickerOptions } from './AccountPicker'
import { AgentAccountSettings } from './AgentAccountSettings'
import { testCore, renderToStaticMarkup, TEST_HOST } from '../test-host'
import { useHostPreferences } from '../host-preferences'

vi.mock('zustand', async (original) => {
  const actual = await original<typeof import('zustand')>()
  return { ...actual, create: <T>() => (initializer: StateCreator<T>) => {
    const store = actual.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

const account = (agent: AgentKind, overrides: Partial<AgentAccount> = {}): AgentAccount => ({ id: 'default', agent, label: null, email: null, plan: null, signedIn: false, createdAt: 0, ...overrides })
const check = (tool: AgentKind, status: EnvironmentCheck['status']): EnvironmentCheck => ({ tool, status, path: status === 'missing' ? null : `/bin/${tool}`, version: null, signedIn: null })
const environment: Environment = { checks: [check('claude', 'ok'), check('codex', 'ok'), check('codebuddy', 'missing')], searchPath: [], checkedAt: 0 }
const render = () => renderToStaticMarkup(createElement(AgentAccountSettings))

beforeEach(() => {
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  testCore.setState({ connection: 'connected', environment, accounts: { accounts: [account('claude'), account('codex'), account('codebuddy')], active: {}, autoSwitch: true } })
})

describe('account settings availability', () => {
  it('offers one shared JSON transfer panel for Codex and Claude without requiring Antigravity', () => {
    const html = render()
    expect(html.match(/导入 JSON/g)).toHaveLength(1)
    expect(html.match(/导出 JSON/g)).toHaveLength(1)
    expect(html).toContain('添加 Codex 账号')
    expect(html).not.toContain('type="file"')
  })

  it('does not offer extra accounts when only a native single-account login is available', () => {
    testCore.setState({ environment: { ...environment, checks: [{ ...check('cursor', 'ok'), nativeAccountLogin: true }] } })
    expect(render()).not.toContain('导入 JSON')
    expect(render()).not.toContain('导出 JSON')
  })

  it('shows account controls only for installed agents', () => {
    const html = render()
    expect(html).toContain('添加 Claude Code 账号')
    expect(html).toContain('添加 Codex 账号')
    expect(html).not.toContain('CodeBuddy')
    expect(html.match(/class="account-agent-group"/g)).toHaveLength(2)
  })

  it('links to the plugins of an agent that has marketplaces of its own', () => {
    testCore.setState({ environment: { ...environment, checks: [...environment.checks, check('workbuddy', 'ok')] }, accounts: { accounts: [account('claude'), account('workbuddy')], active: {}, autoSwitch: true } })
    expect(render().match(/管理插件/g)).toHaveLength(1)
  })

  it('does not treat a desktop application without its CLI as installed', () => {
    testCore.setState({ environment: { ...environment, detectedAgents: [{ id: 'codebuddy', name: 'CodeBuddy', locations: [{ source: 'application', path: '/Applications/CodeBuddy.app' }] }] } })
    expect(render()).not.toContain('CodeBuddy')
  })

  it('does not offer an agent the connected core has no accounts for', () => {
    testCore.setState({ environment: { ...environment, checks: [check('claude', 'ok'), check('codebuddy', 'ok')] }, accounts: { accounts: [account('claude')], active: {}, autoSwitch: true } })
    expect(render()).not.toContain('CodeBuddy')
    expect(render()).toContain('添加 Claude Code 账号')
  })

  it('keeps a detected CLI available when its version probe is inconclusive', () => {
    testCore.setState({ environment: { ...environment, checks: [check('codebuddy', 'unknown')] } })
    expect(render()).toContain('aria-label="CodeBuddy"')
  })

  it('shows daily login points only under Accounts even when Raccoon is the only installed agent', () => {
    testCore.setState({
      environment: { ...environment, checks: [check('raccoon', 'ok')] },
      chatSettings: { promptSuggestions: true, raccoonLoginPoints: true }
    })
    const html = render()
    expect(html).toContain('aria-label="小浣熊"')
    expect(html).toContain('自动领取每日登录积分')
    expect(html).toContain('class="settings-row-description">请先登录小浣熊桌面版')
    expect(html).toContain('「今日积分」需要验证码')
    expect(html).toMatch(/role="switch"[^>]*checked=""/)
    expect(html).not.toContain('添加小浣熊账号')
    expect(renderToStaticMarkup(createElement(UsageSettings))).not.toContain('登录积分')
  })

  it('hides the login reward for an older core or a missing or disabled Raccoon', () => {
    const installed = { ...environment, checks: [check('raccoon', 'ok')] }
    testCore.setState({ environment: installed, chatSettings: { promptSuggestions: true } })
    expect(render()).not.toContain('登录积分')
    testCore.setState({ environment: { ...environment, checks: [check('raccoon', 'missing')] }, chatSettings: { promptSuggestions: true, raccoonLoginPoints: false } })
    expect(render()).not.toContain('登录积分')
    testCore.setState({ environment: installed })
    expect(render()).toContain('自动领取每日登录积分')
    useHostPreferences.of(TEST_HOST).setState({ disabledAgents: ['raccoon'] })
    try {
      expect(render()).not.toContain('登录积分')
    } finally {
      useHostPreferences.of(TEST_HOST).setState({ disabledAgents: [] })
    }
  })

  it('hides the accounts of agents turned off, saying so, and shows them again once on', () => {
    const cursor = { ...check('cursor', 'ok'), nativeAccountLogin: true as const }
    testCore.setState({ environment: { ...environment, checks: [...environment.checks, cursor] } })
    useHostPreferences.of(TEST_HOST).setState({ disabledAgents: ['codex', 'cursor'] })
    try {
      const html = render()
      expect(html).toContain('aria-label="Claude Code"')
      expect(html).not.toContain('aria-label="Codex"')
      expect(html).not.toContain('aria-label="Cursor"')
      expect(html).toContain('Codex和Cursor 已停用')
    } finally {
      useHostPreferences.of(TEST_HOST).setState({ disabledAgents: [] })
    }
    expect(render()).toContain('aria-label="Codex"')
    expect(render()).not.toContain('已停用')
  })

  it('offers sign-in for a detected Cursor CLI even with no managed accounts', () => {
    const cursor = { ...check('cursor', 'ok'), nativeAccountLogin: true as const }
    testCore.setState({ environment: { ...environment, checks: [{ ...cursor, signedIn: false }] } })
    const html = render()
    expect(html).toContain('aria-label="Cursor"')
    expect(html).toContain('>登录</button>')
    expect(html).not.toContain('添加 Cursor 账号')
    testCore.setState({ environment: { ...environment, checks: [{ ...cursor, signedIn: true }] } })
    expect(render()).toContain('已登录')
    expect(render()).not.toContain('>登录</button>')
  })

  it('shows the Doubao native account with balance, rename menu and read-only check-in row', () => {
    const doubaoCheck = { ...check('doubao', 'ok'), nativeAccountLogin: true as const, signedIn: true }
    const usage: AgentUsage = {
      agent: 'doubao',
      account: 'default',
      status: 'ok',
      plan: '免费体验',
      error: null,
      updatedAt: Date.now(),
      resetCredits: null,
      windows: [],
      wallet: { balance: '9865', hasCredits: true, unlimited: false }
    }
    testCore.setState({
      rpc: { features: ['account-native-checkin-status'] } as never,
      environment: { ...environment, checks: [doubaoCheck] },
      accounts: { accounts: [account('doubao', { label: '我的豆包', signedIn: true, plan: '免费体验' })], active: {}, autoSwitch: true },
      accountUsage: [usage]
    })
    const html = render()
    expect(html).toContain('aria-label="豆包"')
    expect(html).toContain('我的豆包')
    expect(html).toContain('9865')
    expect(html).toContain('今日签到')
    expect(html).toContain('正在查询签到状态…')
    expect(html).toContain('aria-haspopup="menu"')
    expect(html).not.toContain('添加豆包账号')
    expect(html).not.toContain('每天自动签到')
    expect(html).not.toContain('启用豆包签到')
  })

  it('keeps the Doubao sign-in unknown where core cannot tell, and shows no balance line where none is read', () => {
    const doubaoCheck = { ...check('doubao', 'ok'), nativeAccountLogin: true as const, signedIn: null }
    testCore.setState({
      environment: { ...environment, checks: [doubaoCheck] },
      accounts: { accounts: [account('doubao', { signedIn: false, authState: 'failed' })], active: {}, autoSwitch: true },
      accountUsage: []
    })
    expect(render()).not.toContain('未登录')
    testCore.setState({
      environment: { ...environment, checks: [{ ...doubaoCheck, signedIn: true }] },
      accounts: { accounts: [account('doubao', { signedIn: true })], active: {}, autoSwitch: true }
    })
    expect(render()).toContain('已登录')
    expect(render()).not.toContain('settings-quota-note')
  })

  it('waits for installation checks before offering sign-in', () => {
    testCore.setState({ environment: null })
    expect(render()).toContain('正在读取账号')
    expect(render()).not.toContain('account-agent-group')
  })

  it('offers installation when no account-capable CLI is installed', () => {
    testCore.setState({ environment: { ...environment, checks: [check('claude', 'missing'), check('codex', 'missing'), check('codebuddy', 'missing')] } })
    const html = render()
    expect(html).toContain('查看外部智能体')
    expect(html).not.toContain('account-agent-group')
    expect(html).not.toContain('添加 CodeBuddy 账号')
  })

  it('shows a zero balance without a usage meter and reads check-in for a China account with a token', () => {
    const usage: AgentUsage = { agent: 'workbuddy', account: 'cn', status: 'ok', plan: null, error: null, updatedAt: Date.now(), resetCredits: null,
      windows: [], wallet: { balance: '0', hasCredits: false, unlimited: false } }
    testCore.setState({
      rpc: { features: ['account-credits', 'account-checkin-status'] } as never,
      environment: { ...environment, checks: [check('workbuddy', 'ok')] },
      accounts: { accounts: [account('workbuddy', { id: 'cn', edition: 'china', signedIn: true, credits: true, checkin: true })], active: {}, autoSwitch: true },
      accountUsage: [usage]
    })
    const html = render()
    expect(html).toContain('今日签到')
    expect(html).toContain('正在查询签到状态…')
    expect(html).toContain('class="settings-quota-value">0</span>')
    expect(html).not.toContain('<meter')
  })

  it.each([true, false])('keeps one token hint for a China account (signedIn=%s) and no check-in hint for an international account', (signedIn) => {
    testCore.setState({
      rpc: { features: ['account-credits', 'account-checkin-status'] } as never,
      environment: { ...environment, checks: [check('workbuddy', 'ok')] },
      accounts: { accounts: [
        account('workbuddy', { id: 'cn', edition: 'china', signedIn }),
        account('workbuddy', { id: 'intl', edition: 'international', signedIn: true, credits: true })
      ], active: {}, autoSwitch: true }
    })
    const html = render()
    expect(html.match(/没有填令牌/g)).toHaveLength(1)
    expect(html).toContain('没有填令牌，读不到余额和签到状态')
    expect(html).not.toContain('今日签到')
    expect(html).not.toContain('这个版本没有每日签到')
  })

  it('reads check-in for a signed-in TRAE account of the China site with its own sign-in, with its own hint and no token to give', () => {
    testCore.setState({
      rpc: { features: ['account-checkin-status', 'account-own-checkin'] } as never,
      environment: { ...environment, checks: [check('trae', 'ok')] },
      accounts: { accounts: [
        account('trae', { signedIn: true, checkin: false }),
        account('trae', { id: 'abroad', site: 'intl', signedIn: true }),
        account('trae', { id: 'out', site: 'cn', signedIn: false, checkin: false })
      ], active: {}, autoSwitch: true, checkinAgents: ['trae'] }
    })
    const html = render()
    expect(html).toContain('启用 TRAE 签到')
    expect(html.match(/今日签到/g)).toHaveLength(1)
    expect(html.match(/每天自动签到/g)).toHaveLength(1)
    expect(html).toContain('一台电脑一天只能给一个账号签到')
    expect(html).not.toContain('WorkBuddy 的活动条款')
    expect(html).not.toContain('令牌')
  })

  it('says which site each TRAE account is at, and offers the user’s own check-in only once it reads as the China site', () => {
    testCore.setState({
      rpc: { features: ['account-checkin-status', 'account-own-checkin'] } as never,
      environment: { ...environment, checks: [check('trae', 'ok')] },
      accounts: { accounts: [
        account('trae', { signedIn: true, site: 'intl', checkin: false }),
        account('trae', { id: 'work', label: '工作', email: 'me@work.com', site: 'cn', signedIn: true, checkin: false })
      ], active: {}, autoSwitch: true, checkinAgents: ['trae'] }
    })
    const html = render()
    expect(html).toContain('国际版（trae.ai）')
    expect(html).toContain('me@work.com · 国内版（trae.cn）')
    expect(html.match(/今日签到/g)).toHaveLength(1)
    expect(html).not.toContain('这个版本没有每日签到')
  })

  it('offers TRAE check-in behind its own switch, off by default, and reads nothing for it until that is on', () => {
    testCore.setState({
      rpc: { features: ['account-checkin-status', 'account-own-checkin'] } as never,
      environment: { ...environment, checks: [check('trae', 'ok')] },
      accounts: { accounts: [account('trae', { signedIn: true, site: 'cn', checkin: false })], active: {}, autoSwitch: true }
    })
    const html = render()
    expect(html).toContain('启用 TRAE 签到')
    // Beside auto-switch, which is on, the only switch is this one, and it is off.
    expect(html.match(/role="switch"/g)).toHaveLength(2)
    expect(html.match(/role="switch"[^>]*checked=""/g)).toHaveLength(1)
    expect(html).not.toContain('今日签到')
    expect(html).not.toContain('每天自动签到')
  })

  it('shows no TRAE check-in to a core that cannot read it with the account’s sign-in', () => {
    testCore.setState({
      rpc: { features: ['account-checkin-status'] } as never,
      environment: { ...environment, checks: [check('trae', 'ok')] },
      accounts: { accounts: [account('trae', { signedIn: true })], active: {}, autoSwitch: true }
    })
    expect(render()).not.toContain('今日签到')
    expect(render()).not.toContain('每天自动签到')
    expect(render()).not.toContain('启用 TRAE 签到')
  })

  it('shows checking and failed states cleanly without flashing not-signed-in, disables unconfirmed options in AccountPicker, and preserves follow-active recovery', () => {
    const accountsState = {
      accounts: [
        account('claude', { id: 'default', signedIn: true, authState: 'signed-in', email: 'ok@test' }),
        account('claude', { id: 'work', label: '工作', signedIn: false, authState: 'checking' }),
        account('qoder', { id: 'default', signedIn: false, authState: 'failed' })
      ],
      active: { claude: 'default', qoder: 'default' },
      autoSwitch: true
    }
    testCore.setState({
      environment: { ...environment, checks: [check('claude', 'ok'), check('qoder', 'ok')] },
      accounts: accountsState
    })
    const settingsHtml = render()
    expect(settingsHtml).toContain('确认中')
    expect(settingsHtml).toContain('校验失败')
    expect(settingsHtml).not.toContain('未登录')

    const checkingPicker = accountPickerOptions(accountsState, 'claude', null)
    expect(checkingPicker).not.toBeNull()
    expect(checkingPicker!.options.map((opt) => ({ value: opt.value, disabled: Boolean(opt.disabled), description: opt.description }))).toEqual([
      { value: '', disabled: false, description: '跟随状态栏的当前账号（ok@test）' },
      { value: 'default', disabled: false, description: null },
      { value: 'work', disabled: true, description: '确认中' }
    ])

    // A previously picked account whose verification failed stays visible with its status while follow-active stays enabled.
    const failedPicker = accountPickerOptions(accountsState, 'qoder', 'default')
    expect(failedPicker).not.toBeNull()
    expect(failedPicker!.options.map((opt) => ({ value: opt.value, disabled: Boolean(opt.disabled), description: opt.description }))).toEqual([
      { value: '', disabled: false, description: '跟随状态栏的当前账号（本机账号）' },
      { value: 'default', disabled: true, description: '校验失败' }
    ])
  })

  it('includes per-account quota status and urgency level in AccountPicker options', () => {
    const now = Date.parse('2026-10-09T07:30:00Z')
    const accountsState = {
      accounts: [
        account('workbuddy', { id: 'a1', label: '主号', signedIn: true, edition: 'international', creditsFrom: 'browser' }),
        account('workbuddy', { id: 'a2', label: '备用', signedIn: true, edition: 'international', creditsFrom: 'browser' }),
        account('workbuddy', { id: 'a3', label: '无令牌', signedIn: true, edition: 'international' }),
        account('workbuddy', { id: 'a4', label: '校验中', signedIn: false, authState: 'checking', edition: 'international' })
      ],
      active: { workbuddy: 'a2' },
      autoSwitch: true
    }
    const readings: AgentUsage[] = [
      {
        agent: 'workbuddy',
        account: 'a1',
        status: 'ok',
        windows: [{ kind: 'monthly', model: null, usedPercent: 100, windowMinutes: 43_200, resetsAt: null }],
        plan: null,
        error: null,
        updatedAt: now - 1000,
        resetCredits: null
      },
      {
        agent: 'workbuddy',
        account: 'a2',
        status: 'ok',
        windows: [{ kind: 'monthly', model: null, usedPercent: 30, windowMinutes: 43_200, resetsAt: null }],
        plan: null,
        error: null,
        updatedAt: now - 1000,
        resetCredits: null
      }
    ]
    const picker = accountPickerOptions(accountsState, 'workbuddy', 'a1', undefined, { usage: readings, display: 'remaining', now })
    expect(picker).not.toBeNull()
    expect(picker!.options.map((opt) => ({ value: opt.value, status: opt.status, level: opt.level }))).toEqual([
      { value: '', status: '本月 剩 70%', level: 'normal' },
      { value: 'a1', status: '已用完', level: 'critical' },
      { value: 'a2', status: '本月 剩 70%', level: 'normal' },
      { value: 'a3', status: '还没有额度数据', level: undefined },
      { value: 'a4', status: undefined, level: undefined }
    ])

    const usedPicker = accountPickerOptions(accountsState, 'workbuddy', 'a1', undefined, { usage: readings, display: 'used', now })
    expect(usedPicker!.options.find((opt) => opt.value === 'a2')).toMatchObject({ status: '本月 30%', level: 'normal' })

    const noReadings = accountPickerOptions(accountsState, 'workbuddy', 'a1', undefined, { usage: [], display: 'remaining', now })
    expect(noReadings!.options.every((opt) => opt.status === undefined)).toBe(true)
  })
})
