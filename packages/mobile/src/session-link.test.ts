import { beforeAll, describe, expect, it, vi } from 'vitest'
import { base64Url } from '@antumi/protocol'
import type { MobileConnection, MobileConnectOptions } from '@antumi/protocol/mobile'

type ServiceEvent = { owner: number; type: 'started' | 'stopped' | 'network' }
const native = vi.hoisted(() => ({
  available: true, start: vi.fn(async (_owner: number) => true), stop: vi.fn(), later: vi.fn(),
  event: (_event: ServiceEvent) => {},
  listen(onEvent: (event: ServiceEvent) => void) { this.event = onEvent }
}))
const app = vi.hoisted(() => ({
  currentState: 'active', event: (_state: string) => {},
  addEventListener(_name: string, onChange: (state: string) => void) { this.event = onChange }
}))
const transport = vi.hoisted(() => vi.fn<(options: MobileConnectOptions) => Promise<MobileConnection>>())
vi.mock('react-native', () => ({ AppState: app, Platform: { OS: 'android' } }))
vi.mock('expo-application', () => ({ nativeApplicationVersion: '0.1' }))
vi.mock('expo-device', () => ({ deviceName: 'Phone' }))
vi.mock('expo-crypto', () => ({}))
vi.mock('./android-connection', () => ({ backgroundService: native, scheduleLink: native.later }))
vi.mock('@antumi/protocol/mobile', async (importOriginal) => ({ ...await importOriginal<typeof import('@antumi/protocol/mobile')>(), connectMobile: transport }))
vi.mock('./storage', () => ({
  phoneKey: vi.fn(async () => ({})), loadComputers: vi.fn(async () => []), loadSettings: vi.fn(async () => ({ lock: false, backgroundConnection: false })),
  readCache: vi.fn(async () => ({ conversations: [], chats: {} })), saveComputers: vi.fn(async () => {}), saveSettings: vi.fn(async () => {}),
  dropCache: vi.fn(), writeCache: vi.fn(async () => {})
}))

import { boot, connect, disconnect, setBackgroundConnection, useSession } from './session'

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
  app.event(state)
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

  it('closes the link and cancels its retry when background connection is disabled in the background', async () => {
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
    await setBackgroundConnection(false)
    expect(live.close).toHaveBeenCalledOnce()
    expect(native.stop).toHaveBeenCalled()
    events({ type: 'network', owner })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(useSession.getState().status).toBe('offline')
  })
})
