import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, initialAgentCliStatus, ModelProvider, type AgentCliStatus, type AgentKind, type Environment, type RpcConnection } from '@antumi/protocol'
import type { CoreState } from '../core-store'
import { useWindow } from '../window-store'
import { setLocale } from '../i18n'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'
import { SettingsUpdateCount } from './SettingsUpdateCount'
import { clearDraftModelChoice, InstalledAgentsSettings, RunSettingsDialog } from './InstalledAgentsSettings'
import { testCore, renderToStaticMarkup, TEST_HOST } from '../test-host'
import { DEFAULT_HOST_PREFERENCES, useHostPreferences } from '../host-preferences'

vi.hoisted(() => {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('window', { antumi: undefined, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  return { ...zustand, create: <T>() => (initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

const check = (tool: AgentKind): Environment => ({ checks: [{ tool, status: 'ok', signedIn: null, version: '1.0.0', path: `/bin/${tool}` }], checkedAt: 0, searchPath: [] })
const render = () => renderToStaticMarkup(createElement(InstalledAgentsSettings))
const send = vi.fn()
const connection = (features: readonly string[]): RpcConnection => ({ ...createRpcClient(send), features, close() {}, closed: Promise.resolve() })

beforeEach(() => {
  send.mockClear()
  const rpc = connection(['chat-catalog-refresh'])
  testCore.setState({ ...testCore.getInitialState(), connection: 'connected', environment: check('dsh'), rpc }, true)
  useWindow.setState(useWindow.getInitialState(), true)
  usePreferences.setState(DEFAULT_PREFERENCES, true)
  useHostPreferences.of(TEST_HOST).setState(DEFAULT_HOST_PREFERENCES, true)
  setLocale('zh-CN')
})

describe('InstalledAgentsSettings', () => {
  it('shows the custom-folder instructions only for ZCode missing on a Windows backend', () => {
    const environment: Environment = { ...check('zcode'), checks: [{ tool: 'zcode', status: 'missing', signedIn: null, version: null, path: null }] }
    const rpc = connection([])
    testCore.setState({ environment, rpc: { ...rpc, home: { path: 'C:\\Users\\me', windows: true } } })
    expect(render()).toContain('ZCode 已装在其他目录？')
    expect(render()).toContain('mklink /J')

    testCore.setState({ rpc: { ...rpc, home: { path: '/home/me', windows: false } } })
    expect(render()).not.toContain('mklink /J')

    testCore.setState({ environment: check('zcode'), rpc: { ...rpc, home: { path: 'C:\\Users\\me', windows: true } } })
    expect(render()).not.toContain('mklink /J')
  })

  it('offers an explicit model check without labelling unverified DSH as signed out', () => {
    const html = render()
    expect(html).toContain('已安装 · 本机模型未验证')
    expect(html).toContain('验证本机模型')
    expect(html).not.toContain('尚未确认登录状态')
    expect(html).not.toContain('登录：')
    expect(send).not.toHaveBeenCalled()
  })

  it('does not offer the catalog check for a disabled agent', () => {
    useHostPreferences.of(TEST_HOST).setState({ disabledAgents: ['dsh'] })
    expect(render()).not.toContain('验证本机模型')
  })

  it('offers a model-picker fallback when the core cannot refresh catalogs', () => {
    testCore.setState({ rpc: connection([]) })
    const html = render()
    expect(html).toContain('已安装 · 本机模型未验证')
    expect(html).toContain('沿用本机配置')
    expect(html).toContain('检查 DeepSeek Harness 的模型设置')
    expect(html).not.toContain('验证本机模型')
  })

  it('keeps the native check available alongside an Antumi provider', () => {
    const provider = ModelProvider.parse({ id: 'example', name: 'Example', preset: 'custom', anthropic: null,
      openai: { responsesUrl: 'https://example.com/v1', chatUrl: null },
      models: [{ id: 'model', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
      defaultModel: 'model', smallModel: 'model', agents: ['dsh'], hasKey: true, revision: 1, createdAt: 0, updatedAt: 0 })
    testCore.setState({ modelProviders: [provider] })
    const html = render()
    expect(html).toContain('验证本机模型')
    expect(html).not.toContain('已安装 · 本机模型未验证')
  })

  it('offers a release Antumi was not checked with, naming the way back', () => {
    const status = (compatibility: AgentCliStatus['compatibility']): AgentCliStatus => ({ ...initialAgentCliStatus('dsh'), currentVersion: '1.0.0', latestVersion: '1.1.0',
      path: '/bin/dsh', channel: 'npm', availability: 'available', canUpgrade: true, checkedAt: 1, compatibility })
    testCore.setState({ rpc: connection(['agent-cli-maintenance']), agentCli: { dsh: status({ checkedVersion: '1.0.0', newer: 'latest', rollbackCommand: 'npm install -g dsh@1.0.0' }) } })
    const html = render()
    expect(html).toContain('可更新 1.1.0')
    expect(html).toContain('Antumi 验证到 1.0.0，还没验证过 1.1.0。')
    expect(html).toContain('npm install -g dsh@1.0.0')
    expect(html).toContain('>升级<')
    testCore.setState({ agentCli: { dsh: status({ checkedVersion: '0.9.0', newer: 'current', rollbackCommand: null }) } })
    expect(render()).toContain('已装的 1.0.0 还没经过 Antumi 验证（验证到 0.9.0）。用不了时可以退回 0.9.0。')
    testCore.setState({ agentCli: { dsh: status(null) } })
    expect(render()).not.toContain('验证过')
  })

  it('shows the terminal command beside an update Antumi cannot run, once, with no upgrade button', () => {
    const command = 'brew unlink opencode && brew install anomalyco/tap/opencode-v2'
    testCore.setState({ environment: check('opencode'), rpc: connection(['agent-cli-maintenance']), agentCli: { opencode: { ...initialAgentCliStatus('opencode'), currentVersion: '1.19.5', latestVersion: '2.4.4',
      path: '/opt/homebrew/bin/opencode', channel: 'homebrew', availability: 'available', canUpgrade: false, checkedAt: 1, upgradeCommand: command } } })
    const html = render()
    expect(html).toContain('可更新 2.4.4')
    expect(html).toContain('当前无法在 Antumi 内升级，可在终端运行：')
    expect(html.split(command.replace(/&/g, '&amp;')).length - 1).toBe(1)
    expect(html).not.toContain('>升级<')
  })

  it('keeps the account guidance for other agents', () => {
    testCore.setState({ environment: check('codex') })
    expect(render()).toContain('尚未确认登录状态')
    expect(render()).not.toContain('验证本机模型')
  })

  it('shows a backend switch hint only when no backend was explicitly chosen and a newer backend is installed', () => {
    const antigravityEnv = (active: string, available: string[]): Environment => ({
      checks: [{ tool: 'antigravity', status: 'ok', signedIn: true, version: active === 'managed-acp' ? '1.4.1' : '1.5.15', path: '/bin/agy', runtime: { active, available } }],
      checkedAt: 0,
      searchPath: []
    })
    const withBackends = (agentBackends: Record<string, string>) => ({
      ...testCore.getState().chatSettings,
      version: 1,
      agentBackends
    }) as CoreState['chatSettings']

    testCore.setState({
      environment: antigravityEnv('managed-acp', ['agy-cli', 'managed-acp']),
      chatSettings: withBackends({})
    })
    const html = render()
    // The row points at the gear; the dialog holds the switch and says it is above.
    expect(html).toContain('检测到本机已安装 agy 原生 ACP，可在齿轮里的运行设置中切换')
    expect(html).toContain('aria-label="Antigravity 运行设置"')
    expect(html).not.toContain('运行后端')
    const dialog = renderToStaticMarkup(createElement(RunSettingsDialog, { kind: 'antigravity', model: false, backend: { active: 'managed-acp', available: ['agy-cli', 'managed-acp'] }, extra: false, fetchCatalog: false, onClose() {} }))
    expect(dialog).toContain('运行后端')
    expect(dialog).toContain('检测到本机已安装 agy 原生 ACP，可在上方切换')

    // Users who explicitly picked standalone ACP Server should not keep seeing the hint.
    testCore.setState({ chatSettings: withBackends({ antigravity: 'managed-acp' }) })
    expect(render()).not.toContain('检测到本机已安装 agy 原生 ACP')

    testCore.setState({ environment: antigravityEnv('agy-cli', ['agy-cli', 'managed-acp']), chatSettings: withBackends({}) })
    expect(render()).not.toContain('检测到本机已安装 agy 原生 ACP')

    testCore.setState({ environment: antigravityEnv('managed-acp', ['managed-acp']), chatSettings: withBackends({}) })
    expect(render()).not.toContain('检测到本机已安装 agy 原生 ACP')
  })

  it('hides the default model control on older cores and reflects follow-default vs override when supported', () => {
    const dialog = () => renderToStaticMarkup(createElement(RunSettingsDialog, { kind: 'codex', model: true, extra: false, fetchCatalog: false, onClose() {} }))
    testCore.setState({
      environment: check('codex'),
      chatSettings: { promptSuggestions: true }
    })
    expect(render()).not.toContain('默认模型')
    // Neither a default model nor fields of its own: no runtime settings to open.
    expect(render()).not.toContain('Codex 运行设置')

    testCore.setState({
      chatSettings: { promptSuggestions: true, agentDefaultModels: {} }
    })
    // The model lives behind the row's gear, not in the row.
    expect(render()).toContain('aria-label="Codex 运行设置"')
    expect(render()).not.toContain('默认模型')
    const followHtml = dialog()
    expect(followHtml).toContain('默认模型')
    expect(followHtml).toContain('未单独指定时，使用该工具自身的默认模型。')

    testCore.setState({
      chatSettings: { promptSuggestions: true, agentDefaultModels: { codex: { model: 'gpt-6.3-astra', effort: 'high' } } }
    })
    const overrideHtml = dialog()
    expect(overrideHtml).toContain('gpt-6.3-astra')
    expect(overrideHtml).toContain('高')
    expect(overrideHtml).toContain('仅在 Antumi 内对新对话、委派和任务生效，不修改该工具的本地配置。')
  })

  it('offers Codex minimal mode behind the gear only on a core that knows it', () => {
    const dialog = () => renderToStaticMarkup(createElement(RunSettingsDialog, { kind: 'codex', model: false, extra: true, fetchCatalog: false, onClose() {} }))
    testCore.setState({ environment: check('codex'), chatSettings: { promptSuggestions: true } })
    expect(dialog()).not.toContain('纯净模式')

    testCore.setState({ chatSettings: { promptSuggestions: true, codexMinimalMode: false } })
    expect(dialog()).toContain('纯净模式')
    expect(dialog()).toContain('普通 Codex 会话不注入 Antumi')
  })

  it('offers the startup timeout behind the gear only on a core that supports it', () => {
    const dialog = () => renderToStaticMarkup(createElement(RunSettingsDialog, { kind: 'cursor', model: false, extra: false, timeout: true, fetchCatalog: false, onClose() {} }))
    testCore.setState({ environment: check('cursor'), chatSettings: { promptSuggestions: true } })
    expect(render()).not.toContain('Cursor 运行设置')
    expect(dialog()).not.toContain('启动超时')

    testCore.setState({ chatSettings: { promptSuggestions: true, agentStartTimeoutSeconds: {} } })
    expect(render()).toContain('aria-label="Cursor 运行设置"')
    expect(dialog()).toContain('启动超时')
    expect(dialog()).toContain('placeholder="默认"')

    testCore.setState({ chatSettings: { promptSuggestions: true, agentStartTimeoutSeconds: { cursor: 120 } } })
    expect(dialog()).toContain('value="120"')
  })

  it('sums up updates in the installed heading and gives each row one action for its state', () => {
    const environment: Environment = { checks: [
      { tool: 'codex', status: 'ok', signedIn: true, version: '1.0.0', path: '/bin/codex' },
      { tool: 'claude', status: 'ok', signedIn: true, version: '2.0.0', path: '/bin/claude' }
    ], checkedAt: 0, searchPath: [] }
    const cli = (agent: AgentKind, path: string, extra: Partial<AgentCliStatus>): AgentCliStatus => ({ ...initialAgentCliStatus(agent), currentVersion: '1.0.0', latestVersion: '1.1.0',
      path, channel: 'npm', availability: 'available', canUpgrade: true, checkedAt: 1, ...extra })
    testCore.setState({ environment, rpc: connection(['agent-cli-maintenance']), agentCli: { codex: cli('codex', '/bin/codex', {}), claude: cli('claude', '/bin/claude', {}) } })
    const html = render()
    expect(html).toContain('2 个可更新')
    expect(html).toContain('可更新 1.1.0')
    expect(html.split('>升级<').length - 1).toBe(2)

    testCore.setState({ agentCli: { codex: cli('codex', '/bin/codex', { phase: 'running' }), claude: cli('claude', '/bin/claude', { availability: 'current' }) } })
    const running = render()
    expect(running).toContain('1 个可更新')
    expect(running).toContain('正在升级…')
    expect(running).toContain('停止升级')
    expect(running).not.toContain('>升级<')
    expect(running).toContain('>已就绪<')
  })

  it('counts a shared CLI once and keeps its upgrade action on an enabled row', () => {
    const path = '/bin/codebuddy'
    const environment: Environment = { checks: [
      { tool: 'codebuddy', status: 'ok', signedIn: true, version: '1.0.0', path },
      { tool: 'workbuddy', status: 'ok', signedIn: true, version: '1.0.0', path }
    ], checkedAt: 0, searchPath: [] }
    const cli = (agent: AgentKind): AgentCliStatus => ({ ...initialAgentCliStatus(agent), path, canUpgrade: true,
      channel: 'npm', availability: 'available', currentVersion: '1.0.0', latestVersion: '2.0.0', checkedAt: 1 })
    testCore.setState({ environment, rpc: connection(['agent-cli-maintenance']), agentCli: { workbuddy: cli('workbuddy'), codebuddy: cli('codebuddy') } })
    const html = render()
    expect(html).toContain('1 个可更新')
    expect(html.split('>升级<').length - 1).toBe(1)
    expect(renderToStaticMarkup(createElement(SettingsUpdateCount, { section: 'agents' }))).toContain('>1<')
    useHostPreferences.of(TEST_HOST).setState({ disabledAgents: ['codebuddy'] })
    expect(render()).toContain('随 WorkBuddy 一起升级')
  })

  it('marks a failed upgrade of a shared CLI only on the row that can try it again', () => {
    const path = '/bin/codebuddy'
    const environment: Environment = { checks: [
      { tool: 'codebuddy', status: 'ok', signedIn: true, version: '1.0.0', path },
      { tool: 'workbuddy', status: 'ok', signedIn: true, version: '1.0.0', path }
    ], checkedAt: 0, searchPath: [] }
    const failed = (agent: AgentKind): AgentCliStatus => ({ ...initialAgentCliStatus(agent), path, canUpgrade: true, channel: 'npm',
      availability: 'available', currentVersion: '1.0.0', latestVersion: '2.0.0', checkedAt: 1, phase: 'error', error: 'agent-cli-active' })
    testCore.setState({ environment, rpc: connection(['agent-cli-maintenance']), agentCli: { codebuddy: failed('codebuddy'), workbuddy: failed('workbuddy') } })
    const html = render()
    expect(html.split('data-level="danger"').length - 1).toBe(1)
    expect(html).toContain('随 CodeBuddy 一起升级')
  })

  it('names what an agent needs in a short status and keeps the full sentence in its folded part', () => {
    testCore.setState({ environment: { checks: [{ tool: 'codex', status: 'ok', signedIn: false, version: '1.0.0', path: '/bin/codex' }], checkedAt: 0, searchPath: [] } })
    const html = render()
    expect(html).toContain('>需登录<')
    expect(html).toContain('需要登录账号')
    expect(html).toMatch(/class="agent-item-body" hidden=""/)
    // Signing in is a terminal step: the row's button opens the instruction rather than copying it.
    expect(html).toContain('>登录</button>')
  })

  it('opens a row whose upgrade failed', () => {
    testCore.setState({ environment: check('codex'), rpc: connection(['agent-cli-maintenance']), agentCli: { codex: { ...initialAgentCliStatus('codex'), path: '/bin/codex', channel: 'npm',
      availability: 'available', canUpgrade: true, checkedAt: 1, phase: 'error', error: 'agent-cli-network' } } })
    const html = render()
    expect(html).toContain('升级或检查未完成')
    expect(html).toContain('未能查询最新版本')
    expect(html).not.toMatch(/class="agent-item-body" hidden=""/)
  })

  it('shows agents to install as cards whose code reads as code', () => {
    testCore.setState({ environment: { checks: [
      { tool: 'claude', status: 'ok', signedIn: true, version: '2.0.0', path: '/bin/claude' },
      { tool: 'codex', status: 'missing', signedIn: null, version: null, path: null }
    ], checkedAt: 0, searchPath: [] } })
    const html = render()
    expect(html).toContain('class="agent-install-card"')
    expect(html).toContain('<code>codex app-server</code>')
    expect(html).not.toContain('`codex app-server`')
    expect(html).toContain('npm install -g @openai/codex')
  })

  it('shows an install instruction in words as text on a card', () => {
    testCore.setState({ environment: { checks: [
      { tool: 'claude', status: 'ok', signedIn: true, version: '2.0.0', path: '/bin/claude' },
      { tool: 'hermes', status: 'missing', signedIn: null, version: null, path: null }
    ], checkedAt: 0, searchPath: [] } })
    expect(render()).toMatch(/class="environment-fix" data-prose="true"><span>安装：<\/span><code>安装 Hermes Agent/)
  })

  it('clears stale draftChoices model/effort while preserving remembered permission mode and other agents', () => {
    usePreferences.setState({ ...DEFAULT_PREFERENCES })
    useHostPreferences.of(TEST_HOST).setState({ draftChoices: {
        codex: { mode: 'plan', model: 'gpt-6.3-astra', effort: 'high' },
        claude: { model: 'opus', effort: 'low' }
      } })
    clearDraftModelChoice(TEST_HOST, 'codex')
    expect(useHostPreferences.of(TEST_HOST).getState().draftChoices).toEqual({
      codex: { mode: 'plan' },
      claude: { model: 'opus', effort: 'low' }
    })
    clearDraftModelChoice(TEST_HOST, 'claude')
    expect(useHostPreferences.of(TEST_HOST).getState().draftChoices).toEqual({
      codex: { mode: 'plan' }
    })
  })
})
