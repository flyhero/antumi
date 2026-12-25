import { afterEach, expect, it, vi } from 'vitest'
import { createRpcClient, Squad, SquadRun, Task, type Conversation } from '@antumi/protocol'
import { desktopPetHandlesPermissions, startNotifications, startWindowNotifications } from './notifications'
import { usePreferences } from './preferences'
import { TEST_HOST, testCore } from './test-host'

afterEach(() => vi.unstubAllGlobals())

it('sends the live failure through the system notification bridge once and honors focus and preference', () => {
  const notify = vi.fn(async () => {})
  const focused = vi.fn(() => false)
  vi.stubGlobal('window', { antumi: { notify, setBadge: vi.fn(async () => {}), onNotificationClick: vi.fn() } })
  vi.stubGlobal('document', { hasFocus: focused })
  startNotifications(TEST_HOST)
  usePreferences.setState({ notifications: true })
  const rpc = createRpcClient(() => {})
  rpc.on('conversations.workFailed', (workFailure) => testCore.setState({ workFailure }))
  const conversationId = '21d98f36-e912-44ca-b990-bbac0f48895b'
  const event = (id: string) => rpc.receive(JSON.stringify({
    jsonrpc: '2.0', method: 'conversations.workFailed', params: { id, conversationId, kind: 'member', reason: 'model-unavailable' }
  }))
  event('a'.repeat(64))
  event('a'.repeat(64))
  focused.mockReturnValue(true)
  event('b'.repeat(64))
  focused.mockReturnValue(false)
  event('b'.repeat(64))
  usePreferences.setState({ notifications: false })
  event('c'.repeat(64))
  expect(notify).toHaveBeenCalledExactlyOnceWith(TEST_HOST, {
    title: 'Antumi', body: expect.stringMatching(/团队成员工作失败 · 模型服务不可用|team member’s work failed · Model service unavailable/), target: { kind: 'conversation', id: conversationId }
  })
})

it('opens a click only on the host it is of', async () => {
  vi.resetModules()
  const listeners: ((click: unknown) => void)[] = []
  vi.stubGlobal('window', { antumi: { notify: vi.fn(async () => {}), setBadge: vi.fn(async () => {}), onNotificationClick: (listener: (click: unknown) => void) => { listeners.push(listener); return () => {} } } })
  vi.stubGlobal('document', { hasFocus: () => true })
  const { registerHost, coreOf } = await import('./hosts')
  const { useWindow } = await import('./window-store')
  const { startNotifications: start, startWindowNotifications } = await import('./notifications')
  const task = (title: string) => Task.parse({ id: 't', title, details: '', status: 'running', repos: [], dependsOn: [], agent: 'claude', createdAt: 1, updatedAt: 1 })
  registerHost('ssh:a')
  registerHost('ssh:b')
  // Only b has it: a's own notifications must not answer for b.
  coreOf('ssh:b').setState({ tasks: { t: task('b') } })
  start('ssh:a')
  start('ssh:b')
  startWindowNotifications()
  const click = (host: string) => listeners.forEach((listener) => listener({ host, target: { kind: 'task', id: 't' } }))
  click('ssh:a')
  click('ssh:c')
  click('nowhere')
  expect(useWindow.getState().selectedId).toBeNull()
  click('ssh:b')
  expect(useWindow.getState().selectedId).toBe('t')
})

it('lets the desktop pet replace request popups only with its active permission bubble', () => {
  vi.stubGlobal('window', { antumi: { desktopPetSync: vi.fn() } })
  const before = usePreferences.getState()
  usePreferences.setState({ petMode: 'desktop', petShowPermissionBubble: true, petDnd: false, island: 'requests' })
  expect(desktopPetHandlesPermissions()).toBe(true)
  for (const patch of [{ petDnd: true }, { petShowPermissionBubble: false }, { petMode: 'off' as const }, { petMode: 'in-app' as const }, { island: 'always' as const }, { island: 'off' as const }]) {
    usePreferences.setState({ petMode: 'desktop', petShowPermissionBubble: true, petDnd: false, island: 'requests', ...patch })
    expect(desktopPetHandlesPermissions()).toBe(false)
  }
  usePreferences.setState(before, true)
})

it('suppresses duplicate request popups and preserves the DND fallback', () => {
  const requestPopup = vi.fn(async () => {})
  vi.stubGlobal('window', { antumi: { desktopPetSync: vi.fn(async () => {}), requestPopup } })
  vi.stubGlobal('document', { hasFocus: () => false })
  const beforePreferences = usePreferences.getState()
  const conversation: Conversation = { id: 'pending', title: 'Pending', titleLocked: false, agent: 'claude', sessionId: 's', workspacePath: '/w', projectPaths: [], managedWorkspace: true, createdAt: 1, updatedAt: 1, chat: { turn: 'idle' } }
  usePreferences.setState({ petMode: 'desktop', petShowPermissionBubble: true, petDnd: false, island: 'requests' })
  testCore.setState({ conversations: { pending: conversation } })
  startNotifications(TEST_HOST)
  startWindowNotifications()
  testCore.setState({ conversations: { pending: { ...conversation, chat: { turn: 'awaiting' } } } })
  expect(requestPopup).not.toHaveBeenCalled()
  testCore.setState({ conversations: { pending: conversation } })
  usePreferences.setState({ petDnd: true })
  testCore.setState({ conversations: { pending: { ...conversation, chat: { turn: 'awaiting' } } } })
  expect(requestPopup).toHaveBeenCalledExactlyOnceWith(true)
  usePreferences.setState(beforePreferences, true)
})

it('routes squad member blocking requests to the request popup when enabled and falls back to system notifications when unavailable', async () => {
  vi.resetModules()
  const { testCore: freshCore } = await import('./test-host')
  const { startNotifications: freshStart, startWindowNotifications: freshWindowStart } = await import('./notifications')
  const { usePreferences: freshPreferences } = await import('./preferences')
  const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
  const squad = Squad.parse({
    id: uuid(1), name: '研发团队', leaderId: uuid(2), archivedAt: null, createdAt: 0, updatedAt: 0,
    members: [
      { id: uuid(2), name: '队长', agent: 'claude', capability: 'readOnly' },
      { id: uuid(3), name: '后端开发', agent: 'codex', capability: 'develop' }
    ]
  })
  const memberId = uuid(11)
  const runId = uuid(20)
  const squadTask = Task.parse({ id: 'squad-task', title: '重构认证', details: '', status: 'running', repos: [], dependsOn: [], agent: 'claude', squadId: squad.id, conversationId: uuid(10), createdAt: 0, updatedAt: 0 })
  const squadRun = SquadRun.parse({
    id: runId, taskId: squadTask.id, squad, leaderConversationId: uuid(10), state: 'running', permissionMode: 'ask', allowBypass: false, summary: null, createdAt: 0, updatedAt: 0,
    works: [{ id: uuid(30), memberId: uuid(3), conversationId: memberId, instruction: '实现', capability: 'develop', state: 'running', result: null, error: null, delivered: false, createdAt: 0, updatedAt: 0 }]
  })
  const runningMember: Conversation = {
    id: memberId, title: '后端开发', titleLocked: true, agent: 'codex', sessionId: 's', workspacePath: '/w', projectPaths: [], managedWorkspace: true,
    createdAt: 1, updatedAt: 1, squadRunId: runId, chat: { turn: 'running' }
  }
  const approval = { requestId: 'req-1', kind: 'approval' as const, tool: 'Bash', title: 'pnpm test', decisions: ['allow' as const, 'deny' as const], open: 1 }
  const asyncQuestion = { requestId: 'req-2', kind: 'question' as const, tool: null, title: '异步提问', decisions: [], open: 1, async: true }

  const notify = vi.fn(async () => {})
  const requestPopup = vi.fn(async () => {})
  const setBadge = vi.fn(async () => {})
  vi.stubGlobal('window', { antumi: { notify, setBadge, onNotificationClick: vi.fn(), requestPopup, requestPopupMode: vi.fn(async () => {}), requestPopupAttention: vi.fn() } })
  vi.stubGlobal('document', { hasFocus: () => false })

  freshPreferences.setState({ notifications: true, island: 'requests', petMode: 'off' })
  freshCore.setState({ ...freshCore.getInitialState(), tasks: { [squadTask.id]: squadTask }, squadRuns: { [runId]: squadRun }, conversations: { [memberId]: runningMember } }, true)
  freshStart('local')
  freshWindowStart()

  // With request popup enabled: opens popup and suppresses duplicate waiting system notification.
  freshCore.setState((state) => ({ conversations: { ...state.conversations, [memberId]: { ...runningMember, chat: { turn: 'awaiting', request: approval } } } }))
  expect(requestPopup).toHaveBeenCalledExactlyOnceWith(true)
  expect(notify).not.toHaveBeenCalled()

  // Async question after a turn ends does not open the blocking request popup.
  freshCore.setState((state) => ({ conversations: { ...state.conversations, [memberId]: { ...runningMember, chat: { turn: 'idle', request: asyncQuestion } } } }))
  expect(requestPopup).toHaveBeenCalledTimes(1)

  // With request popup turned off: preserves background system notification pointing directly to the member conversation.
  freshCore.setState((state) => ({ conversations: { ...state.conversations, [memberId]: runningMember } }))
  freshPreferences.setState({ island: 'off' })
  freshCore.setState((state) => ({ conversations: { ...state.conversations, [memberId]: { ...runningMember, chat: { turn: 'awaiting', request: { ...approval, requestId: 'req-3' } } } } }))
  expect(notify).toHaveBeenCalledExactlyOnceWith('local', expect.objectContaining({
    title: '研发团队',
    target: { kind: 'conversation', id: memberId }
  }))
})
