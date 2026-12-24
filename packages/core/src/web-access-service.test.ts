import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebAccessStatus } from '@antumi/protocol'
import { fakeConnection, until, type FakeConnection } from './fake-connection'
import type { Connection } from './rpc-server'
import { forkWebGateway, WebAccessService, type WebAccessServiceOptions, type WebGatewayLauncher } from './web-access-service'
import type { CoreToWebGateway, WebGatewayToCore } from './web-gateway-ipc'

const VERSION = '9.9.9'
const DAY = 24 * 60 * 60_000

function interfaceFolder(dir: string, version = VERSION): string {
  mkdirSync(path.join(dir, 'assets'), { recursive: true })
  writeFileSync(path.join(dir, 'web.html'), '<!doctype html><title>Antumi</title>')
  writeFileSync(path.join(dir, 'web-build.json'), JSON.stringify({ version, build: 'b1' }))
  return dir
}

type Launched = { sent: CoreToWebGateway[]; say(message: WebGatewayToCore): void; exit(): void; stopped: boolean }

describe('WebAccessService', () => {
  let home: string
  let own: string
  let now: number
  let launched: Launched[]
  let changes: WebAccessStatus[]
  let connections: Set<Connection>
  let services: WebAccessService[]

  const launch: WebGatewayLauncher = (onMessage, onExit) => {
    const gateway: Launched = { sent: [], say: onMessage, exit: onExit, stopped: false }
    launched.push(gateway)
    return { send: (message) => { gateway.sent.push(message) }, stop: async () => { gateway.stopped = true } }
  }
  const make = (options: Partial<WebAccessServiceOptions> = {}) => {
    const service = new WebAccessService({ home, version: VERSION, ownFiles: own, connections: () => connections, changed: (status) => changes.push(status), launch, now: () => now, ...options })
    services.push(service)
    return service
  }
  const running = async () => {
    const service = make()
    await service.start('ws://core')
    await service.setEnabled(true)
    launched.at(-1)!.say({ type: 'listening', port: 7840 })
    return service
  }
  const signIn = async (code: string, name = 'Chrome', gateway = launched.at(-1)!) => {
    const requestId = `r${gateway.sent.length}`
    gateway.say({ type: 'signIn', requestId, code, name })
    return await until(() => {
      const answer = gateway.sent.find((message) => message.type === 'signedIn' && message.requestId === requestId)
      return answer?.type === 'signedIn' ? { given: answer.answer } : undefined
    })
  }
  const signedIn = async (service: WebAccessService) => {
    const { given } = await signIn(service.beginSignIn().code)
    if (!given) throw new Error('refused')
    return given
  }
  const file = () => path.join(home, 'web-access.json')
  const connect = (): { connection: Connection; fake: FakeConnection } => {
    const fake = fakeConnection()
    const connection: Connection = fake
    connections.add(connection)
    fake.onClose(() => connections.delete(connection))
    return { connection, fake }
  }

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'antumi-web-'))
    own = path.join(home, 'none')
    now = 1_800_000_000_000
    launched = []
    changes = []
    connections = new Set()
    services = []
    interfaceFolder(path.join(home, 'built'))
    own = path.join(home, 'built')
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    for (const service of services) await service.stop()
    rmSync(home, { recursive: true, force: true })
  })

  it('costs nothing while off: no program, no file', async () => {
    const service = make()
    await service.start('ws://core')
    expect(service.status()).toEqual({ enabled: false, port: 7840, state: 'off', error: null, origins: [], lanProxy: false, devices: [] })
    expect(launched).toHaveLength(0)
    expect(readdirSync(home)).toEqual(['built'])
  })

  it('starts the gateway when turned on, and again with core', async () => {
    const service = make()
    await service.start('ws://core')
    expect((await service.setEnabled(true)).state).toBe('starting')
    const start = launched[0]!.sent[0]
    expect(start).toMatchObject({ type: 'start', config: { port: 7840, coreUrl: 'ws://core', files: own, drops: path.join(home, 'drops'), origins: [], devices: [] } })
    launched[0]!.say({ type: 'listening', port: 7840 })
    expect(changes.at(-1)?.state).toBe('running')
    expect(statSync(file()).mode & 0o777).toBe(process.platform === 'win32' ? statSync(file()).mode & 0o777 : 0o600)
    const again = make()
    await again.start('ws://core')
    expect(launched).toHaveLength(2)
    await service.setEnabled(false)
    expect(launched[0]!.stopped).toBe(true)
    expect(service.status().state).toBe('off')
  })

  it('says it has no files rather than serving another version\'s, and takes what the app provides', async () => {
    own = path.join(home, 'none')
    const service = make()
    await service.start('ws://core')
    expect((await service.setEnabled(true)).state).toBe('missing-files')
    expect(launched).toHaveLength(0)
    const old = interfaceFolder(path.join(home, 'web-files', 'old'), '9.9.8')
    await expect(service.provideFiles(old)).rejects.toMatchObject({ reason: 'web-files-invalid' })
    await expect(service.provideFiles('web-files/old')).rejects.toMatchObject({ reason: 'web-files-invalid' })
    await expect(service.provideFiles(path.join(home, 'nowhere'))).rejects.toMatchObject({ reason: 'web-files-invalid' })
    expect(readdirSync(path.join(home, 'web-files'))).toEqual(['old'])
    const fresh = interfaceFolder(path.join(home, 'web-files', 'fresh'))
    expect((await service.provideFiles(fresh)).state).toBe('starting')
    expect(readdirSync(path.join(home, 'web-files'))).toEqual(['fresh'])
    // Remembered for the next start.
    const again = make()
    await again.start('ws://core')
    expect(launched.at(-1)!.sent[0]).toMatchObject({ config: { files: fresh } })
  })

  it('signs one browser in with one code, and keeps a hash of its token alone', async () => {
    const service = await running()
    const { code, expiresAt } = service.beginSignIn()
    expect(expiresAt).toBe(now + 5 * 60_000)
    expect((await signIn('wrong')).given).toBeNull()
    const { given } = await signIn(code, ' Chrome\n on Mac ')
    expect(Buffer.from(given!.token, 'base64url')).toHaveLength(32)
    expect((await signIn(code)).given).toBeNull()
    const saved = readFileSync(file(), 'utf8')
    expect(saved).not.toContain(given!.token)
    expect(saved).not.toContain(code)
    expect(service.status().devices).toEqual([{ id: given!.deviceId, name: 'Chrome  on Mac', signedInAt: now, lastSeenAt: now, online: false }])
    // The gateway knows the browser before the browser has its token.
    const sent = launched[0]!.sent
    const devices = sent.findIndex((message) => message.type === 'devices' && message.devices.some((device) => device.id === given!.deviceId))
    expect(devices).toBeGreaterThan(0)
    expect(devices).toBeLessThan(sent.findIndex((message) => message.type === 'signedIn' && message.answer !== null))
  })

  it('withdraws a code after five minutes, when another is made, and when web access goes off', async () => {
    const service = await running()
    const first = service.beginSignIn().code
    const second = service.beginSignIn().code
    expect((await signIn(first)).given).toBeNull()
    now += 5 * 60_000
    expect((await signIn(second)).given).toBeNull()
    const third = service.beginSignIn().code
    await service.setEnabled(false)
    expect(() => service.beginSignIn()).toThrow(expect.objectContaining({ reason: 'web-not-running' }))
    await service.setEnabled(true)
    launched.at(-1)!.say({ type: 'listening', port: 7840 })
    expect((await signIn(third)).given).toBeNull()
  })

  it('holds a connection to its browser, and refuses one it does not know or that is another client\'s', async () => {
    const service = await running()
    const { deviceId } = await signedIn(service)
    const { connection, fake } = connect()
    expect(() => service.authorize(connection, 'someone')).toThrow(expect.objectContaining({ reason: 'web-device-unknown' }))
    expect(connection.web).toBeUndefined()
    service.authorize(connection, deviceId)
    expect(connection.web).toEqual({ deviceId })
    expect(service.status().devices[0]?.online).toBe(true)
    expect(() => service.authorize(connection, deviceId)).toThrow(expect.objectContaining({ reason: 'web-not-allowed' }))
    const phone = connect().connection
    phone.mobile = { deviceId: 'phone', access: 'view' }
    expect(() => service.authorize(phone, deviceId)).toThrow(expect.objectContaining({ reason: 'web-not-allowed' }))
    fake.close()
    expect(changes.at(-1)?.devices[0]?.online).toBe(false)
  })

  it('signs a browser out at once, itself or by the desktop, but never one by another', async () => {
    const service = await running()
    const [a, b] = [await signedIn(service), await signedIn(service)]
    const [one, two, other] = [connect(), connect(), connect()]
    service.authorize(one.connection, a.deviceId)
    service.authorize(two.connection, a.deviceId)
    service.authorize(other.connection, b.deviceId)
    await expect(service.revoke(b.deviceId, one.connection)).rejects.toMatchObject({ reason: 'web-self-only' })
    const status = await service.revoke(a.deviceId, one.connection)
    expect(status.devices.map((device) => device.id)).toEqual([b.deviceId])
    expect(one.connection.web?.revoked).toBe(true)
    // Its other tab goes now; this one once it has its answer.
    expect([...connections]).toEqual([one.connection, other.connection])
    await until(() => connections.size === 1 || undefined)
    const last = launched[0]!.sent.at(-1)
    expect(last?.type === 'devices' && last.devices.map((device) => device.id)).toEqual([b.deviceId])
    await expect(service.revoke(a.deviceId)).rejects.toMatchObject({ reason: 'web-device-unknown' })
    expect(readFileSync(file(), 'utf8')).not.toContain(a.deviceId)
  })

  it('forgets a browser unused for thirty days, and one in use never', async () => {
    const service = await running()
    const [a, b] = [await signedIn(service), await signedIn(service)]
    const { connection } = connect()
    service.authorize(connection, a.deviceId)
    now += 30 * DAY
    expect(service.status().devices.map((device) => device.id)).toEqual([a.deviceId])
    expect(() => service.authorize(connect().connection, b.deviceId)).toThrow(expect.objectContaining({ reason: 'web-device-unknown' }))
  })

  it('counts a browser that stays connected as seen, while the gateway runs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const service = await running()
    const { deviceId } = await signedIn(service)
    service.authorize(connect().connection, deviceId)
    now += 7 * 60 * 60_000
    vi.advanceTimersByTime(6 * 60 * 60_000)
    expect(service.status().devices[0]?.lastSeenAt).toBe(now)
    await service.setEnabled(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('writes when a browser was last seen every few minutes, not at each connection', async () => {
    const service = await running()
    const { deviceId } = await signedIn(service)
    const seen = () => JSON.parse(readFileSync(file(), 'utf8')).devices[0].lastSeenAt
    const before = now
    now += 60_000
    service.authorize(connect().connection, deviceId)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(seen()).toBe(before)
    expect(service.status().devices[0]?.lastSeenAt).toBe(now)
    now += 5 * 60_000
    service.authorize(connect().connection, deviceId)
    await until(() => seen() === now || undefined)
  })

  it('gives a browser\'s pictures one address across restarts, another for each browser', async () => {
    const service = await running()
    await signedIn(service)
    await signedIn(service)
    await service.setPort(7841)
    const start = launched.at(-1)!.sent[0]
    const keys = start?.type === 'start' ? start.config.devices.map((device) => device.filesKey) : []
    expect(new Set(keys).size).toBe(2)
    const again = make()
    await again.start('ws://core')
    const restarted = launched.at(-1)!.sent[0]
    expect(restarted?.type === 'start' && restarted.config.devices.map((device) => device.filesKey)).toEqual(keys)
  })

  it('starts a gateway that died again, more slowly each time, but not on a taken port', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const service = await running()
    launched[0]!.exit()
    expect(service.status().state).toBe('starting')
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(launched).toHaveLength(2))
    // Up for a moment only, it still counts as failing.
    launched[1]!.say({ type: 'listening', port: 7840 })
    launched[1]!.exit()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(launched).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(launched).toHaveLength(3))
    launched[2]!.say({ type: 'failed', reason: 'port-in-use', message: 'listen EADDRINUSE' })
    launched[2]!.exit()
    expect(service.status()).toMatchObject({ state: 'failed', error: 'port-in-use' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(launched).toHaveLength(3)
    await service.setPort(7841)
    expect(launched).toHaveLength(4)
  })

  it('listens to the local network only once asked, and remembers it', async () => {
    const service = await running()
    expect(launched[0]!.sent[0]).toMatchObject({ config: { lanProxy: false } })
    expect((await service.setLanProxy(true)).lanProxy).toBe(true)
    expect(launched[0]!.stopped).toBe(true)
    expect(launched[1]!.sent[0]).toMatchObject({ config: { lanProxy: true } })
    await service.setLanProxy(true)
    expect(launched).toHaveLength(2)
    expect(make().status().lanProxy).toBe(true)
  })

  it('stays up over settings it cannot read, and sets the file aside before writing its own', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    writeFileSync(file(), '{ "enabled": true, "devi')
    const service = make()
    await service.start('ws://core')
    expect(errors).toHaveBeenCalled()
    expect(service.status().enabled).toBe(false)
    expect(readFileSync(file(), 'utf8')).toContain('"devi')
    await service.setEnabled(true)
    expect(readFileSync(`${file()}.unreadable`, 'utf8')).toBe('{ "enabled": true, "devi')
    expect(JSON.parse(readFileSync(file(), 'utf8')).enabled).toBe(true)
  })

  it('loses only the entries it cannot read', async () => {
    const good = { id: 'a', name: 'Chrome', tokenHash: 'a'.repeat(64), signedInAt: now, lastSeenAt: now }
    writeFileSync(file(), JSON.stringify({ enabled: true, port: 80, origins: ['https://a.example', 'http://b.example'], devices: [good, { id: 'b' }] }))
    expect(make().status()).toMatchObject({ enabled: true, port: 7840, origins: ['https://a.example'], devices: [{ id: 'a' }] })
  })

  it('leaves the folder it was given alone when that is not under web-files', async () => {
    own = path.join(home, 'none')
    interfaceFolder(path.join(home, 'web-files', 'stale'))
    const elsewhere = interfaceFolder(path.join(home, 'app'))
    symlinkSync(elsewhere, path.join(home, 'link'))
    await make().provideFiles(path.join(home, 'link'))
    expect(readdirSync(path.join(home, 'web-files'))).toEqual([])
    expect(readdirSync(elsewhere)).toContain('web.html')
  })

  it('runs the gateway as a program of its own, and frees its port when turned off', async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const address = probe.address()
        probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
      })
    })
    const service = make({ launch: forkWebGateway, now: Date.now })
    await service.start('ws://127.0.0.1:9')
    await service.setPort(port)
    const get = () => new Promise<number | undefined>((resolve, reject) => {
      http.get({ port, host: '127.0.0.1', agent: false }, (response) => { response.resume(); resolve(response.statusCode) }).on('error', reject)
    })
    for (let round = 0; round < 2; round++) {
      await service.setEnabled(true)
      await until(() => service.status().state === 'running' || undefined, 15_000)
      expect(await get()).toBe(200)
      await service.setEnabled(false)
      await expect(get()).rejects.toThrow()
    }
  }, 40_000)
})
