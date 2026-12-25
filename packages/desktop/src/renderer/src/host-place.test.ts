import { afterEach, beforeEach, expect, it } from 'vitest'
import { accountName, shownAccountName } from './agent-accounts'
import { providerOptions } from './components/ProviderPicker'
import { hostPlace, inShort } from './host-place'
import { hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { pullRequestBlockerText } from './labels'
import { tellHosts, told } from './test-hosts-told'
import { BOX, connected, HERE } from './test-two-hosts'

const ownAccount = (host: typeof HERE) => providerOptions('claude', [], null, hostPlace(host))[0]?.label

beforeEach(() => {
  for (const host of [HERE, BOX]) connected(host)
  tellHosts(told(HERE), told(BOX))
})
afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
  setLocale('en')
})

it('names the computer an agent\'s own configuration is on, where that is another', () => {
  for (const [locale, here, there] of [['en', 'Local configuration', 'box’s configuration'], ['zh-CN', '本机配置', 'box 上的配置']] as const) {
    setLocale(locale)
    expect(ownAccount(HERE)).toBe(here)
    expect(ownAccount(BOX)).toBe(there)
  }
})

it('says it as before in a window on that computer alone', () => {
  setLocale('en')
  tellHosts(told(HERE, 'off', { on: false }), told(BOX))
  expect(ownAccount(BOX)).toBe('Local configuration')
})

it('shortens a long name where there is room for few words', () => {
  const at = { place: 'there' as const, host: 'The very long build machine name' }
  expect(providerOptions('claude', [], null, at)[0]?.label).toBe('The very long bui…’s configuration')
  expect(inShort({ ...at, host: 'Build box' }).host).toBe('Build box')
})

it('does not call another computer\'s account, or what is missing there, this one\'s', () => {
  setLocale('zh-CN')
  const own = { id: 'default', agent: 'claude' as const, label: null, email: null, plan: null, signedIn: true, createdAt: 0 }
  const accounts = { accounts: [own, { ...own, id: 'work', label: '工作' }], active: {}, autoSwitch: false }
  expect(accountName(own, hostPlace(HERE))).toBe('本机账号')
  expect(accountName(own, hostPlace(BOX))).toBe('默认账号')
  expect(shownAccountName(accounts, 'claude', 'default', hostPlace(BOX))).toBe('默认账号')
  const blocked = (host: typeof HERE) => pullRequestBlockerText({ blocker: 'auth', base: null, baseFallback: null }, { at: hostPlace(host) })
  expect(blocked(HERE)).toMatch(/^这台电脑上没有/)
  expect(blocked(BOX)).toMatch(/^box 上没有/)
})
