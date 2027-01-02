import { createElement, type ReactElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { DanmakuSettings } from './components/DanmakuSettings'
import { SettingsPage } from './components/SettingsPage'
import { WorktreeCleanSettings } from './components/WorktreeCleanSettings'
import { hostKeys, removeHost } from './hosts'
import { setLocale, t } from './i18n'
import { renderToStaticMarkup } from './test-host'
import { tellHosts, told } from './test-hosts-told'
import { connectedWithSettings } from './test-settings-core'
import { BOX, connected, HERE } from './test-two-hosts'
import { useWindow } from './window-store'

// The settings page of a window on one computer, as it was before a page could be of another: these
// were taken then. What several computers add must leave no trace here.

vi.hoisted(() => {
  process.env.TZ = 'UTC'
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  // As the desktop app gives them: a pet, a microphone, notifications, places to connect to.
  const bridge = new Proxy({ platform: 'darwin', web: undefined }, { get: (known, name) => name in known ? Reflect.get(known, name) : async () => null })
  vi.stubGlobal('window', { antumi: bridge, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})
vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})
vi.mock('../../../package.json', () => ({ default: { version: '0.0.0' } }))

beforeEach(() => {
  setLocale('en')
  useWindow.setState(useWindow.getInitialState(), true)
  connectedWithSettings(HERE)
  tellHosts(told(HERE), told(BOX, 'off', { on: false }))
})
afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

// One element a line, icons' drawings left out, and React's ids numbered in the order they appear.
function draw(element: ReactElement): string {
  const ids: string[] = []
  return renderToStaticMarkup(element).replace(/(<svg[^>]*>).*?<\/svg>/gs, '$1').replaceAll('><', '>\n<').replace(/_R_\w*_/g, (id) => {
    if (!ids.includes(id)) ids.push(id)
    return `id${ids.indexOf(id)}`
  })
}

it('lists the sections as before', () => {
  expect(draw(createElement(SettingsPage)).split('<main')[0]).toMatchSnapshot()
})

it.each(['usage', 'notifications', 'webhooks', 'general', 'agents', 'conversation', 'archived-conversations', 'projects', 'browser', 'about', 'debug'])('draws %s as before', (settingsSection) => {
  useWindow.setState({ settingsSection })
  expect(draw(createElement(SettingsPage)).split('<main')[1]).toMatchSnapshot()
})

it('shows the update hint instead of cleanup days on a core without safe cleanup', () => {
  connected(HERE)
  const settings = draw(createElement(WorktreeCleanSettings))
  expect(settings).toContain(t('Storage.oldCore'))
  expect(settings).not.toContain(t('WorktreeCleanSettings.after'))
})

it('draws danmaku as before', () => {
  expect(draw(createElement(DanmakuSettings))).toMatchSnapshot()
})
