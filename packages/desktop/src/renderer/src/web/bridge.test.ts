import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { asOffered, putDropped, backendAccess, watchHosts } from '../desktop-bridge'
import { createWebBridge } from './bridge'
import { createGatewayApi, TOKEN_KEY } from './gateway-api'

const place = { protocol: 'http:', host: 'localhost:7840', origin: 'http://localhost:7840' }
const session = { deviceId: 'device', build: 'b1', files: '/files/key' }
const ui = { askSignIn: vi.fn(), sayUpdated: vi.fn(), dropProblem: vi.fn(async (problem: string) => `said ${problem}`) }
let stored: Map<string, string>
let answers: (Response | null)[]

function bridge(build: string | null = 'b1') {
  const api = createGatewayApi({
    place, page: '10dbacd0-d598-495a-997a-498a87d1e70e',
    storage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value) }, removeItem: (key) => { stored.delete(key) } },
    fetch: async () => answers.shift() ?? Promise.reject(new TypeError('Failed to fetch'))
  })
  return createWebBridge(api, ui, build)
}

beforeEach(() => {
  stored = new Map([[TOKEN_KEY, 'secret']])
  answers = []
  vi.stubGlobal('location', { port: '7840', protocol: 'http:', reload: vi.fn() })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('gives an endpoint only once the gateway says the sign-in is good', async () => {
  answers = [Response.json(session)]
  expect(await bridge().getCoreEndpoint('local')).toMatchObject({ port: 7840, token: 'secret' })
  expect(ui.askSignIn).not.toHaveBeenCalled()
  expect(ui.sayUpdated).not.toHaveBeenCalled()
})

it('shows one host, the backend that served the page', async () => {
  vi.stubGlobal('window', { antumi: bridge() })
  const told = vi.fn()
  watchHosts(told)
  await vi.waitFor(() => expect(told).toHaveBeenCalledOnce())
  expect(told.mock.calls[0]?.[0]).toMatchObject([{ key: 'local', state: 'up', access: { filesHere: false } }])
})

it('asks to sign in again when refused, and only waits when the gateway is away', async () => {
  const antumi = bridge()
  expect(await antumi.getCoreEndpoint('local')).toBeNull()
  expect(ui.askSignIn).not.toHaveBeenCalled()
  answers = [new Response(null, { status: 401 })]
  expect(await antumi.getCoreEndpoint('local')).toBeNull()
  expect(ui.askSignIn).toHaveBeenCalledOnce()
})

it('tells of another build and still connects', async () => {
  answers = [Response.json({ ...session, build: 'b2' }), Response.json({ ...session, build: 'b2' })]
  expect(await bridge().getCoreEndpoint('local')).not.toBeNull()
  expect(ui.sayUpdated).toHaveBeenCalledOnce()
  // Served by the dev server, a page knows no build of its own.
  await bridge(null).getCoreEndpoint('local')
  expect(ui.sayUpdated).toHaveBeenCalledOnce()
})

it('uploads a dropped file once, and refuses a folder in words', async () => {
  vi.stubGlobal('window', { antumi: bridge() })
  await backendAccess('local')
  answers = [Response.json({ path: '/drops/1/a.txt' }), new Response(null, { status: 413 })]
  expect(await putDropped('local', new File(['a'], 'a.txt'))).toEqual({ path: '/drops/1/a.txt' })
  expect(await putDropped('local', new File(['a'], 'a.txt'))).toEqual({ error: 'said too-large' })
  expect(await putDropped('local', new File([], 'folder'), true)).toEqual({ error: expect.stringContaining('文件夹') })
})

it('leaves out what needs the desktop, so the interface hides it', () => {
  vi.stubGlobal('window', { antumi: bridge() })
  expect(asOffered({ features: ['browser', 'bookmarks', 'mobile', 'wechat-remote', 'web-access', 'groups'] }).features).toEqual(['web-access', 'groups'])
  const antumi = window.antumi
  for (const name of ['revealFile', 'openCheckinApp', 'voiceTranscribe', 'openPanelWindow', 'putWebFiles', 'setBackendLocation'] as const) expect(antumi && name in antumi).toBe(false)
})

it('notifies only where allowed, and leads a click to what it was about', async () => {
  const shown: { title: string; onclick: (() => void) | null; close(): void }[] = []
  const Notice = class {
    static permission = 'default'
    onclick: (() => void) | null = null
    constructor(readonly title: string) { shown.push(this) }
    close() {}
  }
  vi.stubGlobal('Notification', Notice)
  vi.stubGlobal('window', { focus: vi.fn() })
  const antumi = bridge()
  await antumi.notify?.('local', { title: 'Done', body: 'x', target: 'chat' })
  expect(shown).toHaveLength(0)
  Notice.permission = 'granted'
  const clicked = vi.fn()
  antumi.onNotificationClick?.(clicked)
  await antumi.notify?.('local', { title: 'Done', body: 'x', target: 'chat' })
  shown[0]?.onclick?.()
  expect(clicked).toHaveBeenCalledExactlyOnceWith({ host: 'local', target: 'chat' })
})
