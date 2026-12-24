import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoreEndpoint } from '@antumi/protocol'
import type { BackendLocation, BackendProblem, HostKey, SshStartupProgress } from '../shared/backend-location'
import type { BrowserMachine } from './browser/browser-machine'
import { BackendSessions, type HostSession, type StartupReports } from './backend-sessions'

const endpointAt = (port: number): CoreEndpoint => ({ port, token: `t${port}`, pid: port, protocolVersion: 1, version: `1.0.${port}` })

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const local = () => ({
  where: null,
  start: vi.fn(async () => null),
  restoreCore: vi.fn(async () => {}),
  endpoint: async () => endpointAt(1),
  replaceOldDaemon: vi.fn(async () => {}),
  setBrowserHost: vi.fn(),
  stop: vi.fn(),
  toBackendPath: (path: string) => path,
  fromBackendPath: (path: string) => path,
  dialogStart: () => undefined,
  files: () => null,
  socksPort: async () => null
}) satisfies HostSession

// A server whose start the test settles, and whose every answer names it.
function server(name: string, port: number) {
  const starting = deferred<BackendProblem | null>()
  const files = {
    read: async (path: string) => ({ kind: 'file' as const, real: `${name}:${path}`, bytes: Buffer.from(name) }),
    isDirectory: async () => null,
    put: async (path: string) => ({ kind: 'ok' as const, path: `/${name}${path}` }),
    editors: [],
    editorUrl: () => null
  }
  let stopped = false
  const session = {
    where: { kind: 'ssh' as const, host: name },
    start: vi.fn(() => starting.promise),
    endpoint: vi.fn(async () => stopped ? null : endpointAt(port)),
    replaceOldDaemon: vi.fn(async () => {}),
    setBrowserHost: vi.fn(),
    stop: vi.fn(() => { stopped = true }),
    toBackendPath: (path: string) => `/${name}${path}`,
    fromBackendPath: (path: string) => `/mnt/${name}${path}`,
    dialogStart: () => `/home/${name}`,
    files: () => files,
    socksPort: async () => port + 1
  } satisfies HostSession
  return { session, starting }
}

const at = (host: string): BackendLocation => ({ kind: 'ssh', host })
const unreachable: BackendProblem = { kind: 'ssh-unreachable', detail: 'no route' }

function setup() {
  const a = server('a', 10)
  const b = server('b', 20)
  const here = local()
  const ready: [HostKey, number][] = []
  const progress: [HostKey, SshStartupProgress][] = []
  const reports = new Map<string, StartupReports>()
  const open = vi.fn(async (location: BackendLocation, said: StartupReports): Promise<HostSession | null> => {
    if (location.kind !== 'ssh') return null
    reports.set(location.host, said)
    return location.host === 'a' ? a.session : b.session
  })
  const sessions = new BackendSessions({
    local: here,
    open,
    hostId: async (endpoint) => `id-${endpoint.port}`,
    onCoreReady: (host, endpoint) => ready.push([host, endpoint.port]),
    onSshStartup: (host, said) => progress.push([host, said])
  })
  const reportsOf = (host: string): StartupReports => {
    const found = reports.get(host)
    if (!found) throw new Error(`${host} was not opened`)
    return found
  }
  return { a, b, here, ready, progress, reportsOf, open, sessions }
}

let logged: ReturnType<typeof vi.spyOn>
beforeEach(() => { logged = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('several hosts at once', () => {
  it('starts each without waiting for another, and answers for each', async () => {
    const { a, b, ready, sessions } = setup()
    const startA = sessions.start(at('a'))
    const startB = sessions.start(at('b'))
    await vi.waitFor(() => {
      expect(a.session.start).toHaveBeenCalledOnce()
      expect(b.session.start).toHaveBeenCalledOnce()
    })
    b.starting.resolve(null)
    expect(await startB).toBeNull()
    expect(sessions.connected('ssh:b')).toBe(true)
    expect(sessions.connected('ssh:a')).toBe(false)
    expect((await sessions.endpoint('ssh:b'))?.port).toBe(20)
    expect((await sessions.endpoint('local'))?.port).toBe(1)
    a.starting.resolve(null)
    await startA
    expect(ready).toEqual([['ssh:b', 20], ['ssh:a', 10]])

    expect((await sessions.endpoint('ssh:a'))?.port).toBe(10)
    expect([sessions.toBackendPath('ssh:a', '/x'), sessions.toBackendPath('ssh:b', '/x'), sessions.toBackendPath('local', '/x')]).toEqual(['/a/x', '/b/x', '/x'])
    expect([sessions.fromBackendPath('ssh:a', '/x'), sessions.fromBackendPath('ssh:b', '/x')]).toEqual(['/mnt/a/x', '/mnt/b/x'])
    expect([sessions.dialogStart('ssh:a'), sessions.dialogStart('ssh:b'), sessions.dialogStart('local')]).toEqual(['/home/a', '/home/b', undefined])
    expect(await sessions.files('ssh:a')?.read('/x', 1)).toMatchObject({ real: 'a:/x' })
    expect(await sessions.files('ssh:b')?.read('/x', 1)).toMatchObject({ real: 'b:/x' })
    expect(sessions.files('local')).toBeNull()
    expect([await sessions.socksPort('ssh:a'), await sessions.socksPort('ssh:b'), await sessions.socksPort('local')]).toEqual([11, 21, null])
    expect([sessions.core('ssh:a')?.version, sessions.core('ssh:b')?.version]).toEqual(['1.0.10', '1.0.20'])
    expect(sessions.access('ssh:a')).toEqual({ where: { kind: 'ssh', host: 'a' }, filesHere: false })
    expect(sessions.access('local')).toEqual({ where: null, filesHere: true })
  })

  it('leaves the others alone when one fails', async () => {
    const { a, b, ready, sessions } = setup()
    const both = [sessions.start(at('a')), sessions.start(at('b'))]
    a.starting.resolve(unreachable)
    b.starting.resolve(null)
    expect(await Promise.all(both)).toEqual([unreachable, null])
    expect([sessions.problem('ssh:a'), sessions.problem('ssh:b'), sessions.problem('local')]).toEqual([unreachable, null, null])
    expect(a.session.stop).toHaveBeenCalledOnce()
    expect(b.session.stop).not.toHaveBeenCalled()
    expect(await sessions.endpoint('ssh:a')).toBeNull()
    expect(sessions.files('ssh:a')).toBeNull()
    expect((await sessions.endpoint('ssh:b'))?.port).toBe(20)
    expect(ready).toEqual([['ssh:b', 20]])
    expect(logged).toHaveBeenCalledOnce()
  })

  it('leaves the others alone when one throws', async () => {
    const { a, b, sessions } = setup()
    const failing = sessions.start(at('a'))
    const other = sessions.start(at('b'))
    a.starting.reject(new Error('gone'))
    b.starting.resolve(null)
    expect(await failing).toEqual({ kind: 'start', detail: 'Error: gone' })
    expect(sessions.state('ssh:a')).toBe('failed')
    expect(await other).toBeNull()
    expect(await sessions.endpoint('ssh:a')).toBeNull()
    expect((await sessions.endpoint('ssh:b'))?.port).toBe(20)
  })

  it('leaves the others alone when one is stopped', async () => {
    const { a, b, sessions } = setup()
    a.starting.resolve(null)
    b.starting.resolve(null)
    await Promise.all([sessions.start(at('a')), sessions.start(at('b'))])
    sessions.stop('ssh:a')
    expect(a.session.stop).toHaveBeenCalledOnce()
    expect(b.session.stop).not.toHaveBeenCalled()
    expect(sessions.connected('ssh:a')).toBe(false)
    expect(await sessions.endpoint('ssh:a')).toBeNull()
    expect((await sessions.endpoint('ssh:b'))?.port).toBe(20)
  })

  it('keeps the browser host and the daemon check to the host asked for', async () => {
    const { a, b, here, sessions } = setup()
    a.starting.resolve(null)
    b.starting.resolve(null)
    await Promise.all([sessions.start(at('a')), sessions.start(at('b'))])
    sessions.setBrowserHost('ssh:a', { port: 5, token: 't' })
    await sessions.replaceOldDaemon('ssh:b')
    expect(a.session.setBrowserHost).toHaveBeenCalledWith({ port: 5, token: 't' })
    expect(b.session.setBrowserHost).not.toHaveBeenCalled()
    expect(a.session.replaceOldDaemon).not.toHaveBeenCalled()
    expect(b.session.replaceOldDaemon).toHaveBeenCalledOnce()
    expect(here.replaceOldDaemon).not.toHaveBeenCalled()
  })

  it('lets several hosts into the browser at once, each with its own token, way out, id and files', async () => {
    const { a, b, here, sessions } = setup()
    a.starting.resolve(null)
    b.starting.resolve(null)
    await Promise.all([sessions.start(at('a')), sessions.start(at('b'))])
    const joined = new Map<HostKey, BrowserMachine>()
    const browser = { connect: async (machine: BrowserMachine) => { joined.set(machine.host, machine); return { port: 9, token: machine.host } } }
    await Promise.all([sessions.joinBrowser('local', browser), sessions.joinBrowser('ssh:a', browser), sessions.joinBrowser('ssh:b', browser)])
    expect(joined.get('local')).toMatchObject({ proxy: null, mirror: null })
    expect(joined.get('ssh:a')?.proxy).toBe('socks5://127.0.0.1:11')
    expect(joined.get('ssh:b')?.proxy).toBe('socks5://127.0.0.1:21')
    expect(await joined.get('ssh:a')?.mirror?.('/f')).toBe('/a/f')
    expect(await joined.get('ssh:b')?.mirror?.('/f')).toBe('/b/f')
    expect(await joined.get('ssh:a')?.hostId()).toBe('id-10')
    expect(await joined.get('ssh:b')?.hostId()).toBe('id-20')
    expect(here.setBrowserHost).toHaveBeenCalledWith({ port: 9, token: 'local' })
    expect(a.session.setBrowserHost).toHaveBeenCalledWith({ port: 9, token: 'ssh:a' })
    expect(b.session.setBrowserHost).toHaveBeenCalledWith({ port: 9, token: 'ssh:b' })
  })

  it('keeps each server\'s startup progress', async () => {
    const { a, b, progress, reportsOf, sessions } = setup()
    void sessions.start(at('a'))
    void sessions.start(at('b'))
    await vi.waitFor(() => expect(b.session.start).toHaveBeenCalled())
    reportsOf('a').stage('a', 'probe')
    reportsOf('b').stage('b', 'probe')
    reportsOf('b').stage('b', 'tunnel')
    reportsOf('a').problem({ kind: 'ssh-unreachable', detail: 'no route' })
    a.starting.resolve(unreachable)
    b.starting.resolve(null)
    await sessions.start(at('b'))
    expect(sessions.sshStartup('ssh:a')).toMatchObject({ host: 'a', failure: { problem: unreachable } })
    // Telling of core is not yet a window connecting; asking for the endpoint is.
    expect(sessions.sshStartup('ssh:b')?.steps.map(({ stage }) => stage)).toEqual(['probe', 'tunnel'])
    await sessions.endpoint('ssh:b')
    expect(sessions.sshStartup('ssh:b')).toMatchObject({ host: 'b', failure: null })
    expect(sessions.sshStartup('ssh:b')?.steps.map(({ stage }) => stage)).toEqual(['probe', 'tunnel', 'connect'])
    expect(progress.map(([host]) => host)).toEqual(['ssh:a', 'ssh:b', 'ssh:b', 'ssh:a', 'ssh:b'])
    expect(sessions.sshStartups().map(({ host, progress: said }) => [host, said.host])).toEqual([['ssh:a', 'a'], ['ssh:b', 'b']])
    // One let go of has nothing left to say.
    sessions.stop('ssh:a')
    expect(sessions.sshStartups().map(({ host }) => host)).toEqual(['ssh:b'])
  })
})

describe('one host', () => {
  it('starts once, and holds its endpoint back until it has', async () => {
    const { a, open, sessions } = setup()
    expect(await sessions.endpoint('ssh:a')).toBeNull()
    const start = sessions.start(at('a'))
    expect(sessions.start(at('a'))).toBe(start)
    let answered = false
    const asked = sessions.endpoint('ssh:a').then((endpoint) => { answered = true; return endpoint })
    await vi.waitFor(() => expect(a.session.start).toHaveBeenCalled())
    expect(answered).toBe(false)
    a.starting.resolve(null)
    expect((await asked)?.port).toBe(10)
    expect(open).toHaveBeenCalledOnce()
  })

  it('fails where this app carries no backend for it', async () => {
    const { ready, sessions } = setup()
    expect(await sessions.start({ kind: 'wsl', distro: 'Ubuntu' })).toMatchObject({ kind: 'install' })
    expect(sessions.state('wsl:Ubuntu')).toBe('failed')
    expect(sessions.connected('wsl:Ubuntu')).toBe(false)
    expect(sessions.access('wsl:Ubuntu')).toBeNull()
    expect(ready).toEqual([])
  })

  it('is out of reach, not starting for ever, when its tunnel is down from the first', async () => {
    const { a, sessions } = setup()
    a.session.endpoint.mockResolvedValueOnce(null)
    a.starting.resolve(null)
    await sessions.start(at('a'))
    expect(sessions.state('ssh:a')).toBe('interrupted')
    await sessions.endpoint('ssh:a')
    expect(sessions.state('ssh:a')).toBe('up')
  })

  it('is no other\'s double when its core cannot be asked, and is asked again when next reached', async () => {
    const { a, here } = setup()
    const asked = vi.fn(async (): Promise<string | null> => 'one')
    const sessions = new BackendSessions({ local: here, open: async () => a.session, hostId: asked })
    await sessions.start({ kind: 'local' })
    asked.mockRejectedValueOnce(new Error('timed out'))
    a.starting.resolve(null)
    await sessions.start(at('a'))
    expect(sessions.state('ssh:a')).toBe('up')
    expect(await sessions.endpoint('ssh:a')).toBeNull()
    expect(sessions.sameAs('ssh:a')).toBe('local')
    // Asked once of each core that answered.
    await sessions.endpoint('local')
    expect(asked).toHaveBeenCalledTimes(3)
  })

  it('installs nothing when stopped before its session opened, and opens anew when started again', async () => {
    const { a, open, sessions } = setup()
    const first = sessions.start(at('a'))
    sessions.stop('ssh:a')
    await first
    expect(a.session.start).not.toHaveBeenCalled()
    expect(sessions.connected('ssh:a')).toBe(false)
    a.starting.resolve(null)
    await sessions.start(at('a'))
    expect(open).toHaveBeenCalledTimes(2)
    expect(sessions.connected('ssh:a')).toBe(true)
  })

  it('waits, when started again, for the session before it to have ended', async () => {
    const { a, open, sessions } = setup()
    const ending = deferred<void>()
    let over = false
    void ending.promise.then(() => { over = true })
    const first = { ...a.session, start: vi.fn(async () => null), ended: () => ending.promise }
    const second = { ...a.session, start: vi.fn(async () => { expect(over).toBe(true); return null }) }
    open.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    await sessions.start(at('a'))
    sessions.stop('ssh:a')
    // Off and on once more in the meantime: the last one waits for the first too.
    void sessions.start(at('a'))
    sessions.stop('ssh:a')
    const again = sessions.start(at('a'))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(open).toHaveBeenCalledOnce()
    expect(sessions.state('ssh:a')).toBe('starting')
    ending.resolve()
    await again
    expect(open).toHaveBeenCalledTimes(2)
    expect(second.start).toHaveBeenCalledOnce()
    expect(sessions.connected('ssh:a')).toBe(true)
  })
})

describe('a host that was up and does not come back', () => {
  const KEY_CHANGED: BackendProblem = { kind: 'ssh-host-key', detail: 'Host key verification failed.' }

  async function lost() {
    const made = setup()
    made.a.starting.resolve(null)
    await made.sessions.start(at('a'))
    made.reportsOf('a').link(false)
    return made
  }

  it('has failed over what the user must see to, and is reached for no more until started anew', async () => {
    const { a, b, open, reportsOf, sessions } = await lost()
    reportsOf('a').lost(KEY_CHANGED)
    expect(sessions.state('ssh:a')).toBe('failed')
    expect(sessions.problem('ssh:a')).toEqual(KEY_CHANGED)
    expect(a.session.stop).toHaveBeenCalledOnce()
    expect(sessions.connected('ssh:a')).toBe(false)
    a.session.endpoint.mockClear()
    expect(await sessions.endpoint('ssh:a')).toBeNull()
    expect(a.session.endpoint).not.toHaveBeenCalled()
    // What the session still had to say.
    reportsOf('a').link(true)
    expect(sessions.state('ssh:a')).toBe('failed')

    sessions.stop('ssh:a')
    open.mockResolvedValueOnce(b.session)
    b.starting.resolve(null)
    expect(await sessions.start(at('a'))).toBeNull()
    expect(sessions.state('ssh:a')).toBe('up')
  })

  it('stays interrupted over what may pass, with the last reason until it is back', async () => {
    const { a, reportsOf, sessions } = await lost()
    expect(sessions.interruption('ssh:a')).toBeNull()
    reportsOf('a').lost({ kind: 'ssh-unreachable', detail: 'no route\n' })
    reportsOf('a').lost({ kind: 'ssh-unreachable', detail: 'timed out\n' })
    expect([sessions.state('ssh:a'), sessions.interruption('ssh:a')]).toEqual(['interrupted', 'timed out'])
    expect(a.session.stop).not.toHaveBeenCalled()
    reportsOf('a').link(true)
    expect([sessions.state('ssh:a'), sessions.interruption('ssh:a')]).toEqual(['up', null])
    // Said of an attempt that has since been overtaken.
    reportsOf('a').lost(KEY_CHANGED)
    expect(sessions.state('ssh:a')).toBe('up')
  })

  it('is not brought back by an answer that was on its way as it failed', async () => {
    const { a, reportsOf, sessions } = await lost()
    const answer = deferred<CoreEndpoint | null>()
    a.session.endpoint.mockReturnValueOnce(answer.promise)
    const asked = sessions.endpoint('ssh:a')
    await vi.waitFor(() => expect(a.session.endpoint).toHaveBeenCalledTimes(2))
    reportsOf('a').lost(KEY_CHANGED)
    answer.resolve(endpointAt(10))
    expect(await asked).toBeNull()
    expect(sessions.state('ssh:a')).toBe('failed')
  })
})

describe('this machine', () => {
  it('answers before it is started, and not once let go of', async () => {
    const { here, sessions } = setup()
    expect(sessions.connected('local')).toBe(true)
    expect((await sessions.endpoint('local'))?.port).toBe(1)
    expect(here.start).not.toHaveBeenCalled()
    sessions.stop('local')
    expect(sessions.connected('local')).toBe(false)
    expect(await sessions.endpoint('local')).toBeNull()
    await sessions.start({ kind: 'local' })
    expect((await sessions.endpoint('local'))?.port).toBe(1)
  })

  it('brings core back only after its own start, and not at every ask', async () => {
    vi.useFakeTimers()
    const { here, sessions } = setup()
    sessions.restoreCore('local')
    expect(here.restoreCore).not.toHaveBeenCalled()
    await sessions.start({ kind: 'local' })
    sessions.restoreCore('local')
    sessions.restoreCore('local')
    await vi.advanceTimersByTimeAsync(0)
    sessions.restoreCore('local')
    await vi.advanceTimersByTimeAsync(0)
    expect(here.restoreCore).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5_000)
    sessions.restoreCore('local')
    await vi.advanceTimersByTimeAsync(0)
    expect(here.restoreCore).toHaveBeenCalledTimes(2)
  })
})
