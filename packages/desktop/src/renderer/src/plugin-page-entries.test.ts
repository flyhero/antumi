import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { PluginInfo, SourceDescriptor } from '@antumi/protocol'
import { SidebarPageEntries } from './components/PluginPageEntries'
import { chooseConfigurationHost } from './front-host'
import { hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { forgetBadges, receiveBadges, receiveBadgesChange, watchPluginBadges } from './plugin-badges'
import { BOX, connected, fakeCore, HERE, outOfReach } from './test-two-hosts'
import { useWindow } from './window-store'

vi.mock('./core-store', () => ({ setInboxOpen: vi.fn() }))
// Server rendering normally sees the initial store, before the two hosts spoke.
vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})

const plugin = (id: string, label: string, after = false) => PluginInfo.parse({
  id, version: '1.0.0', enabled: true, sources: [], versions: [], origin: { kind: 'bundled' }, problem: null,
  pages: [{ id: 'main', label, entry: 'index.html', ...(after ? { sidebarPosition: 'after-inbox' } : {}) }]
})
const source = SourceDescriptor.parse({ provider: 'example', name: 'Example', settings: [], instances: [] })
const news = plugin('example.news', 'News', true)
const badge = { plugin: news.id, version: news.version, page: 'main', value: 8 }
const draw = () => renderToStaticMarkup(createElement(SidebarPageEntries))
const names = () => [...draw().matchAll(/<button [^>]*aria-label="([^"]+)"/g)].map((match) => match[1])

beforeEach(() => {
  setLocale('en')
  useWindow.setState(useWindow.getInitialState(), true)
})
afterEach(() => {
  for (const host of hostKeys()) removeHost(host)
})

it('keeps declaration order within each group and falls back to the original order without an inbox', () => {
  const host = fakeCore({}, ['plugin-pages', 'routines'])
  const plugins = [plugin('example.a', 'A'), news, plugin('example.b', 'B', true), plugin('example.c', 'C')]
  connected(HERE, { rpc: host.rpc, sources: [source], plugins })
  expect(names()).toEqual(['Inbox', 'News', 'B', 'Routines', 'A', 'C'])
  connected(HERE, { rpc: host.rpc, sources: [], plugins })
  expect(names()).toEqual(['Routines', 'A', 'News', 'B', 'C'])
  expect(host.asked).toEqual([])
})

it('takes the label, position and live badge only from the computer the entry opens', () => {
  const local = fakeCore({}, ['plugin-pages', 'plugin-badges', 'routines'])
  const remote = fakeCore({}, ['plugin-pages', 'plugin-badges'])
  connected(HERE, { rpc: local.rpc, sources: [source], plugins: [news] })
  connected(BOX, { rpc: remote.rpc, plugins: [plugin(news.id, 'Remote')] })
  receiveBadges(HERE, [], [badge])
  receiveBadges(BOX, [], [{ ...badge, value: 'error' }])
  chooseConfigurationHost(HERE)
  expect(names()).toEqual(['Inbox', 'News, 8', 'Routines'])
  expect(draw()).toContain('class="inbox-entry-count-digits">8</span>')
  chooseConfigurationHost(BOX)
  expect(names()).toEqual(['Inbox', 'Routines', 'Remote, error'])
  expect(draw()).toContain('class="inbox-entry-alert" aria-hidden="true">!</span>')
  for (const value of [2, 0, 3, null]) {
    receiveBadgesChange(BOX, { set: [], cleared: [], pages: [{ ...badge, value }] })
    expect(names().at(-1)).toBe(value ? `Remote, ${value}` : 'Remote')
    expect(draw().includes('inbox-entry-count')).toBe(Boolean(value))
  }
  receiveBadges(BOX, [], [{ ...badge, version: '0.9.0' }])
  expect(names().at(-1)).toBe('Remote')
  outOfReach(BOX)
  expect(names()).toEqual(['Inbox', 'News, 8', 'Routines'])
  forgetBadges(HERE)
  expect(names()).toEqual(['Inbox', 'News', 'Routines'])
  expect([...local.asked, ...remote.asked]).toEqual([])
})

it('shortens only the visible digits of large page counts and restores small counts', () => {
  connected(HERE, { rpc: fakeCore({}, ['plugin-pages', 'plugin-badges']).rpc, plugins: [news] })
  for (const [value, digits] of [[999, '999'], [1000, '999+'], [Number.MAX_SAFE_INTEGER, '999+'], [7, '7']] as const) {
    receiveBadgesChange(HERE, { set: [], cleared: [], pages: [{ ...badge, value }] })
    const html = draw()
    expect(html).toContain(`class="inbox-entry-count-digits">${digits}</span>`)
    expect(html).toContain(`aria-label="News, ${value}"`)
    expect(html).toContain(`title="News, ${value}"`)
  }
  receiveBadgesChange(HERE, { set: [], cleared: [], pages: [{ ...badge, value: null }] })
  expect(draw()).not.toContain('inbox-entry-count')
  expect(names()).toEqual(['News'])
})

it('loads once without opening a page, replays early changes and ignores a replaced connection', async () => {
  const host = fakeCore({ 'plugins.badges': () => ({ badges: [], pages: [badge] }) }, ['plugin-pages', 'plugin-badges'])
  connected(HERE, { rpc: host.rpc, plugins: [news] })
  let gone = false
  const listing = watchPluginBadges(HERE, host.rpc, () => gone)
  const push = (value: number) => host.rpc.receive(JSON.stringify({
    jsonrpc: '2.0', method: 'plugins.badgesChanged', params: { set: [], cleared: [], pages: [{ ...badge, value }] }
  }))
  push(4)
  await listing
  expect(names()).toEqual(['News, 4'])
  push(6)
  expect(names()).toEqual(['News, 6'])
  expect(host.methods()).toEqual(['plugins.badges'])
  gone = true
  forgetBadges(HERE)
  push(5)
  expect(names()).toEqual(['News'])
})
