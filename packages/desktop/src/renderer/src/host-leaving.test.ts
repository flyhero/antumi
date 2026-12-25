import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeAllOf } from './host-leaving'
import { startHostConnection } from './core-store'
import { coreOf, hostKeys, onHostLeaving, perHost, registerHost, removeHost } from './hosts'
import { startInboxSeen } from './inbox-news'
import { startDisabledAgentsMirror } from './installed-agents'
import { startNotifications } from './notifications'
import { usePreferences } from './preferences'
import { startProjectColorsMirror } from './project-colors'
import { BOX, byId, chat, connected, discussion, HERE, task, uuid } from './test-two-hosts'
import { startUnattendedWidenedNotice } from './unattended-widened'
import { startUnsavedEditRetries } from './unsaved-edits'
import { startWebFiles } from './web-files'
import { openConversationDraft } from './core-store'
import { openNewTask, openPluginPage, setGitLocation, setSettingsOpen, togglePluginPanel, useWindow } from './window-store'
import { startWorktreeUpdates } from './worktree-store'

vi.mock('./core-endpoint', async (original) => ({ ...await original<typeof import('./core-endpoint')>(), resolveCoreEndpoint: vi.fn(async () => null) }))

let off = () => {}
const listening = new Map<string, number>()
const heard = (change: number) => (type: string) => { listening.set(type, (listening.get(type) ?? 0) + change) }

beforeEach(() => {
  vi.useFakeTimers()
  listening.clear()
  vi.stubGlobal('window', { addEventListener: heard(1), removeEventListener: heard(-1), antumi: { notify: () => {}, putWebFiles: async () => {} } })
  vi.stubGlobal('document', { hidden: false, hasFocus: () => true })
  useWindow.setState(useWindow.getInitialState(), true)
  usePreferences.setState(usePreferences.getInitialState(), true)
  off = onHostLeaving(closeAllOf)
  connected(HERE, { conversations: byId(chat(1, 'Here')), tasks: byId(task(2, 'Task here')) })
  connected(BOX, { conversations: byId(chat(3, 'Box')), tasks: byId(task(4, 'Task there')), discussions: byId(discussion(5, 'Group there')) })
})
afterEach(() => {
  off()
  for (const host of hostKeys()) removeHost(host)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// As main.tsx starts them.
const everything = (host: typeof BOX) => [
  startHostConnection, startUnsavedEditRetries, startWorktreeUpdates, startWebFiles, startNotifications, startInboxSeen,
  startDisabledAgentsMirror, startUnattendedWidenedNotice, startProjectColorsMirror
].map((start) => start(host))

it('leaves no timer, listener or subscription of a host that went, however often it comes back', async () => {
  const store = coreOf(BOX)
  let subscribed = 0
  const subscribe = store.subscribe
  store.subscribe = (listener) => {
    subscribed += 1
    const end = subscribe(listener)
    let ended = false
    return () => {
      if (!ended) subscribed -= 1
      ended = true
      end()
    }
  }
  const timers = vi.getTimerCount()
  for (let time = 0; time < 3; time++) {
    const stops = everything(BOX)
    await vi.advanceTimersByTimeAsync(0)
    expect(subscribed).toBeGreaterThan(0)
    expect(vi.getTimerCount()).toBeGreaterThan(timers)
    stops.forEach((stop) => stop())
    await vi.advanceTimersByTimeAsync(0)
    expect(subscribed).toBe(0)
    expect(vi.getTimerCount()).toBe(timers)
    expect([...listening].filter(([, count]) => count !== 0)).toEqual([])
  }
})

it('closes what of it the window shows, and leaves the rest', () => {
  usePreferences.setState({ splitPanes: [uuid(1), uuid(3)] })
  useWindow.setState({
    section: 'conversations', selectedConversationId: uuid(3), selectedId: uuid(4), selectedDiscussionId: uuid(5), taskLaunchId: uuid(4),
    lastHost: BOX, configurationHost: BOX, inboxTab: { host: BOX, key: 'jira' }, panelWindowHosts: { files: BOX, git: HERE }
  })
  setGitLocation(BOX, '/code/app', '/code/app')
  togglePluginPanel(BOX, 'a.one', 'ci')
  togglePluginPanel(HERE, 'a.one', 'logs')

  removeHost(BOX)
  expect(usePreferences.getState().splitPanes).toEqual([])
  expect(useWindow.getState()).toMatchObject({
    selectedConversationId: uuid(1), selectedId: null, selectedDiscussionId: null, taskLaunchId: null, lastHost: HERE, configurationHost: null,
    inboxTab: null, gitLocation: null, panelWindowHosts: { git: HERE }, utilityPanelOrder: ['plugin:a.one:logs']
  })
  // Nothing in what the window keeps names it any more.
  expect(JSON.stringify(useWindow.getState())).not.toContain(BOX)
})

it('closes a draft, a new task and a plugin page of it', () => {
  openConversationDraft(BOX, ['/code/app'])
  openNewTask(BOX, null)
  removeHost(BOX)
  expect(useWindow.getState()).toMatchObject({ conversationDraft: false, conversationDraftHost: null, newTaskOpen: false, newTaskHost: null })
  registerHost(BOX)
  openPluginPage(BOX, 'a.one', 'page')
  removeHost(BOX)
  expect(useWindow.getState().pluginPage).toBeNull()
})

it('stays in settings, where it is switched off, when a draft of it lies behind', () => {
  openConversationDraft(BOX, ['/code/app'])
  setSettingsOpen(true, 'backend')
  removeHost(BOX)
  expect(useWindow.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'backend', conversationDraft: false })
  setSettingsOpen(false)
  expect(useWindow.getState()).toMatchObject({ settingsOpen: false, overviewOpen: true })
})

it('leaves what is open on another host when one goes', () => {
  useWindow.setState({ section: 'tasks', selectedId: uuid(2), selectedConversationId: uuid(1), lastHost: HERE })
  removeHost(BOX)
  expect(useWindow.getState()).toMatchObject({ section: 'tasks', selectedId: uuid(2), selectedConversationId: uuid(1), lastHost: HERE })
})

it('starts with nothing of it when it is back', () => {
  const end = vi.fn()
  const notes = perHost((): string[] => [], end)
  notes(BOX).push('old')
  removeHost(BOX)
  expect(end).toHaveBeenCalledExactlyOnceWith(['old'])
  registerHost(BOX)
  expect(notes(BOX)).toEqual([])
  expect(coreOf(BOX).getState()).toMatchObject({ conversations: {}, tasks: {}, rpc: null })
})
