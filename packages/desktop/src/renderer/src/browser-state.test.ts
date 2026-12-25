import { beforeEach, describe, expect, it } from 'vitest'
import { Task, type BrowserTab } from '@antumi/protocol'
import { ALL_TABS, followedBrowserScope, dockScope, dockTabs, fileUrl, firstBrowserCall, focusBrowserTab, receiveAllBrowserTabs, receiveBrowserTabs, selectAfter, selectBrowserTab, useBrowserDetour, useBrowserTabs, USER_TABS } from './browser-state'
import { openConversationDraft, selectConversation, selectTask } from './core-store'
import { setTerminalMaximized, useWindow } from './window-store'
import { TEST_HOST, testCore } from './test-host'

const tab = (id: string, active = false): BrowserTab => ({ id, conversationId: 'c', url: 'http://localhost/', title: '', loading: false, active, userDriving: false, agentActing: false, viewport: null, createdAt: 1 })

beforeEach(() => {
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  useBrowserTabs.of(TEST_HOST).setState({}, true)
  useBrowserDetour.of(TEST_HOST).setState({ detour: null })
})

describe('selectAfter', () => {
  it('keeps the selection while its tab is open, else follows the agent, else the newest', () => {
    expect(selectAfter(undefined, [tab('a'), tab('b', true)]).selectedId).toBe('b')
    expect(selectAfter({ tabs: [], selectedId: 'a' }, [tab('a'), tab('b', true)]).selectedId).toBe('a')
    expect(selectAfter({ tabs: [], selectedId: 'gone' }, [tab('a'), tab('b')]).selectedId).toBe('b')
    expect(selectAfter({ tabs: [], selectedId: 'a' }, []).selectedId).toBeNull()
  })

  it('keeps nothing when the list is empty, even for a personal tab', () => {
    expect(selectAfter({ tabs: [], selectedId: 'p' }, [], [tab('p')]).selectedId).toBeNull()
  })
})

describe('the scope of every tab', () => {
  it('keeps the user\'s own tabs and each conversation\'s apart, and all of them together', () => {
    receiveAllBrowserTabs(TEST_HOST, [{ ...tab('a'), conversationId: 'c1' }, { ...tab('u'), conversationId: null }])
    expect(useBrowserTabs.of(TEST_HOST).getState()['c1']?.tabs.map((each) => each.id)).toEqual(['a'])
    expect(useBrowserTabs.of(TEST_HOST).getState()[USER_TABS]?.tabs.map((each) => each.id)).toEqual(['u'])
    expect(useBrowserTabs.of(TEST_HOST).getState()[ALL_TABS]?.tabs.map((each) => each.id)).toEqual(['a', 'u'])
    receiveBrowserTabs(TEST_HOST, 'c1', [])
    expect(useBrowserTabs.of(TEST_HOST).getState()[ALL_TABS]?.tabs.map((each) => each.id)).toEqual(['u'])
    expect(useBrowserTabs.of(TEST_HOST).getState()[ALL_TABS]?.selectedId).toBe('u')
  })
})

describe('the docked browser follows navigation', () => {
  const selectedTab = () => useBrowserTabs.of(TEST_HOST).getState()[followedBrowserScope(TEST_HOST)]?.selectedId ?? null
  const panelSelectedTab = () => dockTabs(useBrowserTabs.of(TEST_HOST).getState(), followedBrowserScope(TEST_HOST)).selectedId
  const personalTab = { ...tab('personal', true), conversationId: null }

  it('restores the selected tab across conversation and development entries', () => {
    const task = Task.parse({ id: 'task', title: 'Task', details: '', status: 'running', agent: 'claude', repos: [], dependsOn: [], conversationId: 'task-chat', createdAt: 0, updatedAt: 0 })
    testCore.setState({ tasks: { [task.id]: task } })
    const tabs = [tab('first', true), tab('second'), { ...tab('task-page', true), conversationId: 'task-chat' }]
    receiveAllBrowserTabs(TEST_HOST, tabs)
    selectConversation('c')
    expect(selectedTab()).toBe('first')
    selectBrowserTab(TEST_HOST, 'c', 'second')
    selectTask(task.id)
    expect(selectedTab()).toBe('task-page')
    selectConversation('without-tabs')
    expect(selectedTab()).toBeNull()
    receiveBrowserTabs(TEST_HOST, 'task-chat', [{ ...tab('background'), conversationId: 'task-chat' }])
    expect(selectedTab()).toBeNull()
    receiveAllBrowserTabs(TEST_HOST, tabs)
    selectConversation('c')
    expect(selectedTab()).toBe('second')
    openConversationDraft(TEST_HOST)
    expect(selectedTab()).toBeNull()
  })

  it('keeps a personal tab showing where a chat has none of its own', () => {
    selectConversation('c')
    focusBrowserTab(TEST_HOST, 'personal')
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal'), conversationId: null }])
    expect(panelSelectedTab()).toBe('personal')
    selectConversation('other')
    expect(panelSelectedTab()).toBe('personal')
    selectConversation('c')
    expect(panelSelectedTab()).toBe('personal')
    receiveBrowserTabs(TEST_HOST, null, [])
    expect(panelSelectedTab()).toBeNull()
  })

  it('shows a chat\'s own tab ahead of a personal one', () => {
    receiveAllBrowserTabs(TEST_HOST, [
      { ...tab('personal', true), conversationId: null },
      { ...tab('own', true), conversationId: 'c' }
    ])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('own')
    selectConversation('empty')
    expect(panelSelectedTab()).toBe('personal')
  })

  it('remembers the personal tab the user picked in a chat', () => {
    receiveAllBrowserTabs(TEST_HOST, [
      { ...tab('p1', true), conversationId: null },
      { ...tab('p2'), conversationId: null }
    ])
    selectConversation('c')
    selectBrowserTab(TEST_HOST, 'c', 'p2')
    selectConversation('other')
    expect(panelSelectedTab()).toBe('p2')
  })

  it('keeps the user\'s own tab in view when the chat\'s first tab arrives', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('personal')
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('agent', true), conversationId: 'c' }])
    expect(panelSelectedTab()).toBe('personal')
    expect(dockTabs(useBrowserTabs.of(TEST_HOST).getState(), 'c').tabs.map((each) => each.id)).toEqual(['agent', 'personal'])
  })

  it('keeps the personal tab when the chat\'s first tab arrives after an empty list', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    receiveBrowserTabs(TEST_HOST, 'c', [])
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('agent', true), conversationId: 'c' }])
    expect(panelSelectedTab()).toBe('personal')
  })

  it('follows the personal tab the user picked last once an empty chat gets none', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('p1', true), conversationId: null }, { ...tab('p2'), conversationId: null }])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('p1')
    receiveBrowserTabs(TEST_HOST, 'c', [])
    selectConversation('other')
    selectBrowserTab(TEST_HOST, 'other', 'p2')
    selectConversation('c')
    expect(panelSelectedTab()).toBe('p2')
  })

  it('follows the personal tab picked elsewhere once the chat\'s own tabs all close', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    receiveAllBrowserTabs(TEST_HOST, [
      { ...tab('own', true), conversationId: 'c' },
      { ...tab('p1', true), conversationId: null },
      { ...tab('p2'), conversationId: null }
    ])
    selectConversation('c')
    selectBrowserTab(TEST_HOST, 'c', 'p1')
    selectBrowserTab(TEST_HOST, 'other', 'p2')
    receiveBrowserTabs(TEST_HOST, 'c', [])
    expect(panelSelectedTab()).toBe('p2')
  })

  it('follows the chat\'s own tab once the user picks it', () => {
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('agent', true), conversationId: 'c' }])
    selectBrowserTab(TEST_HOST, 'c', 'agent')
    expect(panelSelectedTab()).toBe('agent')
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('agent', true), conversationId: 'c' }, { ...tab('agent-2', true), conversationId: 'c' }])
    expect(panelSelectedTab()).toBe('agent')
  })

  it('shows the chat\'s own tab when its first tab arrives while the panel is closed', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('personal')
    useWindow.setState({ browserPanelOpen: false })
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('agent', true), conversationId: 'c' }])
    useWindow.setState({ browserPanelOpen: true })
    expect(panelSelectedTab()).toBe('agent')
  })

  it.each([
    ['a notification', (agent: BrowserTab) => receiveBrowserTabs(TEST_HOST, 'c', [agent])],
    ['the full list', (agent: BrowserTab) => receiveAllBrowserTabs(TEST_HOST, [personalTab, agent])]
  ] as const)('shows the chat’s first tab received through %s while another panel is maximized', (_source, receive) => {
    useWindow.setState({ browserPanelOpen: true, terminalPanelOpen: true, utilityPanelOrder: ['browser', 'terminal'] })
    receiveBrowserTabs(TEST_HOST, null, [personalTab])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('personal')
    setTerminalMaximized(true)
    receive(tab('agent', true))
    setTerminalMaximized(false)
    expect(panelSelectedTab()).toBe('agent')
  })

  // The app hides the dock when detaching; the flag pair pins the extra guard.
  it('shows the chat\'s own tab when the browser is in a window of its own', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('personal')
    useWindow.setState({ panelWindows: ['browser'] })
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('agent', true), conversationId: 'c' }])
    useWindow.setState({ panelWindows: [] })
    expect(panelSelectedTab()).toBe('agent')
  })

  it('falls back to the chat\'s tab once the personal tab closes', () => {
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('agent', true), conversationId: 'c' }])
    receiveBrowserTabs(TEST_HOST, null, [])
    expect(panelSelectedTab()).toBe('agent')
  })

  it('shows the active tab among the user\'s own with no chat selected', () => {
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('p1'), conversationId: null }, { ...tab('p2', true), conversationId: null }])
    expect(dockTabs(useBrowserTabs.of(TEST_HOST).getState(), USER_TABS).selectedId).toBe('p2')
    expect(dockTabs(useBrowserTabs.of(TEST_HOST).getState(), USER_TABS).tabs.map((each) => each.id)).toEqual(['p1', 'p2'])
  })

  it('follows a background chat\'s own first tab', () => {
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('personal')
    receiveBrowserTabs(TEST_HOST, 'other', [{ ...tab('agent-other', true), conversationId: 'other' }])
    expect(useBrowserTabs.of(TEST_HOST).getState()['other']?.selectedId).toBe('agent-other')
    selectConversation('other')
    expect(panelSelectedTab()).toBe('agent-other')
  })

  it('keeps the shown tab when the full watch answers again', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('personal', true), conversationId: null }])
    selectConversation('c')
    expect(panelSelectedTab()).toBe('personal')
    receiveAllBrowserTabs(TEST_HOST, [{ ...tab('agent', true), conversationId: 'c' }, { ...tab('personal', true), conversationId: null }])
    expect(panelSelectedTab()).toBe('personal')
  })

  it('keeps the personal tab picked in a chat that has its own', () => {
    receiveAllBrowserTabs(TEST_HOST, [
      { ...tab('own', true), conversationId: 'c' },
      { ...tab('personal', true), conversationId: null }
    ])
    selectConversation('c')
    selectBrowserTab(TEST_HOST, 'c', 'personal')
    receiveBrowserTabs(TEST_HOST, 'c', [{ ...tab('own', true), conversationId: 'c' }, { ...tab('own-2', true), conversationId: 'c' }])
    expect(panelSelectedTab()).toBe('personal')
  })

  it('does not merge the user\'s tabs into their own or all scope', () => {
    receiveAllBrowserTabs(TEST_HOST, [{ ...tab('a'), conversationId: 'c1' }, { ...tab('u'), conversationId: null }])
    expect(dockTabs(useBrowserTabs.of(TEST_HOST).getState(), USER_TABS).tabs.map((each) => each.id)).toEqual(['u'])
    expect(dockTabs(useBrowserTabs.of(TEST_HOST).getState(), ALL_TABS).tabs.map((each) => each.id)).toEqual(['a', 'u'])
  })

  it('applies a delayed tab selection to its owner even after the user switches away', () => {
    selectConversation('c')
    focusBrowserTab(TEST_HOST, 'requested')
    selectConversation('other')
    receiveBrowserTabs(TEST_HOST, 'c', [tab('active', true), tab('requested')])
    expect(selectedTab()).toBeNull()
    selectConversation('c')
    expect(selectedTab()).toBe('requested')
  })

  it('remembers a personal tab asked for by name before its list arrives', () => {
    useWindow.setState({ browserPanelOpen: true, utilityPanelOrder: ['browser'] })
    selectConversation('c')
    focusBrowserTab(TEST_HOST, 'p2')
    receiveBrowserTabs(TEST_HOST, null, [{ ...tab('p1', true), conversationId: null }, { ...tab('p2'), conversationId: null }])
    expect(panelSelectedTab()).toBe('p2')
    selectConversation('other')
    expect(panelSelectedTab()).toBe('p2')
  })

  it('shows another chat\'s tab asked for by name until the user moves on', () => {
    receiveAllBrowserTabs(TEST_HOST, [tab('mine'), { ...tab('theirs'), conversationId: 'x' }])
    selectConversation('c')
    focusBrowserTab(TEST_HOST, 'theirs')
    expect(dockScope(useWindow.getState(), testCore.getState(), useBrowserDetour.of(TEST_HOST).getState().detour)).toBe('x')
    expect(useBrowserTabs.of(TEST_HOST).getState()['x']?.selectedId).toBe('theirs')
    selectConversation('other')
    selectConversation('c')
    expect(dockScope(useWindow.getState(), testCore.getState(), useBrowserDetour.of(TEST_HOST).getState().detour)).toBe('c')
    expect(selectedTab()).toBe('mine')
  })
})

describe('firstBrowserCall', () => {
  it('names the first browser call still running, and nothing for finished history', () => {
    expect(firstBrowserCall([{ kind: 'tool', name: 'mcp__antumi__browser_navigate', status: 'done', stageId: 's', id: 't:1' }])).toBeNull()
    expect(firstBrowserCall([{ kind: 'tool', name: 'Bash', status: 'running', stageId: 's', id: 't:1' }, { kind: 'tool', name: 'antumi.browser_click', status: 'running', stageId: 's', id: 't:2' }])).toBe('s/t:2')
  })
})

describe('fileUrl', () => {
  it('names a local file the way the browser opens it, keeping a # or a space part of the name', () => {
    expect(fileUrl('/tmp/demo/index.html')).toBe('file:///tmp/demo/index.html')
    expect(fileUrl('/Users/me/My Site/#1.html')).toBe('file:///Users/me/My%20Site/%231.html')
    expect(fileUrl('C:\\Users\\me\\My Site\\index.html')).toBe('file:///C:/Users/me/My%20Site/index.html')
  })
})
