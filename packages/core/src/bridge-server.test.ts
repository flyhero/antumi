import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { createConnection, createServer as createTcpServer, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { BridgeLink, type BridgeLinkState } from './bridge-link'
import { bridgeControl, bridgePhoneUrl, bridgeUrl, sealNotify, type BridgeNotifyDevice, type BridgeNotifyStatus } from './bridge-protocol'
import { BridgeServer, type BridgeRecord, type BridgeServerOptions } from './bridge-server'
import { until } from './fake-connection'

const ID = 'AAAAAAAAAAAAAAAAAAAAAA'
const SECRET = 'a'.repeat(43)
const HOST = 'ntfy.example'
const PUBLIC = [{ address: '203.0.113.5', family: 4 }]
const NOTIFY: BridgeNotifyDevice = { id: 'phone-a', name: 'Studio', url: 'https://ntfy.example/antumi-a', recovery: true, utcOffsetMinutes: 480 }

describe('the bridge', () => {
  const stops: (() => unknown)[] = []
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop()
  })

  async function bridge(records?: Record<string, BridgeRecord>, extra: Partial<BridgeServerOptions> = {}) {
    const saved: Record<string, BridgeRecord>[] = []
    const server = new BridgeServer({
      port: 0, host: '127.0.0.1', records, persist: (next) => saved.push(next),
      // Most tests exercise the handoff itself; the TLS/loopback trust rules have their own tests.
      secure: () => true, notify: { hosts: [HOST] }, resolve: async () => PUBLIC, ...extra
    })
    const port = await server.start()
    stops.push(() => server.stop())
    return { server, address: `127.0.0.1:${port}`, saved }
  }

  // A computer whose control socket can be dropped and opened again by hand. It completes the
  // handoff the way core does: commit what the bridge accepted.
  function control(address: string, notify: BridgeNotifyDevice[] | null, secret = SECRET, version = 1) {
    const states: BridgeLinkState[] = []
    let settleInstalled: () => void = () => {}
    // Resolves once the bridge has confirmed the commit, so a test can close after the handoff
    // instead of racing the extra round trip.
    const installed = new Promise<void>((resolve) => { settleInstalled = resolve })
    const link = new BridgeLink({
      address, id: ID, secret, notify: { devices: notify, version }, allowPlainNotify: true,
      onSocket: (socket) => socket.on('message', (data, binary) => socket.send(data, { binary })),
      onState: (state) => states.push(state),
      onNotifyStatus: (status) => {
        if (status.phase !== 'prepare') {
          settleInstalled()
          return
        }
        const accepted = new Set(status.accepted)
        const devices = notify === null ? null : notify.filter((device) => accepted.has(device.id))
        link.setNotify({ devices, version: status.version }, 'commit')
      }
    })
    link.start()
    stops.push(() => link.stop())
    return { link, states, installed }
  }

  function computer(address: string, secret = SECRET) {
    const states: BridgeLinkState[] = []
    const link = new BridgeLink({
      address, id: ID, secret, allowPlainNotify: true,
      onSocket: (socket) => socket.on('message', (data, binary) => socket.send(data, { binary })),
      onState: (state) => states.push(state)
    })
    link.start()
    stops.push(() => link.stop())
    return states
  }

  function phone(address: string) {
    const socket = new WebSocket(bridgePhoneUrl(address, ID))
    const received: string[] = []
    // Closing one the bridge refused reports that it never opened.
    socket.on('error', () => {})
    socket.on('message', (data, binary) => received.push(`${binary ? 'bin' : 'text'}:${data.toString()}`))
    stops.push(() => socket.close())
    return { socket, received }
  }

  // A control socket driven by hand, so a test can prepare without committing.
  async function rawControl(address: string) {
    const socket = new WebSocket('ws://' + address + '/v1/computer/' + ID)
    stops.push(() => socket.close())
    const statuses: BridgeNotifyStatus[] = []
    socket.on('message', (data) => {
      const message = bridgeControl(data.toString())
      if (message?.type === 'notifyStatus') statuses.push(message)
    })
    await once(socket, 'open')
    const ready = once(socket, 'message')
    socket.send(JSON.stringify({ secret: SECRET }))
    await ready
    return {
      socket,
      statuses,
      send: (devices: BridgeNotifyDevice[] | null, version: number, phase: 'prepare' | 'commit') => {
        socket.send(JSON.stringify({ type: 'notify', sealed: sealNotify(devices, version, SECRET, phase) }))
      }
    }
  }

  it('carries a phone\'s messages to its computer and back, as text or binary, those sent early included', async () => {
    const { address, saved } = await bridge()
    const states = computer(address)
    await until(() => states.at(-1)?.state === 'connected' || undefined)
    // The computer is known from its first hello on.
    expect(Object.keys(saved.at(-1) ?? {})).toEqual([ID])
    const { socket, received } = phone(address)
    // Sent before the computer has opened its side.
    socket.on('open', () => {
      socket.send('opening')
      socket.send(Buffer.from('handshake'))
    })
    await until(() => received.length === 2 || undefined)
    expect(received).toEqual(['text:opening', 'bin:handshake'])
    socket.send('later')
    await until(() => received.length === 3 || undefined)
    expect(received[2]).toBe('text:later')
  })

  it('turns away another secret for a computer it knows', async () => {
    const { address } = await bridge({ [ID]: { hash: 'nUfKrGHVZfNf3RmR9mMWZ8/rQlXNmMMb0iDA6i8C7bY=', seenAt: Date.now() } })
    const states = computer(address)
    await until(() => states.find((state) => state.state === 'failed') ?? undefined)
    expect(states.find((state) => state.state === 'failed')?.error).toBe('wrong-secret')
  })

  it('refuses a phone before its socket opens while its computer is away', async () => {
    const { address } = await bridge()
    const { socket } = phone(address)
    const status = await new Promise<number>((resolve) => {
      socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
      socket.on('open', () => resolve(101))
    })
    expect(status).toBe(404)
  })

  it('refuses a malformed upgrade URL with 400 and stays up', async () => {
    const { address } = await bridge()
    const port = Number(address.split(':')[1])
    const statusLine = await new Promise<string>((resolve, reject) => {
      let response = ''
      const socket = createConnection(port, '127.0.0.1', () => {
        socket.write('GET //: HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
      })
      socket.on('data', (chunk) => { response += chunk.toString() })
      socket.on('close', () => resolve(response.split('\r\n')[0] ?? ''))
      socket.on('error', (error) => {
        if (response) resolve(response.split('\r\n')[0] ?? '')
        else reject(error)
      })
    })
    expect(statusLine).toBe('HTTP/1.1 400 Bad Request')
    const { socket } = phone(address)
    const status = await new Promise<number>((resolve) => {
      socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
      socket.on('open', () => resolve(101))
    })
    expect(status).toBe(404)
  })

  it('posts one notice per phone once its computer stays gone past the grace, then each recovery it asked for', async () => {
    const posts: { url: string; body: string; title: string }[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 80, post: async (url, body, title) => { posts.push({ url, body, title }) } })
    const second: BridgeNotifyDevice = { id: 'phone-b', name: 'Studio', url: 'https://ntfy.example/antumi-b', recovery: false, utcOffsetMinutes: 480 }
    const first = control(address, [NOTIFY, second])
    await until(() => first.states.at(-1)?.state === 'connected' || undefined)
    await first.installed
    first.link.stop()
    await until(() => posts.length === 2 || undefined)
    expect(posts[0]).toMatchObject({ url: NOTIFY.url, title: 'Antumi' })
    expect(posts[0]!.body).toContain('Studio')
    expect(posts[0]!.body).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
    expect(posts[1]!.url).toBe(second.url)
    // Back with the same choices: only the phone that asked for a recovery gets one.
    const back = control(address, [NOTIFY, second], SECRET, 2)
    await until(() => posts.length === 3 || undefined)
    expect(posts.filter((post) => post.url === NOTIFY.url)).toHaveLength(2)
    expect(posts.filter((post) => post.url === second.url)).toHaveLength(1)
    back.link.stop()
  })

  it('takes a new control connection\'s settings even when its version starts over', async () => {
    const posts: { url: string }[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, post: async (url) => { posts.push({ url }) } })
    const raw = async (sealed: string) => {
      const socket = new WebSocket('ws://' + address + '/v1/computer/' + ID)
      stops.push(() => socket.close())
      await once(socket, 'open')
      const ready = once(socket, 'message')
      socket.send(JSON.stringify({ secret: SECRET }))
      await ready
      socket.send(JSON.stringify({ type: 'notify', sealed }))
      await new Promise((resolve) => setTimeout(resolve, 30))
      return socket
    }
    const first = await raw(sealNotify([NOTIFY], 9, SECRET))
    const closed = once(first, 'close')
    first.close()
    await closed
    await until(() => posts.length === 1 || undefined)
    expect(posts[0]!.url).toBe(NOTIFY.url)

    // A restarted computer counts its settings from zero again; the newer connection still wins.
    const secondDevice: BridgeNotifyDevice = { ...NOTIFY, id: 'phone-b', url: 'https://ntfy.example/antumi-b' }
    const second = await raw(sealNotify([secondDevice], 0, SECRET))
    const ended = once(second, 'close')
    second.close()
    await ended
    await until(() => posts.length === 2 || undefined)
    expect(posts[1]!.url).toBe(secondDevice.url)
  })

  it('stays silent when its computer comes back inside the grace', async () => {
    const posts: unknown[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 600, post: async (url, body, title) => { posts.push({ url, body, title }) } })
    const first = control(address, [NOTIFY])
    await until(() => first.states.at(-1)?.state === 'connected' || undefined)
    await first.installed
    first.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 100))
    const second = control(address, [NOTIFY], SECRET, 2)
    await until(() => second.states.at(-1)?.state === 'connected' || undefined)
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(posts).toEqual([])
    second.link.stop()
  })

  it('posts nothing without a choice, and no recovery once the computer stops asking for one', async () => {
    const posts: { body: string }[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 60, post: async (_url, body) => { posts.push({ body }) } })
    const silent = control(address, null)
    await until(() => silent.states.at(-1)?.state === 'connected' || undefined)
    await silent.installed
    silent.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])

    const quiet = control(address, [{ ...NOTIFY, recovery: false }], SECRET, 2)
    await until(() => quiet.states.at(-1)?.state === 'connected' || undefined)
    await quiet.installed
    quiet.link.stop()
    await until(() => posts.length === 1 || undefined)
    const back = control(address, [{ ...NOTIFY, recovery: false }], SECRET, 3)
    await until(() => back.states.at(-1)?.state === 'connected' || undefined)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(posts).toHaveLength(1)
    back.link.stop()
  })

  it('advertises no notice capability and posts nothing without an approved destination', async () => {
    const posts: unknown[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 60, notify: undefined, post: async (...args) => { posts.push(args) } })
    const connected = control(address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    expect(connected.states.at(-1)?.features).toEqual([])
    connected.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])
  })

  it('refuses a destination the operator did not approve, credentials, and a private address', async () => {
    const posts: unknown[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, post: async (...args) => { posts.push(args) } })
    const unapproved = { ...NOTIFY, url: 'https://elsewhere.example/topic' }
    const withCredentials = { ...NOTIFY, url: 'https://user:secret@ntfy.example/topic' }
    const connected = control(address, [unapproved, withCredentials])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(posts).toEqual([])

    const privateBridge = await bridge(undefined, { notifyGraceMs: 40, resolve: async () => [{ address: '127.0.0.1', family: 4 }], post: async (...args) => { posts.push(args) } })
    const inside = control(privateBridge.address, [NOTIFY], SECRET, 2)
    await until(() => inside.states.at(-1)?.state === 'connected' || undefined)
    await inside.installed
    inside.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(posts).toEqual([])

    // An IPv4-mapped IPv6 answer reaches the same loopback, so it is refused too.
    const mappedBridge = await bridge(undefined, { notifyGraceMs: 40, resolve: async () => [{ address: '::ffff:7f00:1', family: 6 }], post: async (...args) => { posts.push(args) } })
    const mapped = control(mappedBridge.address, [NOTIFY], SECRET, 3)
    await until(() => mapped.states.at(-1)?.state === 'connected' || undefined)
    await mapped.installed
    mapped.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(posts).toEqual([])
  })

  it('recovers a reported outage when an older computer reconnects without a new setting', async () => {
    const posts: { body: string }[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, post: async (_url, body) => { posts.push({ body }) } })
    const first = control(address, [NOTIFY])
    await until(() => first.states.at(-1)?.state === 'connected' || undefined)
    await first.installed
    first.link.stop()
    await until(() => posts.length === 1 || undefined)

    // A computer from before the per-phone form: it reconnects, but its notice is the old single
    // object and is ignored, as if it said nothing at all.
    const old = new WebSocket('ws://' + address + '/v1/computer/' + ID)
    stops.push(() => old.close())
    await once(old, 'open')
    const ready = once(old, 'message')
    old.send(JSON.stringify({ secret: SECRET }))
    await ready
    old.send(JSON.stringify({ type: 'notify', notify: { name: 'Studio', url: NOTIFY.url, recovery: true, utcOffsetMinutes: 480 } }))
    // The outage it was told of is over: its recovery follows, and the next outage is not mistaken
    // for this one.
    await until(() => posts.length === 2 || undefined, 4_000)
    expect(posts[1]!.body).toContain('已恢复')
    const closed = once(old, 'close')
    old.close()
    await closed
    await until(() => posts.length === 3 || undefined)
    expect(posts[2]!.body).toContain('已离线')
  })

  it('posts nothing once it is told to stop', async () => {
    const posts: unknown[] = []
    const server = new BridgeServer({ port: 0, host: '127.0.0.1', notify: { hosts: [HOST] }, resolve: async () => PUBLIC, notifyGraceMs: 100, post: async (...args) => { posts.push(args) } })
    const port = await server.start()
    const connected = control(`127.0.0.1:${port}`, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await server.stop()
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(posts).toEqual([])
  })

  it('holds a recovery until the offline notice it answers has settled', async () => {
    const posts: string[] = []
    let release: (() => void) | undefined
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (url, body) => {
        posts.push(body)
        if (url === NOTIFY.url && posts.length === 1) await new Promise<void>((resolve) => { release = resolve })
      }
    })
    const first = control(address, [NOTIFY])
    await until(() => first.states.at(-1)?.state === 'connected' || undefined)
    await first.installed
    first.link.stop()
    await until(() => posts.length === 1 || undefined)
    const back = control(address, [NOTIFY], SECRET, 2)
    await until(() => back.states.at(-1)?.state === 'connected' || undefined)
    await new Promise((resolve) => setTimeout(resolve, 80))
    // The recovery waits behind the unresolved offline POST.
    expect(posts).toHaveLength(1)
    release?.()
    await until(() => posts.length === 2 || undefined)
    expect(posts[1]).toContain('已恢复')
    back.link.stop()
  })

  it('drops a setting overtaken by a newer control message', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 60, post: async (_url, body) => { posts.push(body) } })
    const socket = new WebSocket('ws://' + address + '/v1/computer/' + ID)
    await once(socket, 'open')
    socket.send(JSON.stringify({ secret: SECRET }))
    await once(socket, 'message')
    socket.send(JSON.stringify({ type: 'notify', sealed: sealNotify([NOTIFY], 9, SECRET) }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    // An older version that would turn the notice off is ignored.
    socket.send(JSON.stringify({ type: 'notify', sealed: sealNotify(null, 8, SECRET) }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    stops.push(() => socket.close())
    socket.close()
    await until(() => posts.length === 1 || undefined)
    expect(posts).toHaveLength(1)
  })

  it('does not follow a redirect from an approved destination', async () => {
    let followed = 0
    const target = createServer((_request, response) => { followed += 1; response.end('ok') })
    target.listen(0, '127.0.0.1')
    await once(target, 'listening')
    stops.push(() => new Promise<void>((resolve) => target.close(() => resolve())))
    const targetPort = (target.address() as { port: number }).port

    const redirect = createServer((_request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${targetPort}/` })
      response.end()
    })
    redirect.listen(0, '127.0.0.1')
    await once(redirect, 'listening')
    stops.push(() => new Promise<void>((resolve) => redirect.close(() => resolve())))
    const redirectPort = (redirect.address() as { port: number }).port

    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      notify: { hosts: [`127.0.0.1:${redirectPort}`, `127.0.0.1:${targetPort}`], allowPrivate: true },
      resolve: undefined,
      post: undefined
    })
    const connected = control(address, [{ ...NOTIFY, url: `http://127.0.0.1:${redirectPort}/topic` }])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(followed).toBe(0)
  })

  it('sends a real HTTP POST from the default sender, with an ASCII header and the name in UTF-8', async () => {
    const received: { method?: string; title?: string; body: string }[] = []
    const receiver = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        received.push({ method: request.method, title: request.headers.title as string | undefined, body: Buffer.concat(chunks).toString('utf8') })
        response.end('ok')
      })
    })
    receiver.listen(0, '127.0.0.1')
    await once(receiver, 'listening')
    stops.push(() => new Promise<void>((resolve) => receiver.close(() => resolve())))
    const port = (receiver.address() as { port: number }).port

    const { address } = await bridge(undefined, {
      notifyGraceMs: 50,
      notify: { hosts: [`127.0.0.1:${port}`], allowPrivate: true },
      resolve: undefined,
      post: undefined
    })
    const connected = control(address, [{ ...NOTIFY, url: `http://127.0.0.1:${port}/topic` }])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => received.length === 1 || undefined)
    expect(received[0]).toMatchObject({ method: 'POST', title: 'Antumi' })
    // The computer's name and last-online time ride in the UTF-8 body, not the header.
    expect(received[0]!.body).toContain('Studio')
    expect(received[0]!.body).toContain('已离线')
  })

  it('installs only what a computer commits, not what it merely prepares', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, post: async (_url, body) => { posts.push(body) } })
    const control = await rawControl(address)
    control.send([NOTIFY], 1, 'prepare')
    await until(() => control.statuses.length === 1 || undefined)
    expect(control.statuses[0]).toMatchObject({ phase: 'prepare', accepted: [NOTIFY.id] })
    // Closing after the prepare but before the commit must not leave the bridge posting.
    control.socket.close()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])
  })

  it('installs the destination a commit confirms', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, post: async (_url, body) => { posts.push(body) } })
    const control = await rawControl(address)
    control.send([NOTIFY], 1, 'prepare')
    await until(() => control.statuses.length === 1 || undefined)
    control.send([NOTIFY], 1, 'commit')
    await until(() => control.statuses.length === 2 || undefined)
    expect(control.statuses[1]).toMatchObject({ phase: 'commit', accepted: [NOTIFY.id] })
    control.socket.close()
    await until(() => posts.length === 1 || undefined)
    expect(posts[0]).toContain('Studio')
  })

  it('stops posting to the old address as soon as a prepare moves it', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (url) => { posts.push(url) }
    })
    const control = await rawControl(address)
    const old = { ...NOTIFY, url: 'https://ntfy.example/old' }
    control.send([old], 1, 'prepare')
    await until(() => control.statuses.length === 1 || undefined)
    control.send([old], 1, 'commit')
    await until(() => control.statuses.length === 2 || undefined)
    // A new address is prepared and the computer goes away before committing it.
    control.send([{ ...NOTIFY, url: 'https://ntfy.example/new' }], 2, 'prepare')
    await until(() => control.statuses.length === 3 || undefined)
    control.socket.close()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])
  })

  it('keeps an installed grant when a prepare repeats the same normalized address', async () => {
    const posts: string[] = []
    let release: () => void = () => {}
    const gated = new Promise<void>((resolve) => { release = resolve })
    let lookups = 0
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      resolve: async () => {
        const index = ++lookups
        if (index === 2) await gated
        return PUBLIC
      },
      post: async (url) => { posts.push(url) }
    })
    const control = await rawControl(address)
    control.send([NOTIFY], 1, 'prepare')
    await until(() => control.statuses.length === 1 || undefined)
    control.send([NOTIFY], 1, 'commit')
    await until(() => control.statuses.length === 2 || undefined)
    // The same address written with its default port: normalization must keep the grant, so a
    // prepare that merely repeats the setting cannot withdraw it while its DNS lookup is held.
    control.send([{ ...NOTIFY, url: 'https://ntfy.example:443/antumi-a' }], 2, 'prepare')
    await until(() => lookups === 2 || undefined)
    control.socket.close()
    await until(() => posts.length === 1 || undefined)
    release()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(posts).toEqual([NOTIFY.url])
  })

  it('sends no notice for a phone a later control connection withdrew while the address resolved', async () => {
    const posts: string[] = []
    let release: () => void = () => {}
    const gated = new Promise<void>((resolve) => { release = resolve })
    let lookups = 0
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      resolve: async () => {
        lookups += 1
        if (lookups > 1) await gated
        return PUBLIC
      },
      post: async (url) => { posts.push(url) }
    })
    const connected = control(address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    // The outage's own policy check is now waiting on DNS.
    await until(() => lookups === 2 || undefined)
    const later = await rawControl(address)
    later.send(null, 2, 'prepare')
    await until(() => later.statuses.length === 1 || undefined)
    later.socket.close()
    release()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(posts).toEqual([])
  })

  it('posts one notice for phones that share one topic', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, post: async (url) => { posts.push(url) } })
    const other: BridgeNotifyDevice = { ...NOTIFY, id: 'phone-b' }
    const connected = control(address, [NOTIFY, other])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => posts.length === 1 || undefined)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(posts).toEqual([NOTIFY.url])
  })

  it('sends no recovery for an offline notice the downstream refused', async () => {
    const bodies: string[] = []
    let attempts = 0
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (_url, body) => {
        bodies.push(body)
        if (body.includes('已离线')) {
          attempts += 1
          throw new Error('HTTP 503')
        }
      }
    })
    const connected = control(address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => attempts === 3 || undefined, 3_000)
    const back = control(address, [NOTIFY], SECRET, 2)
    await until(() => back.states.at(-1)?.state === 'connected' || undefined)
    await back.installed
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(bodies.filter((body) => body.includes('已恢复'))).toEqual([])
    back.link.stop()
  })

  it('retries a downstream that is briefly unavailable', async () => {
    const bodies: string[] = []
    let attempts = 0
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (_url, body) => {
        bodies.push(body)
        if (body.includes('已离线') && ++attempts < 3) throw new Error('HTTP 503')
      }
    })
    const connected = control(address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => attempts === 3 || undefined, 3_000)
    await until(() => bodies.some((body) => body.includes('已离线')) || undefined)
    expect(attempts).toBe(3)
  })

  it('keeps a TLS address as given, so a proxy in front can verify the certificate', () => {
    expect(bridgeUrl('wss://bridge.example.com')).toBe('wss://bridge.example.com')
    expect(bridgeUrl('bridge.example.com:7830')).toBe('ws://bridge.example.com:7830')
  })

  it('re-checks the destination when the outage is posted, not only when it was registered', async () => {
    const posts: string[] = []
    let lookups = 0
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      // Approved when the computer registers it, private when the outage is actually posted.
      resolve: async () => (++lookups === 1 ? PUBLIC : [{ address: '10.0.0.5', family: 4 }]),
      post: async (url) => { posts.push(url) }
    })
    const connected = control(address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => lookups >= 2 || undefined)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(posts).toEqual([])
  })

  it('offers no notice capability over a plain control link', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, secure: () => false, post: async (url) => { posts.push(url) } })
    const connected = control(address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    expect(connected.states.at(-1)?.features).toEqual([])
    connected.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])
  })

  it('does not trust a plain loopback control link with a push address by default', async () => {
    const posts: string[] = []
    // No `secure` override: a bare loopback `ws://` is not a verified channel, so the operator must
    // place a TLS proxy in front or say they trust one.
    const server = new BridgeServer({
      port: 0, host: '127.0.0.1', notifyGraceMs: 40, notify: { hosts: [HOST] }, resolve: async () => PUBLIC,
      post: async (url) => { posts.push(url) }
    })
    const port = await server.start()
    stops.push(() => server.stop())
    const connected = control(`127.0.0.1:${port}`, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    expect(connected.states.at(-1)?.features).toEqual([])
    expect(connected.states.at(-1)?.notifyReason).toBe('no-tls')
    connected.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])
  })

  it('trusts a loopback proxy only when the operator says so', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, {
      trustLoopbackProxy: true, notifyGraceMs: 40, post: async (url) => { posts.push(url) }
    })
    const connected = control(address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    expect(connected.states.at(-1)?.features).toEqual(['notify-v3'])
    await connected.installed
    connected.link.stop()
    await until(() => posts.length === 1 || undefined)
    expect(posts).toEqual([NOTIFY.url])
  })

  it('sends one recovery when a same-version commit is replayed while the offline POST is pending', async () => {
    const bodies: string[] = []
    const held: (() => void)[] = []
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (_url, body) => {
        bodies.push(body)
        if (body.includes('已离线')) await new Promise<void>((resolve) => held.push(resolve))
      }
    })
    const first = control(address, [NOTIFY])
    await until(() => first.states.at(-1)?.state === 'connected' || undefined)
    await first.installed
    first.link.stop()
    await until(() => bodies.some((body) => body.includes('已离线')) || undefined)
    const second = control(address, [NOTIFY], SECRET, 2)
    await until(() => second.states.at(-1)?.state === 'connected' || undefined)
    // Core re-sends the same version after a lost commit answer; neither replay may owe a second recovery.
    second.link.setNotify({ devices: [NOTIFY], version: 2 }, 'commit')
    second.link.setNotify({ devices: [NOTIFY], version: 2 }, 'commit')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(bodies.filter((body) => body.includes('已离线'))).toHaveLength(1)
    for (const release of held.splice(0)) release()
    await until(() => bodies.some((body) => body.includes('已恢复')) || undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(bodies.filter((body) => body.includes('已恢复'))).toHaveLength(1)
    second.link.stop()
  })

  it('sends one recovery per phone when two phones commit separately on the same version', async () => {
    const other: BridgeNotifyDevice = { ...NOTIFY, id: 'phone-b', url: 'https://ntfy.example/antumi-b' }
    const bodies: { url: string; body: string }[] = []
    const held: (() => void)[] = []
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (url, body) => {
        bodies.push({ url, body })
        if (body.includes('已离线')) await new Promise<void>((resolve) => held.push(resolve))
      }
    })
    const first = await rawControl(address)
    first.send([NOTIFY, other], 1, 'prepare')
    await until(() => first.statuses.length === 1 || undefined)
    first.send([NOTIFY, other], 1, 'commit')
    await until(() => first.statuses.length === 2 || undefined)
    first.socket.close()
    await until(() => bodies.filter((entry) => entry.body.includes('已离线')).length === 2 || undefined)
    const second = await rawControl(address)
    second.send([NOTIFY, other], 2, 'prepare')
    await until(() => second.statuses.length === 1 || undefined)
    second.send([NOTIFY], 2, 'commit')
    await until(() => second.statuses.length === 2 || undefined)
    second.send([other], 2, 'commit')
    await until(() => second.statuses.length === 3 || undefined)
    for (const release of held.splice(0)) release()
    await until(() => (bodies.filter((entry) => entry.body.includes('已恢复')).length >= 2 ? true : undefined))
    await new Promise((resolve) => setTimeout(resolve, 100))
    const recoveries = bodies.filter((entry) => entry.body.includes('已恢复'))
    expect(recoveries.filter((entry) => entry.url === NOTIFY.url)).toHaveLength(1)
    expect(recoveries.filter((entry) => entry.url === other.url)).toHaveLength(1)
    second.socket.close()
  })

  it('sends one recovery when the same version is committed again 15 seconds later while the offline POST is pending', async () => {
    const bodies: string[] = []
    let releaseOffline: (() => void) | undefined
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (_url, body) => {
        bodies.push(body)
        if (body.includes('已离线')) await new Promise<void>((resolve) => { releaseOffline = resolve })
      }
    })
    const first = control(address, [NOTIFY])
    await until(() => first.states.at(-1)?.state === 'connected' || undefined)
    await first.installed
    first.link.stop()
    await until(() => bodies.some((body) => body.includes('已离线')) || undefined)
    const second = control(address, [NOTIFY], SECRET, 2)
    await until(() => second.states.at(-1)?.state === 'connected' || undefined)
    await new Promise((resolve) => setTimeout(resolve, 15_000))
    // Core retries an unanswered commit at 15 s, with the same version.
    second.link.setNotify({ devices: [NOTIFY], version: 2 }, 'commit')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(bodies.filter((body) => body.includes('已离线'))).toHaveLength(1)
    releaseOffline?.()
    await until(() => bodies.some((body) => body.includes('已恢复')) || undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(bodies.filter((body) => body.includes('已恢复'))).toHaveLength(1)
    second.link.stop()
  }, 25_000)

  it('notifies for the next outage after an earlier offline POST completed after reconnect', async () => {
    const entries: { url: string; body: string }[] = []
    let holdFirstPhone = true
    let releaseFirst: (() => void) | undefined
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (url, body) => {
        entries.push({ url, body })
        if (holdFirstPhone && body.includes('已离线') && url === NOTIFY.url) {
          await new Promise<void>((resolve) => { releaseFirst = resolve })
        }
      }
    })
    const other: BridgeNotifyDevice = { ...NOTIFY, id: 'phone-b', url: 'https://ntfy.example/antumi-b' }
    const first = await rawControl(address)
    first.send([NOTIFY, other], 1, 'prepare')
    await until(() => first.statuses.length === 1 || undefined)
    first.send([NOTIFY, other], 1, 'commit')
    await until(() => first.statuses.length === 2 || undefined)
    first.socket.close()
    await until(() => entries.filter((entry) => entry.body.includes('已离线')).length === 2 || undefined)
    const second = await rawControl(address)
    second.send([NOTIFY, other], 2, 'prepare')
    await until(() => second.statuses.length === 1 || undefined)
    second.send([NOTIFY], 2, 'commit')
    await until(() => second.statuses.length === 2 || undefined)
    second.send([other], 2, 'commit')
    await until(() => second.statuses.length === 3 || undefined)
    holdFirstPhone = false
    releaseFirst?.()
    await until(() => (entries.filter((entry) => entry.body.includes('已恢复')).length >= 2 ? true : undefined))
    await new Promise((resolve) => setTimeout(resolve, 100))
    const firstOutage = entries.filter((entry) => entry.body.includes('已离线')).length
    second.socket.close()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(entries.filter((entry) => entry.body.includes('已离线')).length - firstOutage).toBe(2)
  })

  it('settles a slow 503 then 200 in its own round, and still notifies the next outage', async () => {
    const offline: string[] = []
    const recoveries: string[] = []
    let attempts = 0
    let release503: (() => void) | undefined
    let release200: (() => void) | undefined
    const { address } = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (_url, body) => {
        if (body.includes('已恢复')) {
          recoveries.push(body)
          return
        }
        offline.push(body)
        attempts += 1
        if (attempts === 1) {
          await new Promise<void>((resolve) => { release503 = resolve })
          throw new Error('HTTP 503')
        }
        if (attempts === 2) await new Promise<void>((resolve) => { release200 = resolve })
      }
    })
    const first = control(address, [NOTIFY])
    await until(() => first.states.at(-1)?.state === 'connected' || undefined)
    await first.installed
    first.link.stop()
    await until(() => attempts === 1 || undefined)
    const second = control(address, [NOTIFY], SECRET, 2)
    await until(() => second.states.at(-1)?.state === 'connected' || undefined)
    // The recovery waits behind the first round's slow 503 and its retry.
    release503?.()
    await until(() => attempts === 2 || undefined)
    release200?.()
    await until(() => recoveries.length === 1 || undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
    // Its round is over: the next outage is a new one, not one the earlier report still blocks.
    second.link.stop()
    // Two attempts (503, then 200) are this round; the next outage adds one more.
    await until(() => offline.length === 3 || undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(offline).toHaveLength(3)
    expect(recoveries).toHaveLength(1)
  })

  it('starts no new POST after stop once the default sender received a 503', async () => {
    const requests: string[] = []
    const receiver = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        requests.push(body)
        response.statusCode = 503
        response.end('no')
      })
    })
    receiver.listen(0, '127.0.0.1')
    await once(receiver, 'listening')
    stops.push(() => new Promise<void>((resolve) => receiver.close(() => resolve())))
    const port = (receiver.address() as { port: number }).port
    const server = new BridgeServer({
      port: 0, host: '127.0.0.1', trustLoopbackProxy: true, notifyGraceMs: 40,
      notify: { hosts: [`127.0.0.1:${port}`], allowPrivate: true }
    })
    const bridgePort = await server.start()
    stops.push(() => server.stop())
    const connected = control(`127.0.0.1:${bridgePort}`, [{ ...NOTIFY, url: `http://127.0.0.1:${port}/phone-a` }])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => requests.length === 1 || undefined)
    await server.stop()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(requests).toHaveLength(1)
  })

  it('does not revive a stopped retry by starting the bridge again', async () => {
    const requests: string[] = []
    const receiver = createServer((request, response) => {
      request.setEncoding('utf8')
      request.on('data', () => {})
      request.on('end', () => {
        requests.push(request.url ?? '')
        response.statusCode = 503
        response.end('no')
      })
    })
    receiver.listen(0, '127.0.0.1')
    await once(receiver, 'listening')
    stops.push(() => new Promise<void>((resolve) => receiver.close(() => resolve())))
    const port = (receiver.address() as { port: number }).port
    const server = new BridgeServer({
      port: 0, host: '127.0.0.1', trustLoopbackProxy: true, notifyGraceMs: 40,
      notify: { hosts: [`127.0.0.1:${port}`], allowPrivate: true }
    })
    const bridgePort = await server.start()
    stops.push(() => server.stop())
    const connected = control(`127.0.0.1:${bridgePort}`, [{ ...NOTIFY, url: `http://127.0.0.1:${port}/phone-a` }])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => requests.length === 1 || undefined)
    await server.stop()
    await server.start()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(requests).toHaveLength(1)
  })

  it('starts no POST after stop while the outage address is still resolving', async () => {
    const posts: string[] = []
    let release: () => void = () => {}
    const gated = new Promise<void>((resolve) => { release = resolve })
    let lookups = 0
    const fixture = await bridge(undefined, {
      notifyGraceMs: 40,
      resolve: async () => {
        lookups += 1
        if (lookups >= 2) await gated
        return PUBLIC
      },
      post: async (url) => { posts.push(url) }
    })
    const connected = control(fixture.address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => lookups >= 2 || undefined)
    await fixture.server.stop()
    release()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])
  })

  it('starts no retry after stop while a recovery POST is being retried', async () => {
    const bodies: string[] = []
    let recoveryAttempts = 0
    const fixture = await bridge(undefined, {
      notifyGraceMs: 40,
      post: async (_url, body) => {
        bodies.push(body)
        if (!body.includes('已恢复')) return
        recoveryAttempts += 1
        if (recoveryAttempts === 1) throw new Error('HTTP 503')
      }
    })
    const connected = control(fixture.address, [NOTIFY])
    await until(() => connected.states.at(-1)?.state === 'connected' || undefined)
    await connected.installed
    connected.link.stop()
    await until(() => bodies.some((body) => body.includes('已离线')) || undefined)
    const back = control(fixture.address, [NOTIFY], SECRET, 2)
    await until(() => back.states.at(-1)?.state === 'connected' || undefined)
    await back.installed
    await until(() => recoveryAttempts === 1 || undefined)
    await fixture.server.stop()
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(recoveryAttempts).toBe(1)
    back.link.stop()
  })

  it('never sends a push address over a plain ws:// control link', async () => {
    const posts: string[] = []
    const { address } = await bridge(undefined, { notifyGraceMs: 40, post: async (url) => { posts.push(url) } })
    const states: BridgeLinkState[] = []
    // Production has no `allowPlainNotify`: a push address is a bearer secret and only a `wss://`
    // link whose certificate Node verified may carry it.
    const link = new BridgeLink({
      address, id: ID, secret: SECRET, notify: { devices: [NOTIFY], version: 1 },
      onSocket: (socket) => socket.on('message', (data, binary) => socket.send(data, { binary })),
      onState: (state) => states.push(state)
    })
    link.start()
    stops.push(() => link.stop())
    await until(() => states.at(-1)?.state === 'connected' || undefined)
    expect(states.at(-1)?.features).toEqual(['notify-v3'])
    link.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(posts).toEqual([])
  })
})

// These drive the bridge through its default HTTP sender against a real receiver, so a held
// response or a cross-reconnect retry is what the phone would actually see.
describe('independent bridge delivery and recovery rounds', () => {
  const stops: (() => unknown)[] = []
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop()
  })

  type Hit = { url: string; body: string; title: string | string[] | undefined; at: number; response: ServerResponse; status?: number }

  async function realBridge(extra: Partial<BridgeServerOptions> = {}, hostname = '127.0.0.1') {
    const hits: Hit[] = []
    const settle = (hit: Hit, status = 200) => {
      if (hit.status !== undefined) return
      hit.status = status
      hit.response.writeHead(status)
      hit.response.end()
    }
    let responder: (hit: Hit) => void = (hit) => settle(hit)
    const receiver = createServer((request, response) => {
      request.setEncoding('utf8')
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        const hit: Hit = { url: request.url ?? '', body, title: request.headers.title, at: Date.now(), response }
        hits.push(hit)
        responder(hit)
      })
    })
    receiver.listen(0, '127.0.0.1')
    await once(receiver, 'listening')
    stops.push(() => {
      for (const hit of hits) settle(hit)
      return new Promise<void>((resolve) => receiver.close(() => resolve()))
    })
    const local = receiver.address()
    if (!local || typeof local === 'string') throw new Error('Missing TCP address')
    const bridge = new BridgeServer({
      port: 0, host: '127.0.0.1', trustLoopbackProxy: true, notifyGraceMs: 60,
      notify: { hosts: [hostname + ':' + local.port], allowPrivate: true }, ...extra
    })
    const port = await bridge.start()
    stops.push(() => bridge.stop())
    const makeDevice = (id: string, path = id, recovery = true): BridgeNotifyDevice => ({
      id, url: 'http://' + hostname + ':' + local.port + '/' + path, name: 'Studio', recovery, utcOffsetMinutes: 480
    })
    // Opens without waiting for the prepare answer, so a test can hold it on DNS.
    async function open(version: number, devices: BridgeNotifyDevice[], controlPort = port) {
      const replies: BridgeNotifyStatus[] = []
      const states: string[] = []
      const link = new BridgeLink({
        address: '127.0.0.1:' + controlPort, id: ID, secret: SECRET, allowPlainNotify: true,
        notify: { devices, version }, onSocket() {}, onState(state) { states.push(state.state) }, onNotifyStatus(status) { replies.push(status) }
      })
      link.start()
      stops.push(() => link.stop())
      return {
        link, replies, states,
        async prepared(expectedVersion = version, expectedDevices = devices) {
          const status = await until(() => replies.find((entry) => entry.phase === 'prepare' && entry.version === expectedVersion))
          expect(status).toMatchObject({ version: expectedVersion, accepted: expectedDevices.map((device) => device.id) })
        },
        async commit(chosen: BridgeNotifyDevice[], expectedVersion = version) {
          const index = replies.length
          link.setNotify({ devices: chosen, version: expectedVersion }, 'commit')
          const reply = await until(() => replies[index])
          expect(reply).toMatchObject({ version: expectedVersion, phase: 'commit', accepted: chosen.map((device) => device.id), rejected: [] })
        }
      }
    }
    async function connect(version: number, devices: BridgeNotifyDevice[], controlPort = port) {
      const opened = await open(version, devices, controlPort)
      await opened.prepared()
      return opened
    }
    return {
      bridge, hits, port, makeDevice, open, connect, settle,
      respond(fn: (hit: Hit) => void) { responder = fn },
      offline() { return hits.filter((hit) => hit.body.includes('已离线')) },
      recoveries() { return hits.filter((hit) => hit.body.includes('已恢复')) }
    }
  }

  it('keeps the original last-online through a 503 retry across a reconnect, and uses the new time next round', async () => {
    let clock = Date.UTC(2026, 11, 3, 15, 59, 50)
    const f = await realBridge({ now: () => clock })
    const phone = f.makeDevice('phone-a')
    f.respond((hit) => { if (f.hits.length > 1) f.settle(hit) })
    const before = await f.connect(1, [phone])
    await before.commit([phone])
    before.link.stop()
    const first = await until(() => f.hits[0])
    // Cross midnight in the computer's own time zone (+08:00) while the first POST is unanswered.
    clock = Date.UTC(2026, 11, 3, 16, 1, 30)
    const after = await f.connect(2, [phone])
    await after.commit([phone])
    f.settle(first, 503)
    const retry = await until(() => f.hits[1])
    await until(() => f.hits[2])
    expect(first.body).toBe('电脑 Studio 已离线，上次在线 2026-12-03 23:59')
    // The retry straddles the reconnect, but it answers the outage that began before it.
    expect(retry.body).toBe(first.body)
    expect(f.hits[2]!.body).toBe('电脑 Studio 已恢复连接')
    // Only the next outage is a new round, and it reads the newer last-online moment.
    after.link.stop()
    const next = await until(() => f.hits[3])
    expect(next.body).toBe('电脑 Studio 已离线，上次在线 2026-12-04 00:01')
  })

  it('keeps a round\'s rendered name and time zone through a reconnect, and renders the next round afresh', async () => {
    let clock = Date.UTC(2026, 10, 1, 5, 59, 50)
    const f = await realBridge({ now: () => clock })
    const phone = { ...f.makeDevice('phone-a'), name: 'Studio', utcOffsetMinutes: -240 }
    f.respond((hit) => { if (f.hits.length > 1) f.settle(hit) })
    const before = await f.connect(1, [phone])
    await before.commit([phone])
    before.link.stop()
    const first = await until(() => f.hits[0])
    // The computer falls back out of daylight saving and gets renamed while its first POST is unanswered.
    clock = Date.UTC(2026, 10, 1, 6, 0, 2)
    const fallBack = { ...phone, name: 'Loft', utcOffsetMinutes: -300 }
    const after = await f.connect(2, [fallBack])
    await after.commit([fallBack])
    f.settle(first, 503)
    const retry = await until(() => f.hits[1])
    const recovery = await until(() => f.hits[2])
    after.link.stop()
    const next = await until(() => f.hits[3])
    expect(first.body).toBe('电脑 Studio 已离线，上次在线 2026-11-01 01:59')
    // The retry and the recovery answer the outage that began before the reconnect, so they still read
    // the old name and zone; only the next round uses the new registration.
    expect(retry.body).toBe(first.body)
    expect(recovery.body).toBe('电脑 Studio 已恢复连接')
    expect(next.body).toBe('电脑 Loft 已离线，上次在线 2026-11-01 01:00')
  })

  it('resumes a recovery held on DNS when the control link blinks and comes back inside the grace', async () => {
    let hold = false
    let pendingLookups = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const f = await realBridge({
      notifyGraceMs: 1000,
      resolve: async () => {
        if (hold) {
          pendingLookups += 1
          await gate
        }
        return [{ address: '127.0.0.1', family: 4 }]
      }
    }, 'localhost')
    const phone = f.makeDevice('phone-a')
    const first = await f.connect(1, [phone])
    await first.commit([phone])
    first.link.stop()
    await until(() => f.offline()[0], 4000)
    const second = await f.connect(2, [phone])
    hold = true
    await second.commit([phone])
    await until(() => (pendingLookups === 1 ? true : undefined))
    // A blink shorter than the grace: the DNS answer lands while this control socket is gone.
    second.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    hold = false
    release()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(f.offline()).toHaveLength(1)
    expect(f.recoveries()).toHaveLength(0)
    // Back inside the grace and re-registered: only the round's owed recovery goes out, once.
    const third = await f.connect(3, [phone])
    await third.commit([phone])
    await third.commit([phone])
    await until(() => f.recoveries()[0], 4000)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.offline()).toHaveLength(1)
    expect(f.recoveries()).toHaveLength(1)
    expect(f.recoveries()[0]!.status).toBe(200)
  })

  it('resumes a recovery refused with 503 across a real automatic reconnect', async () => {
    const f = await realBridge({ notifyGraceMs: 2500 })
    const phone = f.makeDevice('phone-a')
    // The recovery's answer is held until the blip is seen, so its refusal straddles the reconnect.
    f.respond((hit) => { if (f.hits.length !== 2) f.settle(hit) })
    const first = await f.connect(1, [phone])
    await first.commit([phone])
    first.link.stop()
    await until(() => f.offline()[0], 4000)
    const clients = new Set<Socket>()
    const proxy = createTcpServer((from) => {
      const to = createConnection({ host: '127.0.0.1', port: f.port })
      clients.add(from)
      from.on('error', () => to.destroy())
      to.on('error', () => from.destroy())
      from.once('close', () => {
        clients.delete(from)
        to.destroy()
      })
      to.once('close', () => from.destroy())
      from.pipe(to).pipe(from)
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    stops.push(async () => {
      for (const client of clients) client.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    })
    const controlPort = (proxy.address() as { port: number }).port
    const second = await f.connect(2, [phone], controlPort)
    await second.commit([phone])
    const rejected = await until(() => f.recoveries()[0])
    const live = await until(() => [...clients][0])
    live.destroy()
    await until(() => (second.states.includes('failed') ? true : undefined))
    f.settle(rejected, 503)
    // BridgeLink reconnects on its own and re-registers; the refusal must only cost one attempt.
    await until(() => (second.replies.filter((status) => status.phase === 'prepare').length === 2 ? true : undefined))
    await second.commit([phone])
    await second.commit([phone])
    await until(() => f.recoveries()[1], 4000)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.offline()).toHaveLength(1)
    expect(f.recoveries().map((hit) => hit.status)).toEqual([503, 200])
  })

  it('resumes each phone\'s recovery independently after a blink', async () => {
    const f = await realBridge({ notifyGraceMs: 1000 })
    const a = f.makeDevice('phone-a')
    const b = f.makeDevice('phone-b')
    // Offline notices settle at once; the two recoveries stay held so their answers straddle the blink,
    // while a resumed retry beyond the first pair lands normally.
    f.respond((hit) => {
      if (!hit.body.includes('已恢复') || f.recoveries().length > 2) f.settle(hit)
    })
    const first = await f.connect(1, [a, b])
    await first.commit([a, b])
    first.link.stop()
    await until(() => (f.offline().length === 2 ? true : undefined), 4000)
    const second = await f.connect(2, [a, b])
    await second.commit([a, b])
    await until(() => (f.recoveries().length === 2 ? true : undefined))
    const recoveryA = f.recoveries().find((hit) => hit.url === '/phone-a')!
    const recoveryB = f.recoveries().find((hit) => hit.url === '/phone-b')!
    second.link.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    f.settle(recoveryA, 200)
    f.settle(recoveryB, 503)
    // The refused phone's retry window passes while the link is still down.
    await new Promise((resolve) => setTimeout(resolve, 200))
    const third = await f.connect(3, [a, b])
    await third.commit([a, b])
    await third.commit([a, b])
    await until(() => (f.recoveries().filter((hit) => hit.url === '/phone-b').length === 2 ? true : undefined), 4000)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.offline()).toHaveLength(2)
    // One recovery already settled; the other resumes with its remaining attempt alone.
    expect(f.recoveries().filter((hit) => hit.url === '/phone-a').map((hit) => hit.status)).toEqual([200])
    expect(f.recoveries().filter((hit) => hit.url === '/phone-b').map((hit) => hit.status)).toEqual([503, 200])
  })

  // A prepare must withdraw an address it stops naming before its own DNS lookup can yield: an older
  // recovery still resolving would otherwise read the old grant and post to the withdrawn topic.
  it.each(['on the current link', 'after a short blip'])(
    'withdraws a moved address before its DNS answer, so %s gets no recovery on the old topic',
    async (mode) => {
      let lookups = 0
      const seen: number[] = []
      let releaseOld!: () => void
      let releaseNew!: () => void
      const oldLookup = new Promise<void>((resolve) => { releaseOld = resolve })
      const newLookup = new Promise<void>((resolve) => { releaseNew = resolve })
      const f = await realBridge({
        notifyGraceMs: 250,
        resolve: async () => {
          const index = ++lookups
          seen.push(index)
          if (index === 4) await oldLookup
          if (index === 5) await newLookup
          return [{ address: '127.0.0.1', family: 4 }]
        }
      }, 'localhost')
      const original = f.makeDevice('phone-a', 'old-topic')
      const moved = f.makeDevice('phone-a', 'new-topic')
      const first = await f.connect(1, [original])
      await first.commit([original])
      first.link.stop()
      await until(() => f.hits[0], 4000)
      const second = await f.connect(2, [original])
      await second.commit([original])
      // The reconnect's recovery is held in its own DNS lookup.
      await until(() => (seen.includes(4) ? true : undefined), 4000)
      let third = second
      if (mode === 'after a short blip') {
        second.link.stop()
        third = await f.open(3, [moved])
      } else {
        second.link.setNotify({ devices: [moved], version: 3 }, 'prepare')
      }
      // The new address is resolving; release the old recovery before that lookup answers.
      await until(() => (seen.includes(5) ? true : undefined), 4000)
      releaseOld()
      await new Promise((resolve) => setTimeout(resolve, 80))
      releaseNew()
      await third.prepared(3, [moved])
      await third.commit([moved], 3)
      await new Promise((resolve) => setTimeout(resolve, 150))
      // Only the first outage's notice reached the old topic; the recovery never did.
      expect(f.hits.map(({ url, body }) => [url, body.includes('已恢复')])).toEqual([['/old-topic', false]])
    }
  )

  it('cancels an earlier recovery that is still waiting on the offline POST when a new round begins', async () => {
    const f = await realBridge()
    const phones = [f.makeDevice('phone-a'), f.makeDevice('phone-b')]
    // The first round's two notices are accepted by the bridge but their answers are held.
    f.respond((hit) => { if (f.hits.length > 2) f.settle(hit) })
    const first = await f.connect(1, phones)
    await first.commit(phones)
    first.link.stop()
    await until(() => f.hits[1])
    const second = await f.connect(2, phones)
    for (const phone of phones) await second.commit([phone])
    second.link.stop()
    await until(() => f.hits[3])
    expect(f.hits.slice(2).map((hit) => hit.url).sort()).toEqual(['/phone-a', '/phone-b'])
    expect(f.hits.every((hit) => hit.body.includes('已离线'))).toBe(true)
    // The old round's responses arrive after the next outage notified both phones.
    f.settle(f.hits[0]!)
    f.settle(f.hits[1]!)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.recoveries()).toHaveLength(0)
    // The round that started while the computer stayed gone keeps its own recovery.
    const third = await f.connect(3, phones)
    for (const phone of phones) await third.commit([phone])
    await until(() => f.recoveries().length === 2 ? true : undefined)
    expect(f.recoveries().map((hit) => hit.url).sort()).toEqual(['/phone-a', '/phone-b'])
  })

  it('cancels an earlier recovery still resolving DNS when a new round begins', async () => {
    let gate = false
    let open: () => void = () => {}
    const opened = new Promise<void>((resolve) => { open = resolve })
    let lookups = 0
    const f = await realBridge({
      resolve: async () => {
        lookups += 1
        if (gate) await opened
        return [{ address: '127.0.0.1', family: 4 }]
      }
    })
    const phones = [f.makeDevice('phone-a'), f.makeDevice('phone-b')]
    const first = await f.connect(1, phones)
    await first.commit(phones)
    first.link.stop()
    await until(() => f.offline().length === 2 ? true : undefined)
    const second = await f.connect(2, phones)
    // The reconnect's two recoveries are now stuck in the DNS check.
    gate = true
    await second.commit(phones)
    await until(() => lookups === 8 ? true : undefined)
    second.link.stop()
    // The new round's two notice checks are held too; release them all together.
    await until(() => lookups === 10 ? true : undefined)
    open()
    await until(() => f.offline().length === 4 ? true : undefined)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(f.recoveries()).toHaveLength(0)
    expect(f.offline().slice(2).map((hit) => hit.url).sort()).toEqual(['/phone-a', '/phone-b'])
  })

  it('cancels an earlier recovery during its 503 retry when a new round begins', async () => {
    const f = await realBridge({ notifyGraceMs: 30 })
    const phones = [f.makeDevice('phone-a'), f.makeDevice('phone-b')]
    f.respond((hit) => f.settle(hit, hit.body.includes('已恢复') ? 503 : 200))
    const first = await f.connect(1, phones)
    await first.commit(phones)
    first.link.stop()
    await until(() => f.offline().length === 2 ? true : undefined)
    const second = await f.connect(2, phones)
    await second.commit(phones)
    await until(() => f.recoveries().length === 2 ? true : undefined)
    // Both recoveries were refused and are waiting out their retry delay when the computer goes.
    second.link.stop()
    await until(() => f.offline().length === 4 ? true : undefined)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.recoveries()).toHaveLength(2)
    expect(f.recoveries().every((hit) => hit.status === 503)).toBe(true)
    expect(f.offline().slice(2).map((hit) => hit.url).sort()).toEqual(['/phone-a', '/phone-b'])
  })
})
