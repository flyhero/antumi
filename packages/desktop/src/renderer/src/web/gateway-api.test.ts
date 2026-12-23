import { beforeEach, describe, expect, it } from 'vitest'
import { MAX_WEB_DROP_BYTES } from '@antumi/protocol'
import { createGatewayApi, isFrameUrl, socketTarget, TOKEN_KEY } from './gateway-api'

const place = { protocol: 'http:', host: 'localhost:7840', origin: 'http://localhost:7840' }
const page = '10dbacd0-d598-495a-997a-498a87d1e70e'
const session = { deviceId: 'device', build: 'b1', files: '/files/key' }

let stored: Map<string, string>
let asked: { path: string; method: string; token: string | null; body: unknown }[]
let answers: (Response | null)[]

function api(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  return createGatewayApi({
    place, page,
    storage: storage ?? { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value) }, removeItem: (key) => { stored.delete(key) } },
    fetch: async (path, init) => {
      asked.push({ path, method: init?.method ?? 'GET', token: new Headers(init?.headers).get('authorization'), body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body })
      const answer = answers.shift()
      if (!answer) throw new TypeError('Failed to fetch')
      return answer
    }
  })
}

beforeEach(() => {
  stored = new Map()
  asked = []
  answers = []
})

describe('signing in', () => {
  it('keeps the token it is given and sends it from then on', async () => {
    answers = [Response.json({ token: 'secret', deviceId: 'device' }), Response.json(session)]
    const gateway = api()
    expect(await gateway.signIn('code', 'Chrome')).toBe('signed-in')
    expect(stored.get(TOKEN_KEY)).toBe('secret')
    expect(await gateway.session()).toEqual({ kind: 'ok', session })
    expect(gateway.deviceId()).toBe('device')
    expect(gateway.fileUrl('/a%20b.png')).toBe('/files/key/a%20b.png')
    expect(asked).toEqual([
      { path: '/api/sign-in', method: 'POST', token: null, body: { code: 'code', name: 'Chrome' } },
      { path: '/api/session', method: 'GET', token: 'Bearer secret', body: undefined }
    ])
  })

  it('tells a refused code from a gateway it cannot reach', async () => {
    answers = [new Response(null, { status: 403 }), new Response(null, { status: 503 }), null]
    const gateway = api()
    expect(await gateway.signIn('code', 'Chrome')).toBe('refused')
    expect(await gateway.signIn('code', 'Chrome')).toBe('unreachable')
    expect(await gateway.signIn('code', 'Chrome')).toBe('unreachable')
    expect(gateway.token()).toBeNull()
  })

  it('is signed in with the token it kept once a phone let it in', async () => {
    const scan = { code: '01234567', link: 'antumi://web?c=c0ffee&code=01234567', token: 'secret' }
    answers = [Response.json(scan), Response.json({ state: 'waiting' }), Response.json({ state: 'allowed' }), new Response(null, { status: 404 })]
    const gateway = api()
    const { signal } = new AbortController()
    expect(await gateway.openScan('Chrome')).toEqual(scan)
    expect(await gateway.waitScan('secret', signal)).toBe('waiting')
    expect(gateway.token()).toBeNull()
    expect(await gateway.waitScan('secret', signal)).toBe('allowed')
    expect(stored.get(TOKEN_KEY)).toBe('secret')
    expect(await gateway.openScan('Chrome')).toBeNull()
    expect(await gateway.waitScan('secret', signal)).toBe('unreachable')
  })

  it('lasts as long as the page where the browser stores nothing', async () => {
    answers = [Response.json({ token: 'secret', deviceId: 'device' })]
    const refuse = () => { throw new Error('denied') }
    const gateway = api({ getItem: refuse, setItem: refuse, removeItem: refuse })
    await gateway.signIn('code', 'Chrome')
    expect(gateway.token()).toBe('secret')
    gateway.forget('secret')
    expect(gateway.token()).toBeNull()
  })
})

describe('session', () => {
  it('asks nothing without a sign-in', async () => {
    expect(await api().session()).toEqual({ kind: 'signed-out' })
    expect(asked).toEqual([])
  })

  it('forgets a sign-in the gateway refuses, and only that one', async () => {
    stored.set(TOKEN_KEY, 'old')
    answers = [new Response(null, { status: 401 })]
    expect(await api().session()).toEqual({ kind: 'signed-out' })
    expect(stored.has(TOKEN_KEY)).toBe(false)
    // Another tab signed in again while this one asked.
    stored.set(TOKEN_KEY, 'new')
    api().forget('old')
    expect(stored.get(TOKEN_KEY)).toBe('new')
  })

  it('keeps the sign-in through anything else that goes wrong', async () => {
    stored.set(TOKEN_KEY, 'secret')
    answers = [null, new Response(null, { status: 503 }), new Response('<html>'), Response.json({})]
    const gateway = api()
    for (let index = 0; index < 4; index++) expect(await gateway.session()).toEqual({ kind: 'unreachable' })
    expect(gateway.token()).toBe('secret')
  })
})

describe('frames', () => {
  const frame = { id: 'f1', url: '/frame/f1/index.html' }

  it('registers a page under this one, and removes it by its id or its address', async () => {
    stored.set(TOKEN_KEY, 'secret')
    answers = [Response.json(frame), new Response(null, { status: 204 }), Response.json(frame), new Response(null, { status: 204 })]
    const gateway = api()
    for (const named of [frame.id, frame.url]) {
      expect(await gateway.createFrame({ kind: 'document', document: '<p>' })).toEqual(frame)
      expect(gateway.frameUrl('f1')).toBe(frame.url)
      await gateway.removeFrame(named)
      expect(gateway.frameUrl('f1')).toBeNull()
    }
    expect(asked[0]).toMatchObject({ path: '/api/frames', method: 'POST', body: { kind: 'document', document: '<p>', pageId: page } })
    expect(asked[3]).toMatchObject({ path: '/api/frames/f1', method: 'DELETE' })
    await gateway.removeFrame('f1')
    expect(asked).toHaveLength(4)
  })

  it('takes only an address of the gateway\'s own sandboxed pages', async () => {
    answers = [Response.json({ id: 'f1', url: 'https://example.com/frame/f1/' })]
    expect(await api().createFrame({ kind: 'document', document: '' })).toBeNull()
    expect(isFrameUrl(place, '/frame/f1/')).toBe(true)
    expect(isFrameUrl(place, 'http://localhost:7840/frame/f1/a')).toBe(true)
    for (const url of ['/', '/files/key/a.png', 'http://localhost:3000/frame/f1/', '//example.com/frame/f1/', 'javascript:alert(1)']) expect(isFrameUrl(place, url)).toBe(false)
  })
})

describe('drop', () => {
  it('sends the file as it is, under its name', async () => {
    answers = [Response.json({ path: '/home/me/.antumi/drops/1/a&b.txt' })]
    const file = new File(['hello'], 'a&b.txt')
    expect(await api().drop(file)).toEqual({ path: '/home/me/.antumi/drops/1/a&b.txt' })
    expect(asked[0]).toMatchObject({ path: '/api/drops?name=a%26b.txt', method: 'POST', body: file })
  })

  it('says a file is too large, without sending one it knows to be', async () => {
    const file = new File([], 'big')
    Object.defineProperty(file, 'size', { value: MAX_WEB_DROP_BYTES + 1 })
    expect(await api().drop(file)).toEqual({ problem: 'too-large' })
    expect(asked).toEqual([])
    answers = [new Response(null, { status: 413 }), new Response(null, { status: 500 })]
    expect(await api().drop(new File([], 'a'))).toEqual({ problem: 'too-large' })
    expect(await api().drop(new File([], 'a'))).toEqual({ problem: 'failed' })
  })
})

it('offers the token as a subprotocol, never in the address', () => {
  expect(socketTarget(place, 'secret', page)).toEqual({ url: 'ws://localhost:7840/rpc', protocols: ['antumi-web', 'antumi-token.secret', `antumi-page.${page}`] })
  expect(socketTarget({ protocol: 'https:', host: 'antumi.example.com', origin: 'https://antumi.example.com' }, 'secret', page)).toMatchObject({ url: 'wss://antumi.example.com/rpc' })
})
