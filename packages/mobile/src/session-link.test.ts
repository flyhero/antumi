import { beforeAll, describe, expect, it, vi } from 'vitest'
import { base64Url, createRpcClient, type Conversation } from '@antumi/protocol'
import type { MobileConnection, MobileConnectOptions } from '@antumi/protocol/mobile'
import type { NotificationTarget } from './conversation-notifications'

type ServiceEvent = { owner: number; type: 'started' | 'stopped' | 'network' }
const native = vi.hoisted(() => ({
  available: true, start: vi.fn(async (_owner: number) => true), stop: vi.fn(), later: vi.fn(),
  event: (_event: ServiceEvent) => {},
  listen(onEvent: (event: ServiceEvent) => void) { this.event = onEvent }
}))
const app = vi.hoisted(() => ({
  currentState: 'active', listeners: new Set<(state: string) => void>(),
  addEventListener(_name: string, onChange: (state: string) => void) {
    this.listeners.add(onChange)
    return { remove: () => this.listeners.delete(onChange) }
  }
}))
const notices = vi.hoisted(() => ({
  available: true, show: vi.fn(), clear: vi.fn(), take: vi.fn(async (): Promise<NotificationTarget | null> => null),
  tap: () => {},
  listen(onTap: () => void) { this.tap = onTap; return { remove: () => { this.tap = () => {} } } }
}))
const transport = vi.hoisted(() => vi.fn<(options: MobileConnectOptions) => Promise<MobileConnection>>())
vi.mock('react-native', () => ({ AppState: app, Platform: { OS: 'android' } }))
vi.mock('expo-application', () => ({ nativeApplicationVersion: '0.1' }))
vi.mock('expo-device', () => ({ deviceName: 'Phone' }))
vi.mock('expo-crypto', () => ({}))
vi.mock('./android-connection', () => ({ androidNotices: notices, backgroundService: native, scheduleLink: native.later }))
vi.mock('@antumi/protocol/mobile', async (importOriginal) => ({ ...await importOriginal<typeof import('@antumi/protocol/mobile')>(), connectMobile: transport }))
vi.mock('./storage', () => ({
  phoneKey: vi.fn(async () => ({})), loadComputers: vi.fn(async () => []), loadSettings: vi.fn(async () => ({ lock: false, backgroundConnection: false, conversationAlerts: false })),
  readCache: vi.fn(async () => ({ conversations: [], chats: {} })), saveComputers: vi.fn(async () => {}), saveSettings: vi.fn(async () => {}),
  dropCache: vi.fn(), writeCache: vi.fn(async () => {})
}))

import { boot, connect, disconnect, setBackgroundConnection, setConversationAlerts, startNotificationRouting, unlock, useSession } from './session'
import { reset, useNavigation } from './navigation'

const computer = { key: base64Url.encode(new Uint8Array(32)), name: 'Computer', port: 8000, hosts: ['localhost'], bridges: [], deviceId: 'phone', access: 'view' as const, pairedAt: 1, lastOnlineAt: null }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function link() {
  const close = vi.fn()
  const call = vi.fn(async () => [])
  const ended = deferred<string>()
  const connection: MobileConnection = {
    welcome: { type: 'welcome', computer: computer.name, deviceId: 'phone', access: 'view', serverVersion: '0.1', features: [] },
    url: 'ws://localhost:8000/', close, closed: ended.promise, on: () => () => {}, call: call as MobileConnection['call'], receive: vi.fn(), failAll: vi.fn()
  }
  return { connection, call, close, ended }
}

function foreground(state: 'active' | 'background') {
  app.currentState = state
  app.listeners.forEach((listener) => listener(state))
}

beforeAll(async () => {
  native.later.mockImplementation((callback: () => void, delay: number) => {
    const handle = setTimeout(callback, delay)
    return () => clearTimeout(handle)
  })
  await boot()
  useSession.setState({ computers: [computer] })
})

describe('phone link ownership', () => {
  it('cancels a handshake and ignores later foreground events after manual disconnect', async () => {
    const pending = deferred<MobileConnection>()
    transport.mockReturnValueOnce(pending.promise)
    const connecting = connect(computer.key)
    await vi.waitFor(() => expect(useSession.getState().status).toBe('connecting'))
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1))
    await disconnect()
    expect(transport.mock.calls[0]![0].signal?.aborted).toBe(true)
    const late = link()
    pending.resolve(late.connection)
    await connecting
    foreground('background')
    foreground('active')
    expect(late.close).toHaveBeenCalledOnce()
    expect(transport).toHaveBeenCalledTimes(1)
    expect(useSession.getState().status).toBe('disconnected')
  })

  it('reconnects on network recovery in the background and stops after disabling it', async () => {
    transport.mockClear()
    const live = link()
    transport.mockResolvedValueOnce(live.connection)
    await connect(computer.key)
    await setBackgroundConnection(true)
    const events = native.event
    const owner = native.start.mock.calls.at(-1)![0]
    events({ type: 'started', owner })
    foreground('background')
    expect(live.close).not.toHaveBeenCalled()
    live.ended.resolve('lost')
    await vi.waitFor(() => expect(useSession.getState().status).toBe('offline'))
    const recovered = link()
    transport.mockResolvedValueOnce(recovered.connection)
    events({ type: 'network', owner })
    await vi.waitFor(() => expect(useSession.getState().status).toBe('online'))
    await setBackgroundConnection(false)
    expect(recovered.close).toHaveBeenCalledOnce()
    expect(native.stop).toHaveBeenCalled()
    events({ type: 'network', owner })
    expect(transport).toHaveBeenCalledTimes(2)
    expect(useSession.getState().status).toBe('offline')
  })

  it('routes cold and warm notification taps and consumes only new authenticated live events', async () => {
    const approval = { requestId: 'old', kind: 'approval' as const, tool: null, title: 'tool', decisions: [], open: 1 }
    const conversation: Conversation = {
      id: '21d98f36-e912-44ca-b990-bbac0f48895b', title: '', titleLocked: false, agent: 'claude', workspacePath: '/work',
      projectPaths: [], managedWorkspace: false, sessionId: 'session', createdAt: 0, updatedAt: 0,
      chat: { turn: 'awaiting', request: approval }
    }
    const target = { computer: computer.key, pairedAt: computer.pairedAt, conversation: conversation.id }
    const { connection, ended } = link()
    const call = vi.fn((method: string) => method === 'conversations.get' ? conversation : method === 'conversations.list' ? [conversation] : [])
    const rpc = createRpcClient((frame) => {
      const { id, method } = JSON.parse(frame)
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', id, result: call(method) }))
    })
    const changed = (value: Conversation, completedTurns?: { stageId: string; itemId: string }[]) => rpc.receive(JSON.stringify({
      jsonrpc: '2.0', method: 'conversations.changed', params: { conversation: value, completedTurns }
    }))
    transport.mockResolvedValueOnce({ ...connection, ...rpc })
    reset({ name: 'conversations' })
    await setConversationAlerts(true)
    useSession.setState({ current: computer.key, status: 'offline', locked: true })
    notices.take.mockResolvedValueOnce(target)
    const stopRouting = startNotificationRouting()
    try {
      foreground('active')
      await vi.waitFor(() => expect(useSession.getState().status).toBe('online'))
      changed(conversation)
      expect(notices.show).not.toHaveBeenCalled()
      const question = { ...conversation, chat: { turn: 'idle' as const, request: { ...approval, requestId: 'ask', kind: 'question' as const, async: true } } }
      changed(question)
      changed(question)
      changed({ ...conversation, chat: { turn: 'awaiting', request: { ...approval, requestId: 'new' } } })
      changed({ ...conversation, chat: { turn: 'idle' } })
      const completed = [{ stageId: 'ff27e37b-603c-4b6e-80c3-1bf5a97cac6a', itemId: 'turn:new' }]
      changed({ ...conversation, chat: { turn: 'idle' } }, completed)
      changed({ ...conversation, chat: { turn: 'idle' } }, completed)
      expect(notices.show.mock.calls).toEqual([[target, 'question'], [target, 'approval'], [target, 'finished']])
      expect(call).not.toHaveBeenCalledWith('conversations.get')
      unlock()
      await vi.waitFor(() => expect(useNavigation.getState().stack.at(-1)).toEqual({ name: 'chat', id: conversation.id }))

      reset({ name: 'conversations' })
      notices.take.mockResolvedValueOnce(target)
      notices.tap()
      await vi.waitFor(() => expect(useNavigation.getState().stack.at(-1)).toEqual({ name: 'chat', id: conversation.id }))

      await setConversationAlerts(false)
      changed(question, [{ ...completed[0]!, itemId: 'turn:disabled' }])
      expect(notices.show).toHaveBeenCalledTimes(3)
      expect(notices.clear).toHaveBeenCalledWith(undefined, undefined)
      expect(useSession.getState().status).toBe('online')
      await setConversationAlerts(true)
      await setBackgroundConnection(true)
      const owner = native.start.mock.calls.at(-1)![0]
      native.event({ owner, type: 'started' })
      ended.resolve('revoked')
      await vi.waitFor(() => expect(useSession.getState().status).toBe('revoked'))
      expect(notices.clear).toHaveBeenLastCalledWith(computer.key, undefined)
      expect(native.stop).toHaveBeenLastCalledWith(owner)
    } finally {
      stopRouting()
    }
  })
})
