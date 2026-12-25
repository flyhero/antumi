import { connect } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { browserHostUrl } from '@antumi/protocol/node'
import { startHostServer, type HostHandlers, type HostServer } from './host-server'

const unused = (): never => {
  throw new Error('unused in test')
}

const handlers: HostHandlers = {
  'plugin.session': unused,
  status: unused,
  'tabs.list': unused,
  'tabs.open': unused,
  'tabs.close': unused,
  'tabs.closeAll': unused,
  'tabs.share': unused,
  capture: unused,
  'capture.cancel': unused,
  devtools: unused,
  navigate: unused,
  viewport: unused,
  snapshot: unused,
  screenshot: unused,
  click: unused,
  type: unused,
  press: unused,
  hover: unused,
  scroll: unused,
  select: unused,
  wait: unused,
  console: unused,
  upload: unused,
  'downloads.list': unused,
  'downloads.action': unused,
  'host.resolve': unused,
  shutdown: unused
}

describe('startHostServer', () => {
  let server: HostServer | null = null

  afterEach(async () => {
    if (server) {
      await server.close()
      server = null
    }
  })

  it('refuses a malformed upgrade URL without crashing and keeps accepting valid clients', async () => {
    const host = await startHostServer(handlers)
    server = host
    const statusLine = await new Promise<string>((resolve, reject) => {
      let response = ''
      const socket = connect(host.port, '127.0.0.1', () => {
        socket.write('GET //: HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
      })
      socket.on('data', (chunk) => { response += chunk.toString() })
      socket.on('close', () => resolve(response.split('\r\n')[0] ?? ''))
      socket.on('error', (error) => {
        if (response) resolve(response.split('\r\n')[0] ?? '')
        else reject(error)
      })
    })
    expect(statusLine).toMatch(/^HTTP\/1\.1 401\b/)

    const client = new WebSocket(browserHostUrl({ port: host.port, token: host.admit('local') }))
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve())
      client.once('error', reject)
    })
    client.close()
  })

  it('ties a socket to the host whose token it came with, until that host is let go of', async () => {
    const asked: string[] = []
    const host = await startHostServer({ ...handlers, 'tabs.list': (_params, from) => { asked.push(from); return { tabs: [] } } })
    server = host
    const open = (token: string) => new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(browserHostUrl({ port: host.port, token }))
      socket.once('open', () => resolve(socket))
      socket.once('error', reject)
    })
    const here = host.admit('local')
    const there = host.admit('ssh:a')
    expect(host.admit('ssh:a')).toBe(there)
    expect(there).not.toBe(here)
    await expect(open('unknown')).rejects.toThrow('401')
    const a = await open(there)
    const heard = new Promise<string>((resolve) => a.once('message', (data) => resolve(data.toString())))
    host.emit('local', { event: 'tabs', tabs: [] })
    a.send(JSON.stringify({ id: 1, method: 'tabs.list', params: {} }))
    // The answer is the first it hears: the other host's event did not come.
    expect(JSON.parse(await heard)).toEqual({ id: 1, result: { tabs: [] } })
    expect(asked).toEqual(['ssh:a'])

    const closed = new Promise<void>((resolve) => a.once('close', () => resolve()))
    host.dismiss('ssh:a')
    await closed
    await expect(open(there)).rejects.toThrow('401')
    expect(host.admit('ssh:a')).not.toBe(there)
    const own = await open(here)
    own.close()
  })
})
