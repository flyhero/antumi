import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { HostKey } from '../../shared/backend-location'
import { AgentsView } from './components/AgentProfiles'
import { ConfigurationHostPicker, HostPicker, PluginPageHostPicker } from './components/HostPicker'
import { WorktreeManager } from './components/WorktreeManager'
import { HostScope } from './host-scope'
import { hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { tellHosts, told } from './test-hosts-told'
import { renderToStaticMarkup } from './test-host'
import { BOX, connected, fakeCore, HERE, outOfReach } from './test-two-hosts'
import { useWorktrees } from './worktree-store'
import { useWindow } from './window-store'

vi.hoisted(() => {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('window', { antumi: undefined, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
})
vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})

const on = (host: HostKey, element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(HostScope, { host }, element))

beforeEach(() => {
  setLocale('en')
  useWindow.setState(useWindow.getInitialState(), true)
  connected(HERE, { rpc: fakeCore({}, ['agent-profiles', 'squads', 'worktrees']).rpc })
  connected(BOX, { rpc: fakeCore({}, ['agent-profiles', 'squads', 'worktrees']).rpc })
  tellHosts(told(HERE), told(BOX))
})
afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

it('names the one chosen and how it stands', () => {
  const button = on(HERE, createElement(HostPicker, { value: BOX, onChange: () => {} }))
  expect(button).toContain('aria-label="Computer: box · Connected"')
  expect(button).toContain('data-level="ok"')
  expect(button).toContain('aria-haspopup="menu"')
  tellHosts(told(HERE), told(BOX, 'failed'))
  expect(on(HERE, createElement(HostPicker, { value: BOX, onChange: () => {} }))).toContain('data-level="danger"')
})

it('is not there with one computer to choose, or with one that has what is chosen for', () => {
  expect(on(HERE, createElement(HostPicker, { value: HERE, among: (host) => host === HERE, onChange: () => {} }))).toBe('')
  tellHosts(told(HERE), told(BOX, 'off', { on: false }))
  expect(on(HERE, createElement(HostPicker, { value: HERE, onChange: () => {} }))).toBe('')
  expect(on(HERE, createElement(ConfigurationHostPicker))).toBe('')
})

it.each(['profiles', 'squads'] as const)('has the choice beside the title of the %s page', (agentProfilesTab) => {
  useWindow.setState({ section: 'squads', agentProfilesTab })
  expect(on(BOX, createElement(AgentsView))).toMatch(/<h2>[^<]*<\/h2><span class="configuration-host"><button[^>]*aria-label="Computer: box/)
  // Making or changing one is of the computer it was begun on.
  useWindow.setState({ agentProfilesTab: 'squads', squadDraft: true })
  const editor = on(BOX, createElement(AgentsView))
  expect(editor).not.toContain('configuration-host')
  expect(editor).toMatch(/<\/h2><span class="configuration-mark">.*?box/)
})

it('keeps the choice on the agents page of one out of reach, and says how it stands', () => {
  outOfReach(BOX)
  tellHosts(told(HERE), told(BOX, 'interrupted'))
  useWindow.setState({ section: 'squads' })
  const page = on(BOX, createElement(AgentsView))
  expect(page).toContain('configuration-host')
  expect(page).toContain('box can’t be reached')
})

it('has the choice on the worktrees page', () => {
  expect(on(BOX, createElement(WorktreeManager))).toContain('<h2>Worktrees and temporary folders</h2><span class="configuration-host">')
})

it('keeps managed and external worktree sizes separate in one summary', () => {
  const entry = {
    path: '/antumi/worktrees/app', repo: '/code/app', branch: 'feature', taskId: null, planning: false,
    changes: 0, unmerged: null, alone: false, inUse: false, locked: false, touchedAt: 0, size: 2048
  }
  useWorktrees.of(BOX).setState({ list: [entry], external: [{ ...entry, path: '/elsewhere/app', place: 'elsewhere', size: 4096 }] })
  const page = on(BOX, createElement(WorktreeManager))
  expect(page).toContain('Antumi · 1 total · 2 KB')
  expect(page).toContain('External · 1 · 4 KB')
  expect(page).toContain('data-tooltip="External worktrees are not selected by default')
  expect(page).toContain('Loaded 2 folders')
})

it('offers progress and ignored file review only on the Git row overlapping history', () => {
  connected(BOX, { rpc: fakeCore({}, ['worktrees', 'agent-temp', 'storage-progress', 'worktree-safe-clean', 'worktree-outputs']).rpc })
  const path = '/elsewhere/app'
  useWorktrees.of(BOX).setState({ list: [], after: path, next: 1, external: [{
    path, repo: '/code/app', branch: 'feature', taskId: null, planning: false, changes: 0, unmerged: null,
    alone: false, inUse: false, locked: false, touchedAt: 0, size: null, place: 'elsewhere', counting: false,
    externalId: 'ticket', protected: 'worktree-ignored', ignoredPath: 'dist/', measurementId: 'id',
    measurementDeferred: true, partialBytes: 4096, scanned: 2
  }], temps: [{ id: 'entry', path, agent: null, owner: null, sessionId: null, createdAt: 0, endedAt: null, blocker: 'history', size: 9999 }] })
  const page = on(BOX, createElement(WorktreeManager))
  expect(page.match(/class="worktree-row"/g)).toHaveLength(1)
  for (const text of ['Continue counting', '2 entries checked', '≥4 KB', 'Forget entry', 'Review ignored files', 'dist/',
    'Next page of worktrees', 'Next page of temporary folders']) expect(page).toContain(text)
})

it('counts and loads no worktrees of a computer that cannot be asked', () => {
  expect(on(BOX, createElement(WorktreeManager))).toContain('Loading')
  outOfReach(BOX)
  const page = on(BOX, createElement(WorktreeManager))
  expect(page).toContain('host-away')
  expect(page).not.toMatch(/Loading|0 total/)
})

it('offers a plugin page only of the computers that have the plugin', () => {
  expect(on(BOX, createElement(PluginPageHostPicker, { plugin: 'news', page: 'main' }))).toBe('')
})
