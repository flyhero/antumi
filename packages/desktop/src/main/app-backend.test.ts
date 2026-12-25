import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROTOCOL_VERSION, type CoreEndpoint } from '@antumi/protocol'
import { writeCoreEndpoint } from '@antumi/protocol/node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hostKey, type BackendLocation, type BackendProblem, type ConnectedHost, type HostKey } from '../shared/backend-location'
import { AppBackend } from './app-backend'
import type { BrowserMachine } from './browser/browser-machine'
import type { HostSession, StartupReports } from './backend-sessions'
import type { WslDistro } from './wsl/wsl-distros'

const dirs: string[] = []
const A: HostKey = 'ssh:dev@a'
const B: HostKey = 'ssh:dev@b'
const UBUNTU: WslDistro = { name: 'Ubuntu', isDefault: true, state: 'Running', version: 2 }
const LEGACY: WslDistro = { name: 'Legacy', isDefault: false, state: 'Stopped', version: 1 }
const NO_ROUTE = { kind: 'ssh-unreachable' as const, detail: 'no route' }

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function temporary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'antumi-backend-'))
  dirs.push(dir)
  return dir
}

const files = { read: async () => ({ kind: 'missing' as const }), isDirectory: async () => null, put: async () => ({ kind: 'too-large' as const }), editors: [], editorUrl: () => null }
const inDir = (dir: string) => ({
  hostsFile: join(dir, 'backend-hosts.json'),
  locationFile: join(dir, 'backend.json'),
  serversFile: join(dir, 'backend-servers.json'),
  version: '1.0.0', packaged: false, platform: 'darwin' as const, resources: dir, nodeCache: join(dir, 'node')
})

// Files as an app before this one, or an earlier run, left them.
type Left = { hosts?: unknown; location?: unknown; servers?: unknown }

// The app over a home of its own. Every host's backend is stood in for, and starts once the test says how.
async function app(left: Left = {}, { dir, distros = [], core = {} }: { dir?: string; distros?: WslDistro[]; core?: Partial<CoreEndpoint> } = {}) {
  const home = dir ?? await temporary()
  const text = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value)
  if (left.hosts !== undefined) await writeFile(join(home, 'backend-hosts.json'), text(left.hosts))
  if (left.location !== undefined) await writeFile(join(home, 'backend.json'), text(left.location))
  if (left.servers !== undefined) await writeFile(join(home, 'backend-servers.json'), text(left.servers))
  const opened: BackendLocation[] = []
  const made = new Map<HostKey, ReturnType<typeof session>[]>()
  const session = (host: HostKey, reports: StartupReports | null) => {
    let settle: (problem: BackendProblem | null) => void = () => {}
    const starting = new Promise<BackendProblem | null>((resolve) => { settle = resolve })
    const at: { endpoint: CoreEndpoint | null } = { endpoint: { port: made.size + 1, token: host, pid: 1, protocolVersion: PROTOCOL_VERSION, version: '1.0.0', ...core } }
    const parts = {
      where: host === 'local' ? null : { kind: 'ssh' as const, host },
      start: vi.fn(() => starting),
      endpoint: vi.fn(async () => at.endpoint),
      replaceOldDaemon: vi.fn(async () => {}),
      setBrowserHost: vi.fn(),
      stop: vi.fn(),
      toBackendPath: (path: string) => path,
      fromBackendPath: (path: string) => path,
      dialogStart: () => undefined,
      files: () => host === 'local' ? null : files,
      socksPort: vi.fn(async () => host === 'local' ? null : 1080)
    } satisfies HostSession
    const all = { ...parts, at, reports, settle }
    made.set(host, [...made.get(host) ?? [], all])
    return all
  }
  const local = session('local', null)
  const told: ConnectedHost[][] = []
  const ended: string[] = []
  // Which machine each host's core says it is on; one that is not here is too old to say.
  const machines = new Map<string, string>()
  const backend = new AppBackend({ ...inDir(home), onHostsChanged: (hosts) => told.push(hosts) }, {
    local,
    open: async (location, reports) => { opened.push(location); return session(hostKey(location), reports) },
    hostId: async (endpoint) => machines.get(endpoint.token) ?? null,
    wslSupported: async () => distros.length > 0,
    distros: async () => ({ status: 'ok', distros }),
    endConnection: async (destination) => { ended.push(destination) }
  })
  // The latest session opened for a host, once there is one.
  const at = (host: HostKey, nth = 0) => vi.waitFor(() => {
    const found = made.get(host)?.[nth]
    if (!found) throw new Error(`${host} was not opened`)
    return found
  })
  const states = async () => Object.fromEntries((await backend.hosts()).map(({ key, state }) => [key, state]))
  const read = async (file: string): Promise<unknown> => JSON.parse(await readFile(join(home, file), 'utf8'))
  const recorded = async () => ({ hosts: await read('backend-hosts.json'), servers: await read('backend-servers.json').catch(() => null) })
  return { backend, local, at, made, opened, told, states, recorded, home, machines, ended }
}

const three = { hosts: { on: ['local', A, B] }, servers: [{ host: 'dev@a', name: '生产机' }, { host: 'dev@b' }] }

describe('local coreEndpoint stale PID filtering', () => {
  it('returns null when local core.json holds a dead PID and returns the endpoint when PID is alive', async () => {
    const home = await temporary()
    vi.stubEnv('ANTUMI_HOME', home)
    const proc = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    if (proc.pid === undefined) throw new Error('child did not start')
    const deadPid = proc.pid
    await once(proc, 'exit')

    await writeCoreEndpoint({ port: 59999, token: 'stale', pid: deadPid, protocolVersion: 20 }, home)
    const { sessions } = new AppBackend(inDir(home))
    expect(await sessions.endpoint('local')).toBeNull()

    await writeCoreEndpoint({ port: 60000, token: 'live', pid: process.pid, protocolVersion: 20 }, home)
    expect(await sessions.endpoint('local')).toMatchObject({ port: 60000, token: 'live', pid: process.pid })
  })
})

describe('which hosts are on at the start', () => {
  it('is this machine on a fresh install', async () => {
    const { backend, local, opened, recorded, states } = await app()
    local.settle(null)
    await backend.start()
    expect(await states()).toEqual({ local: 'up' })
    expect(opened).toEqual([])
    expect(await recorded()).toEqual({ hosts: { on: ['local'] }, servers: null })
    expect(await backend.browserOwner()).toBe('local')
  })

  const server = { kind: 'ssh', host: 'dev@a', allowSharedStorage: true }
  it.each<[string, Left, HostKey[], unknown, HostKey]>([
    ['this machine', { location: { kind: 'local' }, servers: [{ host: 'dev@b' }] }, ['local'], [{ host: 'dev@b' }], 'local'],
    ['a distro', { location: { kind: 'wsl', distro: 'Ubuntu' } }, ['wsl:Ubuntu'], null, 'wsl:Ubuntu'],
    ['a server kept', { location: server, servers: [{ host: 'dev@b' }, { host: 'dev@a', name: '生产机' }] }, [A], [{ host: 'dev@b' }, { host: 'dev@a', name: '生产机', allowSharedStorage: true }], A],
    ['a server never kept', { location: server, servers: [{ host: 'dev@b' }] }, [A], [{ host: 'dev@a', allowSharedStorage: true }, { host: 'dev@b' }], A],
    ['one that cannot be read', { location: '{not json' }, ['local'], null, 'local']
  ])('is only what the app was on before: %s', async (_name, left, on, servers, owner) => {
    const { backend, local, home, opened, recorded } = await app(left)
    const before = await readFile(join(home, 'backend.json'), 'utf8')
    void backend.start()
    expect((await backend.hosts()).filter((host) => host.on).map(({ key }) => key)).toEqual(on)
    if (!on.includes('local')) {
      await vi.waitFor(() => expect(opened).toHaveLength(1))
      expect(local.start).not.toHaveBeenCalled()
    }
    expect(await recorded()).toEqual({ hosts: { on }, servers })
    expect(await readFile(join(home, 'backend.json'), 'utf8')).toBe(before)
    expect(await backend.browserOwner()).toBe(owner)
  })

  it('keeps every server of a full list that lacks the one the app was on', async () => {
    const servers = Array.from({ length: 20 }, (_, n) => ({ host: `s${n}` }))
    const { backend } = await app({ location: { kind: 'ssh', host: 'dev@a' }, servers })
    expect(await backend.hosts()).toHaveLength(22)
  })

  it('is what the switches say once there are any, whatever backend.json says', async () => {
    const { backend } = await app({ hosts: { on: ['local', B] }, location: { kind: 'ssh', host: 'dev@a' }, servers: [{ host: 'dev@a' }, { host: 'dev@b' }] })
    expect((await backend.hosts()).map(({ key, on }) => [key, on])).toEqual([['local', true], [A, false], [B, true]])
  })

  it.each(['{not json', '{"on":"local"}', '{"on":[]}', '{"on":["ssh:-oProxyCommand=x",7]}'])('is this machine alone when the switches cannot be read, which stay as they are: %s', async (hosts) => {
    const { backend, home, opened, local } = await app({ hosts, location: { kind: 'ssh', host: 'dev@a' }, servers: [{ host: 'dev@a' }] })
    local.settle(null)
    await backend.start()
    expect((await backend.hosts()).filter(({ on }) => on).map(({ key }) => key)).toEqual(['local'])
    expect(opened).toEqual([])
    expect(await readFile(join(home, 'backend-hosts.json'), 'utf8')).toBe(hosts)
  })

  it('still lists one that is on whose server is no longer in the list', async () => {
    const { backend } = await app({ hosts: { on: [A] }, servers: '{not json' })
    expect((await backend.hosts()).map(({ key, on }) => [key, on])).toEqual([['local', false], [A, true]])
  })
})

describe('files that cannot be read', () => {
  const asideOf = async (home: string, file: string) => Promise.all((await readdir(home)).filter((name) => name.startsWith(`${file}.unreadable-`)).map((name) => readFile(join(home, name), 'utf8')))

  it('are left alone until a change, which keeps what they held beside them', async () => {
    const { backend, home, recorded } = await app({ hosts: '{on', servers: '[{"host":"dev@b"' })
    await backend.hosts()
    expect(await asideOf(home, 'backend-servers.json')).toEqual([])
    expect(await backend.addServer({ host: 'dev@a' })).toBe('done')
    expect(await recorded()).toEqual({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a' }] })
    expect(await asideOf(home, 'backend-servers.json')).toEqual(['[{"host":"dev@b"'])
    expect(await asideOf(home, 'backend-hosts.json')).toEqual(['{on'])
    await backend.editServer({ key: A, name: '生产机' })
    expect(await asideOf(home, 'backend-servers.json')).toHaveLength(1)
  })

  it('are read again at the first change, and used if they can be by then', async () => {
    const { backend, home, recorded } = await app({ servers: '[{"host":"dev@b"' })
    await backend.hosts()
    await writeFile(join(home, 'backend-servers.json'), JSON.stringify([{ host: 'dev@b', name: '生产机' }]))
    await backend.addServer({ host: 'dev@a' })
    expect((await recorded()).servers).toEqual([{ host: 'dev@a' }, { host: 'dev@b', name: '生产机' }])
    expect(await asideOf(home, 'backend-servers.json')).toEqual([])
  })
})

describe('several hosts at once', () => {
  it('start together, each telling of itself alone', async () => {
    const { backend, local, at, states, told } = await app(three)
    const started = backend.start()
    const [a, b] = [await at(A), await at(B)]
    expect(await states()).toEqual({ local: 'starting', [A]: 'starting', [B]: 'starting' })
    b.settle(null)
    expect(await backend.settled(B)).toBe(B)
    await vi.waitFor(async () => expect(await states()).toEqual({ local: 'starting', [A]: 'starting', [B]: 'up' }))
    a.settle(NO_ROUTE)
    local.settle(null)
    await started
    expect(await states()).toEqual({ local: 'up', [A]: 'failed', [B]: 'up' })
    expect(told.at(-1)).toEqual(await backend.hosts())
    // One that failed is no host to ask of, and nothing takes its place.
    expect([backend.connected(A), await backend.settled(A), backend.connected(B)]).toEqual([null, null, B])
    for (const other of ['ssh:other', 'wsl:Ubuntu', '', null, 7]) expect(await backend.settled(other)).toBeNull()
  })

  it('are listed with all a row needs, those that are off too', async () => {
    const { backend, local, at } = await app({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a', name: '生产机', allowSharedStorage: true }, { host: 'dev@b' }] }, { core: { version: '2.0.0' } })
    void backend.start()
    local.settle(null)
    ;(await at(A)).settle(null)
    await vi.waitFor(async () => expect(await backend.hosts()).toEqual([
      { key: 'local', location: { kind: 'local' }, name: null, on: true, state: 'up', problem: null, access: { where: null, filesHere: true }, version: '2.0.0', newer: false, mismatch: null, distro: null },
      { key: A, location: { kind: 'ssh', host: 'dev@a', allowSharedStorage: true }, name: '生产机', on: true, state: 'up', problem: null, access: { where: { kind: 'ssh', host: A }, filesHere: false }, version: '2.0.0', newer: true, mismatch: null, distro: null },
      { key: B, location: { kind: 'ssh', host: 'dev@b' }, name: null, on: false, state: 'off', problem: null, access: null, version: null, newer: false, mismatch: null, distro: null }
    ]))
  })

  it.each([[PROTOCOL_VERSION + 1, 'app'], [PROTOCOL_VERSION - 1, 'backend']])('says which side to update when a core speaks protocol %i', async (protocolVersion, mismatch) => {
    const { backend, local } = await app({}, { core: { protocolVersion } })
    local.settle(null)
    await backend.start()
    expect(await backend.hosts()).toMatchObject([{ mismatch }])
  })

  it('tells of one that goes out of reach and comes back, the others as they were', async () => {
    const { backend, local, at, states } = await app(three)
    const started = backend.start()
    local.settle(null)
    const [a, b] = [await at(A), await at(B)]
    a.settle(null)
    b.settle(null)
    await started
    a.reports?.link(false)
    expect(await states()).toEqual({ local: 'up', [A]: 'interrupted', [B]: 'up' })
    a.reports?.link(true)
    expect(await states()).toEqual({ local: 'up', [A]: 'up', [B]: 'up' })
    b.at.endpoint = null
    await backend.sessions.endpoint(B)
    expect(await states()).toEqual({ local: 'up', [A]: 'up', [B]: 'interrupted' })
  })

  it('says why one stays out of reach, and tries one that failed so anew when asked', async () => {
    const { backend, local, at } = await app({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a' }] })
    const started = backend.start()
    local.settle(null)
    const a = await at(A)
    a.settle(null)
    await started
    const row = async () => (await backend.hosts()).find(({ key }) => key === A)
    a.reports?.link(false)
    a.reports?.lost(NO_ROUTE)
    expect(await row()).toMatchObject({ state: 'interrupted', problem: null, interruption: 'no route' })
    const denied = { kind: 'ssh-auth' as const, detail: 'Permission denied (publickey).' }
    a.reports?.lost(denied)
    expect(await row()).toMatchObject({ on: true, state: 'failed', problem: denied, version: '1.0.0' })
    expect(await row()).not.toHaveProperty('interruption')
    expect(backend.connected(A)).toBeNull()

    expect(await backend.setOn(A, true)).toBe('done')
    ;(await at(A, 1)).settle(null)
    await vi.waitFor(async () => expect(await row()).toMatchObject({ state: 'up', problem: null }))
  })

  it('looks after the old daemon of each that is connected, whichever fails', async () => {
    const { backend, local, at } = await app(three)
    const started = backend.start()
    local.settle(null)
    const [a, b] = [await at(A), await at(B)]
    a.settle(null)
    b.settle(NO_ROUTE)
    await started
    local.replaceOldDaemon.mockRejectedValueOnce(new Error('busy'))
    await backend.replaceOldDaemon()
    expect(a.replaceOldDaemon).toHaveBeenCalledOnce()
    expect(b.replaceOldDaemon).not.toHaveBeenCalled()
  })

  it('are not started anew by a change still on its way as the app quits', async () => {
    const { backend, local, opened } = await app({ hosts: { on: ['local'] }, servers: [{ host: 'dev@a' }] })
    local.settle(null)
    await backend.start()
    const change = backend.setOn(A, true)
    backend.stop()
    expect(await change).toBe('done')
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(opened).toEqual([])
  })

  it('have their connections ended as the app quits, but for one with a step still going', async () => {
    const { backend, local, at, ended } = await app(three)
    expect(backend.endConnections()).toBeNull()
    void backend.start()
    local.settle(null)
    ;(await at(A)).settle(null)
    await at(B)
    await backend.settled(A)
    // One switched off before is still up for a while.
    await backend.setOn(A, false)
    backend.stop()
    await backend.endConnections()
    expect(ended).toEqual(['dev@a'])
  })

  it('are all let go of as the app quits, one still connecting too', async () => {
    const { backend, at, told } = await app(three)
    void backend.start()
    const [a, b] = [await at(A), await at(B)]
    a.settle(null)
    await backend.settled(A)
    const said = told.length
    backend.stop()
    expect([a.stop.mock.calls.length, b.stop.mock.calls.length]).toEqual([1, 1])
    b.settle(null)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(backend.connected(B)).toBeNull()
    expect(told).toHaveLength(said)
  })
})

describe('one computer reached two ways', () => {
  const row = async (backend: AppBackend, key: HostKey) => (await backend.hosts()).find((host) => host.key === key)
  // A is up first, then B.
  async function both(ids: [HostKey, string][]) {
    const made = await app({ hosts: { on: [A, B] }, servers: [{ host: 'dev@a' }, { host: 'dev@b' }] })
    for (const [host, id] of ids) made.machines.set(host, id)
    const started = made.backend.start()
    const [a, b] = [await made.at(A), await made.at(B)]
    a.settle(null)
    await vi.waitFor(async () => expect((await made.states())[A]).toBe('up'))
    b.settle(null)
    await started
    return { ...made, a, b }
  }

  it('is connected once, by the first way, which the other says', async () => {
    const { backend, a, b, told } = await both([[A, 'one'], [B, 'one']])
    expect(await row(backend, A)).not.toHaveProperty('sameAs')
    expect(await row(backend, B)).toMatchObject({ on: true, state: 'off', sameAs: A })
    expect([backend.connected(A), backend.connected(B), await backend.settled(B)]).toEqual([A, null, null])
    expect([a.stop.mock.calls.length, b.stop.mock.calls.length]).toEqual([0, 1])
    // No window ever hears that it is up, so none connects to it.
    expect(told.flat().filter(({ key, state }) => key === B && state === 'up')).toEqual([])
  })

  it('goes over to the second once the first is switched off', async () => {
    const { backend, at, machines, states } = await both([[A, 'one'], [B, 'one']])
    expect(await backend.setOn(A, false)).toBe('done')
    ;(await at(B, 1)).settle(null)
    await vi.waitFor(async () => expect(await states()).toMatchObject({ [A]: 'off', [B]: 'up' }))
    expect(await row(backend, B)).not.toHaveProperty('sameAs')
    // The first, on again, is now the second.
    expect(machines.get(A)).toBe('one')
    await backend.setOn(A, true)
    ;(await at(A, 1)).settle(null)
    await vi.waitFor(async () => expect(await row(backend, A)).toMatchObject({ sameAs: B }))
    expect((await states())[B]).toBe('up')
  })

  it('stays with the first while that is out of reach, and when its core restarts', async () => {
    const { backend, a, made, states } = await both([[A, 'one'], [B, 'one']])
    a.reports?.link(false)
    expect(await row(backend, B)).toMatchObject({ sameAs: A })
    a.reports?.link(true)
    const { endpoint } = a.at
    a.at.endpoint = null
    await backend.sessions.endpoint(A)
    a.at.endpoint = endpoint
    await backend.sessions.endpoint(A)
    expect(await states()).toMatchObject({ [A]: 'up', [B]: 'off' })
    expect(made.get(B)).toHaveLength(1)
  })

  it('is two again once the first says it is another, as a copy given its own id does', async () => {
    const { backend, a, at, machines, states } = await both([[A, 'one'], [B, 'one']])
    machines.set('restarted', 'two')
    if (a.at.endpoint) a.at.endpoint = { ...a.at.endpoint, token: 'restarted' }
    await backend.sessions.endpoint(A)
    ;(await at(B, 1)).settle(null)
    await vi.waitFor(async () => expect(await states()).toMatchObject({ [A]: 'up', [B]: 'up' }))
  })

  it('is never said of a core too old to say which it is on, nor of two that differ', async () => {
    for (const ids of [[], [[A, 'one']], [[A, 'one'], [B, 'two']]] satisfies [HostKey, string][][]) {
      const { states } = await both(ids)
      expect(await states()).toMatchObject({ [A]: 'up', [B]: 'up' })
    }
  })

  it('may be this one, reached through its own ssh', async () => {
    const { backend, local, at, machines, states } = await app({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a' }] })
    machines.set('local', 'one').set(A, 'one')
    const started = backend.start()
    local.settle(null)
    await vi.waitFor(async () => expect((await states()).local).toBe('up'))
    ;(await at(A)).settle(null)
    await started
    expect(await row(backend, A)).toMatchObject({ sameAs: 'local' })
    await backend.setOn('local', false)
    ;(await at(A, 1)).settle(null)
    await vi.waitFor(async () => expect(await states()).toEqual({ local: 'off', [A]: 'up' }))
  })

  it('found out only after a restart takes the browser back from the second', async () => {
    const { backend, b, machines, states } = await both([[A, 'one'], [B, 'two']])
    const calls: string[] = []
    backend.useBrowser({ connect: async ({ host }) => { calls.push(`+${host}`); return { port: 9, token: host } }, disconnect: async (host) => { calls.push(`-${host}`) } })
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    machines.set('restarted', 'one')
    if (b.at.endpoint) b.at.endpoint = { ...b.at.endpoint, token: 'restarted' }
    expect(await backend.sessions.endpoint(B)).toBeNull()
    await vi.waitFor(() => expect(calls).toContain(`-${B}`))
    expect(await states()).toMatchObject({ [A]: 'up', [B]: 'off' })
  })
})

describe('switching a host', () => {
  it('on starts it, and is kept before it is up', async () => {
    const { backend, local, at, states, recorded } = await app({ servers: [{ host: 'dev@a' }] })
    local.settle(null)
    await backend.start()
    expect(await backend.setOn(A, true)).toBe('done')
    expect((await recorded()).hosts).toEqual({ on: ['local', A] })
    expect(await states()).toEqual({ local: 'up', [A]: 'starting' })
    ;(await at(A)).settle(null)
    await vi.waitFor(async () => expect((await states())[A]).toBe('up'))
  })

  it('off lets go of it alone, and on again reaches it anew', async () => {
    const { backend, local, at, states, recorded } = await app(three)
    const started = backend.start()
    local.settle(null)
    const [a, b] = [await at(A), await at(B)]
    a.settle(null)
    b.settle(null)
    await started
    expect(await backend.setOn(A, false)).toBe('done')
    expect([a.stop.mock.calls.length, b.stop.mock.calls.length]).toEqual([1, 0])
    expect(await states()).toEqual({ local: 'up', [A]: 'off', [B]: 'up' })
    expect([backend.connected(A), backend.connected(B)]).toEqual([null, B])
    expect((await recorded()).hosts).toEqual({ on: ['local', B] })
    await backend.setOn(A, true)
    ;(await at(A, 1)).settle(null)
    await vi.waitFor(async () => expect((await states())[A]).toBe('up'))
  })

  it('lets this machine go too, with its core left running, and takes it back', async () => {
    const { backend, local, at, states } = await app({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a' }] })
    const started = backend.start()
    local.settle(null)
    ;(await at(A)).settle(null)
    await started
    await backend.setOn('local', false)
    expect(await states()).toEqual({ local: 'off', [A]: 'up' })
    expect(await backend.settled('local')).toBeNull()
    await backend.setOn('local', true)
    await vi.waitFor(async () => expect(await states()).toEqual({ local: 'up', [A]: 'up' }))
    expect(local.start).toHaveBeenCalledTimes(2)
  })

  it('never leaves none on, two asked at once included', async () => {
    const { backend, states, recorded } = await app({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a' }] })
    expect(await Promise.all([backend.setOn('local', false), backend.setOn(A, false)])).toEqual(['done', 'last'])
    expect(await backend.removeServer(A)).toBe('last')
    expect(await states()).toEqual({ local: 'off', [A]: 'starting' })
    expect(await recorded()).toEqual({ hosts: { on: [A] }, servers: [{ host: 'dev@a' }] })
  })

  it('on again for one that failed tries it anew, and leaves one that is up alone', async () => {
    const { backend, at, made, states } = await app({ hosts: { on: [A] }, servers: [{ host: 'dev@a' }] })
    void backend.start()
    ;(await at(A)).settle(NO_ROUTE)
    await vi.waitFor(async () => expect(await backend.hosts()).toMatchObject([{}, { state: 'failed', problem: NO_ROUTE }]))
    expect(await backend.setOn(A, true)).toBe('done')
    expect((await states())[A]).toBe('starting')
    ;(await at(A, 1)).settle(null)
    await vi.waitFor(async () => expect((await states())[A]).toBe('up'))
    await backend.setOn(A, true)
    expect(made.get(A)).toHaveLength(2)
  })

  it('takes a distro only of WSL 2, and only one wsl.exe lists', async () => {
    const { backend, opened, told } = await app({}, { distros: [UBUNTU, LEGACY] })
    expect(await backend.setOn('wsl:Ubuntu', true)).toBe('unavailable')
    expect(await backend.places()).toMatchObject({ wsl: 'listed' })
    expect(told.at(-1)?.map(({ key, distro }) => [key, distro])).toEqual([['local', null], ['wsl:Ubuntu', { version: 2, isDefault: true }], ['wsl:Legacy', { version: 1, isDefault: false }]])
    expect(await backend.setOn('wsl:Legacy', true)).toBe('unavailable')
    expect(await backend.setOn('ssh:never-added', true)).toBe('unavailable')
    expect(await backend.setOn('wsl:Ubuntu', true)).toBe('done')
    await vi.waitFor(() => expect(opened).toEqual([{ kind: 'wsl', distro: 'Ubuntu' }]))
  })

  it('changes nothing when it cannot be kept', async () => {
    const { backend, home, opened, states } = await app({ servers: [{ host: 'dev@a' }] })
    await backend.hosts()
    await mkdir(join(home, 'backend-hosts.json.tmp'))
    expect(await backend.setOn(A, true)).toBe('failed')
    expect((await states())[A]).toBe('off')
    expect(opened).toEqual([])
  })

  it('says a core that does not come up here did not start, until it answers', async () => {
    const { backend, local, states } = await app()
    const { endpoint } = local.at
    local.at.endpoint = null
    local.settle(null)
    await backend.start()
    expect(await backend.hosts()).toMatchObject([{ state: 'failed', problem: { kind: 'start' } }])
    local.at.endpoint = endpoint
    await backend.sessions.endpoint('local')
    expect(await states()).toEqual({ local: 'up' })
  })
})

describe('a server', () => {
  it('is switched on as it is added, newest first', async () => {
    const { backend, opened, recorded } = await app({ servers: [{ host: 'dev@b' }] })
    expect(await backend.addServer({ host: 'dev@a', name: '生产机' })).toBe('done')
    expect(await recorded()).toEqual({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a', name: '生产机' }, { host: 'dev@b' }] })
    await vi.waitFor(() => expect(opened).toEqual([{ kind: 'ssh', host: 'dev@a' }]))
  })

  it('added again keeps its consent and its name, and is refused past twenty', async () => {
    const servers = Array.from({ length: 20 }, (_, n) => ({ host: `s${n}`, name: `n${n}`, allowSharedStorage: true }))
    const { backend, recorded } = await app({ servers })
    expect(await backend.addServer({ host: 'one-more' })).toBe('full')
    expect(await backend.addServer({ host: 's7' })).toBe('done')
    const now = await recorded()
    expect(now.servers).toEqual([servers[7], ...servers.filter((_, n) => n !== 7)])
    expect(now.hosts).toEqual({ on: ['local', 'ssh:s7'] })
  })

  it('is renamed without being let go of, and loses its name when emptied', async () => {
    const { backend, at, told } = await app({ hosts: { on: [A] }, servers: [{ host: 'dev@a', allowSharedStorage: true }] })
    void backend.start()
    const a = await at(A)
    a.settle(null)
    await backend.settled(A)
    await backend.editServer({ key: A, name: '新名字' })
    expect(told.at(-1)).toMatchObject([{}, { key: A, name: '新名字', location: { allowSharedStorage: true } }])
    await backend.editServer({ key: A, name: '' })
    expect(told.at(-1)).toMatchObject([{}, { key: A, name: null }])
    expect(a.stop).not.toHaveBeenCalled()
    expect(await backend.editServer({ key: 'local', name: 'x' })).toBe('unavailable')
  })

  it('refused over shared storage is tried again once that is accepted', async () => {
    const { backend, at, opened, recorded } = await app({ hosts: { on: [A] }, servers: [{ host: 'dev@a', name: '生产机' }] })
    void backend.start()
    ;(await at(A)).settle({ kind: 'ssh-shared-storage', filesystem: 'lustre' })
    await vi.waitFor(async () => expect(await backend.hosts()).toMatchObject([{}, { state: 'failed' }]))
    expect(await backend.editServer({ key: A, allowSharedStorage: true })).toBe('done')
    await at(A, 1)
    expect(opened.at(-1)).toEqual({ kind: 'ssh', host: 'dev@a', allowSharedStorage: true })
    expect((await recorded()).servers).toEqual([{ host: 'dev@a', name: '生产机', allowSharedStorage: true }])
  })

  it('is let go of and forgotten when removed, the others left as they are', async () => {
    const { backend, local, at, recorded, states } = await app(three)
    const started = backend.start()
    local.settle(null)
    const [a, b] = [await at(A), await at(B)]
    a.settle(null)
    b.settle(null)
    await started
    expect(await backend.removeServer(A)).toBe('done')
    expect(a.stop).toHaveBeenCalledOnce()
    expect(b.stop).not.toHaveBeenCalled()
    expect(await states()).toEqual({ local: 'up', [B]: 'up' })
    expect(await recorded()).toEqual({ hosts: { on: ['local', B] }, servers: [{ host: 'dev@b' }] })
    expect(await backend.removeServer('local')).toBe('unavailable')
  })
})

describe('the browser', () => {
  const browser = () => {
    const calls: string[] = []
    return {
      calls,
      connect: async (machine: BrowserMachine) => { calls.push(`+${machine.host}`); return { port: 9, token: machine.host } },
      disconnect: async (host: HostKey, options?: { closeTabs?: boolean }) => { calls.push(`-${host}${options?.closeTabs ? ' closing tabs' : ''}`) }
    }
  }

  it('is lent to each host as it comes up, whichever was there first', async () => {
    const { backend, local, at } = await app(three)
    const lent = browser()
    const started = backend.start()
    const [a, b] = [await at(A), await at(B)]
    a.settle(null)
    await vi.waitFor(() => expect(backend.connected(A)).toBe(A))
    backend.useBrowser(lent)
    await vi.waitFor(() => expect(lent.calls).toContain(`+${A}`))
    expect(lent.calls).not.toContain(`+${B}`)
    b.settle(null)
    local.settle(null)
    await started
    await vi.waitFor(() => expect(new Set(lent.calls)).toEqual(new Set(['+local', `+${A}`, `+${B}`])))
    expect(b.setBrowserHost).toHaveBeenCalledWith({ port: 9, token: B })
  })

  it('is not lent where the way out through the server did not open, which its row says, until it reconnects', async () => {
    const { backend, local, at } = await app({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a' }] })
    const lent = browser()
    const started = backend.start()
    local.settle(null)
    const a = await at(A)
    a.socksPort.mockRejectedValueOnce(new Error('listen EMFILE'))
    a.settle(null)
    await started
    backend.useBrowser(lent)
    await vi.waitFor(async () => expect(await backend.hosts()).toMatchObject([{ key: 'local' }, { key: A, state: 'up', browserProblem: 'listen EMFILE' }]))
    expect(lent.calls).toEqual(['+local'])
    expect(a.setBrowserHost).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalled()
    a.reports?.link(false)
    a.reports?.link(true)
    await vi.waitFor(() => expect(lent.calls).toEqual(['+local', `+${A}`]))
    await vi.waitFor(async () => expect((await backend.hosts())[1]).not.toHaveProperty('browserProblem'))
    // One lent already is not lent again at every reconnect.
    a.reports?.link(true)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(lent.calls).toHaveLength(2)
  })

  it('is taken back from the one let go of, its tabs left open, and lent again when it is back', async () => {
    const { backend, local, at } = await app({ hosts: { on: ['local', A] }, servers: [{ host: 'dev@a' }] })
    const lent = browser()
    const started = backend.start()
    local.settle(null)
    ;(await at(A)).settle(null)
    await started
    backend.useBrowser(lent)
    await vi.waitFor(() => expect(lent.calls).toHaveLength(2))
    lent.calls.length = 0
    await backend.setOn(A, false)
    await backend.setOn(A, true)
    ;(await at(A, 1)).settle(null)
    await vi.waitFor(() => expect(lent.calls).toEqual([`-${A}`, `+${A}`]))
  })

  it.each([['on', true], ['switched off before', false]])('is taken back with its tabs from a server that is removed, %s', async (_name, on) => {
    const { backend, local, at } = await app(three)
    const lent = browser()
    const started = backend.start()
    local.settle(null)
    ;(await at(A)).settle(null)
    ;(await at(B)).settle(null)
    await started
    backend.useBrowser(lent)
    await vi.waitFor(() => expect(lent.calls).toHaveLength(3))
    if (!on) await backend.setOn(A, false)
    lent.calls.length = 0
    expect(await backend.removeServer(A)).toBe('done')
    await vi.waitFor(() => expect(lent.calls).toEqual([`-${A} closing tabs`]))
  })
})
