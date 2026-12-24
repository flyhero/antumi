import './test-dom'
import { createElement, type ReactElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { ConversationDraft } from './components/ConversationDraft'
import { DiscussionDraft } from './components/DiscussionDraft'
import { NewTaskDialog } from './components/NewTaskDialog'
import { openQuickAdd, TaskQuickAdd } from './components/TaskQuickAdd'
import type { MovedPicks, MovedTask } from './host-change'
import { HostScope } from './host-scope'
import { hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { renderToStaticMarkup } from './test-host'
import { tellHosts, told } from './test-hosts-told'
import { BOX, connected, fakeCore, HERE } from './test-two-hosts'
import { useWindow } from './window-store'

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})
vi.mock('./components/MarkdownEditor', () => ({
  MarkdownEditor: ({ value }: { value: string }) => createElement('textarea', { defaultValue: value })
}))

const FEATURES = ['agent-profiles', 'chat-options', 'conversation-worktrees', 'discussions', 'model-providers', 'source-investigate', 'squads']
const claude = { checkedAt: 1, searchPath: [], checks: [{ tool: 'claude' as const, status: 'ok' as const, version: '1', path: '/bin/claude', signedIn: true }] }
const onBox = (element: ReactElement) => renderToStaticMarkup(createElement(HostScope, { host: BOX }, element))
const chooser = /<button[^>]*aria-label="Runtime location: box · Connected"[^>]*>/

beforeEach(() => {
  setLocale('en')
  useWindow.setState(useWindow.getInitialState(), true)
  for (const host of [HERE, BOX]) connected(host, { rpc: fakeCore({}, FEATURES).rpc, environment: claude })
  tellHosts(told(HERE), told(BOX))
})
afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

const route = { was: 'Codex · gpt', agent: 'codex' as const, changed: true, model: null, effort: null, tier: null, account: false }
const picks: MovedPicks = {
  from: HERE, projects: 'app', route,
  mode: null, rules: null, worktree: false, branch: null, left: ['notes.md']
}
const draftPage = (moved?: MovedPicks) => {
  useWindow.setState({
    section: 'conversations', conversationDraft: true, conversationDraftHost: BOX,
    ...(moved ? { conversationDraftCarry: { text: '', projects: [], agent: 'claude', model: null, moved } } : {})
  })
  return onBox(createElement(ConversationDraft))
}

it('has the computer first in the chips of a new conversation, a group chat, a task and the quick add', () => {
  expect(draftPage()).toMatch(new RegExp(`class="chat-dock-header chat-draft-projects"[^>]*>${chooser.source}`))
  expect(onBox(createElement(DiscussionDraft, { from: null }))).toMatch(chooser)
  useWindow.setState({ newTaskOpen: true, newTaskHost: BOX })
  expect(onBox(createElement(NewTaskDialog))).toMatch(chooser)
  openQuickAdd(BOX)
  expect(onBox(createElement(TaskQuickAdd, { onCreated: () => {} }))).toMatch(chooser)
})

it('says what a conversation set to another computer lost, beside what it is now', () => {
  expect(draftPage()).not.toContain('host-changed')
  const page = draftPage(picks)
  expect(page).toMatch(/class="host-changed"[^>]*title="[^"]*app[^"]*"/)
  expect(page).toMatch(/class="host-changed"[^>]*title="[^"]*Codex · gpt[^"]*"/)
  expect(page).toContain('notes.md')
  // What is there as it was says nothing.
  expect(draftPage({ ...picks, projects: null, route: { ...route, agent: 'claude', changed: false }, left: [] })).not.toContain('host-changed')
})

it('says it of a task too', () => {
  const moved: MovedTask = { images: [], provider: null, expanded: false, createMore: false, projects: 'app', executor: 'Core team', providerWas: null, dependencies: true }
  useWindow.setState({ newTaskOpen: true, newTaskHost: BOX, newTaskDraft: { title: 'A task', repos: [], agent: 'claude', moved } })
  const dialog = onBox(createElement(NewTaskDialog))
  expect(dialog.match(/class="host-changed"/g)).toHaveLength(2)
  expect(dialog).toContain('Core team')
  expect(dialog).toContain('A task')
})

it('keeps an issue on the computer it was found on', () => {
  useWindow.setState({ conversationDraftIssue: { provider: 'jira', instance: 'default', source: 'Jira', key: 'A-1', title: 'Issue', url: 'https://jira.example.com/A-1' } })
  const locked = draftPage().match(chooser)?.[0]
  expect(locked).toContain('disabled')
  expect(locked).toContain('title="This issue’s source is set up on box, so it’s worked on there."')
})
