import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, type RpcConnection, type SourceDescriptor } from '@antumi/protocol'
import { useWindow } from '../window-store'
import { setLocale } from '../i18n'
import { AntumiMobileSettings, PushRow } from './MobileSettings'
import { SettingsPage } from './SettingsPage'
import { SkillsSettingsSection } from './SkillsSettingsSection'
import { testCore, renderToStaticMarkup } from '../test-host'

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

const source = (provider: string, name: string): SourceDescriptor => ({
  provider, name, settings: [{ key: 'site', type: 'url', label: `${name} site`, required: false }],
  instances: [{ instance: 'default', enabled: true, settings: {}, credential: { configured: false, source: null, account: null } }]
})
const rpc: RpcConnection = { ...createRpcClient(() => {}), features: ['plugins'], close() {}, closed: Promise.resolve() }
const render = () => renderToStaticMarkup(createElement(SettingsPage))

beforeEach(() => {
  testCore.setState({ ...testCore.getInitialState(), connection: 'connected', rpc, sources: [source('github', 'GitHub'), source('jira', 'Jira')] }, true)
  useWindow.setState(useWindow.getInitialState(), true)
  setLocale('zh-CN')
})

describe('SettingsPage task sources', () => {
  it('gives every source one sidebar entry, 任务来源, after 插件', () => {
    useWindow.setState({ settingsSection: 'plugins' })
    const nav = render().split('<main')[0] ?? ''
    expect(nav.match(/任务来源/g)).toHaveLength(1)
    expect(nav).not.toContain('>GitHub<')
    expect(nav.indexOf('插件')).toBeLessThan(nav.indexOf('任务来源'))
  })

  it('opens a source link on the sources page with that row expanded', () => {
    useWindow.setState({ settingsSection: 'source-jira' })
    const main = render().split('<main')[1] ?? ''
    expect(main).toMatch(/<h2[^>]*>任务来源<\/h2>/)
    expect(main.match(/data-open="true"/g)).toHaveLength(1)
    expect(main).toContain('Jira site')
    expect(main).not.toContain('GitHub site')
  })

  it('leaves the sources out while there are none', () => {
    testCore.setState({ sources: [] })
    useWindow.setState({ settingsSection: 'plugins' })
    expect(render().split('<main')[0]).not.toContain('任务来源')
  })
})

it('shows delegation Fast consent only on a supporting core and warns about quota', () => {
  const chatSettings = { promptSuggestions: true, userTodos: true }
  testCore.setState({ chatSettings })
  useWindow.setState({ settingsSection: 'antumi-tools' })
  expect(render()).not.toContain('允许智能体在委派时使用 Fast')
  testCore.setState({ chatSettings: { ...chatSettings, allowAgentFast: false } })
  expect(render()).toContain('允许智能体在委派时使用 Fast')
  expect(render()).toContain('Fast 可能消耗更多额度')
})

describe('settings sections', () => {
  it('opens the skills page for the WorkBuddy plugins tab', () => {
    testCore.setState({ rpc: { ...rpc, features: [...rpc.features, 'skills-library'] } })
    useWindow.setState({ settingsSection: 'workbuddy-plugins' })
    expect(render()).toContain('data-section="skills"')
  })
})

describe('Git installation hints', () => {
  const git = { tool: 'git', status: 'missing', version: null, path: null, signedIn: null } as const
  const environment = { checkedAt: 1, searchPath: [], checks: [git] }

  for (const [name, page] of [['updates', SettingsPage], ['skills', SkillsSettingsSection]] as const) {
    it(`offers only known backend commands in ${name}`, () => {
      const markup = () => renderToStaticMarkup(createElement(page))
      testCore.setState({ environment })
      useWindow.setState({ settingsSection: 'about' })
      expect(markup()).toContain('用系统的包管理器安装 git')
      expect(markup()).not.toContain('复制命令')
      setLocale('en')
      for (const [manager, sudo, command] of [
        ['apt-get', true, 'sudo apt-get update &amp;&amp; sudo apt-get install git'],
        ['apk', false, 'apk add git'],
        ['winget', false, 'winget install --id Git.Git -e'],
        ['xcode-select', false, 'xcode-select --install']
      ] as const) {
        testCore.setState({ environment: { ...environment, checks: [{ ...git, gitInstaller: { manager, sudo } }] } })
        expect(markup()).toContain(`<code>${command}</code>`)
        expect(markup()).toContain('Copy command')
      }
      testCore.setState({ environment: { ...environment, checks: [{ ...git, gitInstaller: { manager: 'unknown', sudo: false } }] } })
      expect(markup()).toContain('Install git with your system package manager')
      expect(markup()).not.toContain('Copy command')
    })
  }
})

it('offers the Webhook tab only on a supporting core, including on a direct settings link', () => {
  useWindow.setState({ settingsSection: 'webhooks' })
  expect(render()).not.toContain('添加 Webhook')
  testCore.setState({ rpc: { ...rpc, features: ['mobile', 'webhook-notices'] } })
  expect(render()).toContain('添加 Webhook')
  expect(render()).toContain('平台管理员')
})

it('links the phone page to notifications only when the push URL editor is available there', () => {
  const props = {
    status: { enabled: false, port: 3939, state: 'off' as const, error: null, addresses: [], pairing: null, devices: [], pushUrl: 'https://ntfy.sh/demo' },
    onStatus() {}
  }
  const phone = () => renderToStaticMarkup(createElement(AntumiMobileSettings, props))
  testCore.setState({ rpc: { ...rpc, features: ['mobile'] } })
  expect(phone()).toContain('https://ntfy.sh/demo')
  testCore.setState({ rpc: { ...rpc, features: ['mobile', 'webhook-notices'] } })
  expect(phone()).toContain('前往「通知 → Webhook」')
  expect(phone()).not.toContain('https://ntfy.sh/demo')
  expect(renderToStaticMarkup(createElement(PushRow, props))).toContain('https://ntfy.sh/demo')
})
