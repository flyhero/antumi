import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { CoreEndpoint } from '@antumi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostBackend, type RemoteSession } from './app-backend'
import type { RemoteBackend, SshBackendProblem } from '../../../desktop/src/shared/backend-location'

// The real session talks ssh for minutes; these stand in for one, saying just what the supervisor
// asks of it. What a server's core answers is faked one port at a time.
class FakeSession implements RemoteSession {
  problem: SshBackendProblem | null = null
  answer: CoreEndpoint | null
  stopped = false
  readonly where: RemoteBackend
  constructor(readonly destination: string, readonly allowSharedStorage: boolean, port: number | null) {
    this.where = { kind: 'ssh', host: destination }
    this.answer = port === null ? null : endpoint(port)
  }
  async start(): Promise<SshBackendProblem | null> {
    return this.problem
  }
  async endpoint(): Promise<CoreEndpoint | null> {
    return this.answer
  }
  files(): null {
    return null
  }
  stop(): void {
    this.stopped = true
  }
}

const endpoint = (port: number): CoreEndpoint => ({ port, token: `t${port}`, pid: 1, protocolVersion: 1 })
const localEndpoint = endpoint(4001)

let homes: string[] = []

function tempHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), 'antumi-host-backend-'))
  homes.push(home)
  return home
}

afterEach(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
  homes = []
  vi.useRealTimers()
})

// A backend over a temp home, every session made by the test's own factory.
function harness(home: string, make: (destination: string, allowSharedStorage: boolean) => FakeSession = (destination, allowSharedStorage) => new FakeSession(destination, allowSharedStorage, null)) {
  const startLocal = vi.fn(async (): Promise<CoreEndpoint> => localEndpoint)
  const backend = new HostBackend({
    version: '1.2.3',
    home,
    backendDir: path.join(home, 'backend'),
    startLocal,
    sshClient: () => '/usr/bin/ssh',
    makeSession: make
  })
  return { backend, startLocal }
}

function chooseServer(home: string, host: string, allowSharedStorage?: boolean): void {
  writeFileSync(
    path.join(home, 'backend.json'),
    JSON.stringify({ kind: 'ssh', host, ...(allowSharedStorage === true ? { allowSharedStorage: true } : {}) })
  )
}

const on = async (backend: HostBackend) => (await backend.hosts()).filter((host) => host.on).map(({ key }) => key).join()
const savedIn = (home: string): unknown => JSON.parse(readFileSync(path.join(home, 'servers.json'), 'utf8'))

describe('host backend', () => {
  it('runs this machine\'s backend without a choice', async () => {
    const { backend, startLocal } = harness(tempHome())

    expect(await backend.endpoint()).toEqual(localEndpoint)
    expect(startLocal).toHaveBeenCalledTimes(1)

    expect(backend.remote()).toBeNull()
    expect(await backend.access()).toEqual({ where: null, filesHere: true })
    expect(await backend.hosts()).toEqual([
      { key: 'local', location: { kind: 'local' }, name: null, on: true, state: 'up', problem: null, access: { where: null, filesHere: true }, version: null, newer: false, mismatch: 'backend', distro: null }
    ])
    // The archives a server takes are not beside this one.
    expect(await backend.places()).toEqual({ ssh: false, wsl: 'no' })
  })

  it('runs the chosen server\'s backend', async () => {
    const home = tempHome()
    chooseServer(home, 'server.example', true)
    const session = new FakeSession('server.example', true, 4100)
    const { backend, startLocal } = harness(home, () => session)

    expect(await backend.endpoint()).toEqual(endpoint(4100))
    expect(startLocal).not.toHaveBeenCalled()
    expect(session.allowSharedStorage).toBe(true)

    expect(backend.remote()).toEqual({ kind: 'ssh', host: 'server.example' })
    expect(await backend.access()).toEqual({ where: { kind: 'ssh', host: 'server.example' }, filesHere: false })
    expect(await on(backend)).toBe('ssh:server.example')
  })

  it('falls back to this machine\'s when the chosen server does not start', async () => {
    const home = tempHome()
    chooseServer(home, 'server.example')
    const session = new FakeSession('server.example', false, null)
    session.problem = { kind: 'ssh-auth', detail: 'no key' }
    const { backend, startLocal } = harness(home, () => session)

    expect(await backend.endpoint()).toEqual(localEndpoint)
    expect(startLocal).toHaveBeenCalledTimes(1)
    expect(session.stopped).toBe(true)

    expect(backend.remote()).toBeNull()
    expect(await backend.hosts()).toMatchObject([
      { key: 'local', on: true, state: 'up' },
      { key: 'ssh:server.example', on: false, state: 'failed', problem: { kind: 'ssh-auth', detail: 'no key' } }
    ])
  })

  it('falls back when the chosen server starts but core does not answer', async () => {
    const home = tempHome()
    chooseServer(home, 'server.example')
    const session = new FakeSession('server.example', false, null)
    const { backend } = harness(home, () => session)

    expect(await backend.endpoint()).toEqual(localEndpoint)
    expect(session.stopped).toBe(true)
    expect(await backend.hosts()).toMatchObject([{ key: 'local', on: true }, { state: 'failed', problem: { kind: 'start', detail: 'core did not answer' } }])
  })

  it('switches to a server live, keeping the choice for the next start', async () => {
    const home = tempHome()
    const session = new FakeSession('server.example', false, 4100)
    const { backend, startLocal } = harness(home, () => session)

    expect(await backend.endpoint()).toEqual(localEndpoint)
    await backend.choose({ kind: 'ssh', host: 'server.example' })

    expect(await backend.endpoint()).toEqual(endpoint(4100))
    expect(startLocal).toHaveBeenCalledTimes(1)
    expect(await on(backend)).toBe('ssh:server.example')
    expect(JSON.parse(readFileSync(path.join(home, 'backend.json'), 'utf8'))).toEqual({ kind: 'ssh', host: 'server.example' })
  })

  it('switches back to this machine\'s from a server\'s', async () => {
    const home = tempHome()
    chooseServer(home, 'server.example')
    const session = new FakeSession('server.example', false, 4100)
    const { backend, startLocal } = harness(home, () => session)

    expect(await backend.endpoint()).toEqual(endpoint(4100))
    await backend.choose({ kind: 'local' })

    expect(session.stopped).toBe(true)
    expect(await backend.endpoint()).toEqual(localEndpoint)
    expect(startLocal).toHaveBeenCalledTimes(1)
    expect(await on(backend)).toBe('local')
    expect(JSON.parse(readFileSync(path.join(home, 'backend.json'), 'utf8'))).toEqual({ kind: 'local' })
  })

  it('keeps the running server when the new one does not start', async () => {
    const home = tempHome()
    chooseServer(home, 'a.example')
    const a = new FakeSession('a.example', false, 4100)
    const b = new FakeSession('b.example', false, null)
    b.problem = { kind: 'ssh-unreachable', detail: 'no route' }
    const { backend } = harness(home, (destination) => (destination === 'a.example' ? a : b))

    expect(await backend.endpoint()).toEqual(endpoint(4100))
    await backend.choose({ kind: 'ssh', host: 'b.example' })

    expect(a.stopped).toBe(false)
    expect(b.stopped).toBe(true)
    expect(await backend.endpoint()).toEqual(endpoint(4100))
    expect(await backend.hosts()).toMatchObject([
      { key: 'local', on: false, state: 'off' },
      { key: 'ssh:b.example', on: false, state: 'failed', problem: { kind: 'ssh-unreachable', detail: 'no route' } },
      { key: 'ssh:a.example', on: true, state: 'up', problem: null }
    ])
  })

  it('switches from one server to another', async () => {
    const home = tempHome()
    chooseServer(home, 'a.example')
    const a = new FakeSession('a.example', false, 4100)
    const b = new FakeSession('b.example', false, 4200)
    const { backend } = harness(home, (destination) => (destination === 'a.example' ? a : b))

    expect(await backend.endpoint()).toEqual(endpoint(4100))
    await backend.choose({ kind: 'ssh', host: 'b.example' })

    expect(a.stopped).toBe(true)
    expect(b.stopped).toBe(false)
    expect(await backend.endpoint()).toEqual(endpoint(4200))
    expect(backend.remote()).toEqual({ kind: 'ssh', host: 'b.example' })
    expect((await backend.hosts()).map(({ problem }) => problem)).toEqual([null, null])
  })

  it('publishes the last endpoint while the tunnel is down, not this machine\'s', async () => {
    const home = tempHome()
    chooseServer(home, 'server.example')
    const session = new FakeSession('server.example', false, 4100)
    const { backend, startLocal } = harness(home, () => session)

    expect(await backend.endpoint()).toEqual(endpoint(4100))
    session.answer = null
    expect(await backend.endpoint()).toEqual(endpoint(4100))
    expect(startLocal).not.toHaveBeenCalled()

    session.answer = endpoint(4300)
    expect(await backend.endpoint()).toEqual(endpoint(4300))
  })

  it('reports an endpoint move through watch, and stops when told', async () => {
    vi.useFakeTimers()
    const home = tempHome()
    chooseServer(home, 'server.example')
    const session = new FakeSession('server.example', false, 4100)
    const { backend } = harness(home, () => session)

    expect(await backend.endpoint()).toEqual(endpoint(4100))
    const moves: CoreEndpoint[] = []
    const unwatch = backend.watch((moved) => moves.push(moved))

    await vi.advanceTimersByTimeAsync(2000)
    expect(moves).toEqual([])

    session.answer = endpoint(4300)
    await vi.advanceTimersByTimeAsync(2000)
    expect(moves).toEqual([endpoint(4300)])

    unwatch()
    session.answer = endpoint(4400)
    await vi.advanceTimersByTimeAsync(4000)
    expect(moves).toEqual([endpoint(4300)])
    backend.stop()
  })

  it('does not poll this machine\'s backend for moves', async () => {
    vi.useFakeTimers()
    const { backend, startLocal } = harness(tempHome())
    const moves: CoreEndpoint[] = []
    const unwatch = backend.watch((moved) => moves.push(moved))

    await vi.advanceTimersByTimeAsync(6000)
    expect(moves).toEqual([])
    // The local backend is started by asking for the endpoint, not by the poll.
    expect(startLocal).not.toHaveBeenCalled()
    unwatch()
  })

  it('moves to a server as it is added, and has one host on throughout', async () => {
    const home = tempHome()
    const session = new FakeSession('a.example', false, 4100)
    const { backend } = harness(home, () => session)

    expect(await backend.addServer({ host: 'a.example', name: 'Box' })).toBe('done')
    expect(await on(backend)).toBe('ssh:a.example')
    expect(savedIn(home)).toEqual([{ host: 'a.example', name: 'Box' }])
    expect(await backend.setOn('ssh:a.example', false)).toBe('last')
    expect(await backend.removeServer('ssh:a.example')).toBe('last')
    expect(await backend.setOn('ssh:never-added', true)).toBe('unavailable')
    expect(session.stopped).toBe(false)

    expect(await backend.setOn('local', true)).toBe('done')
    expect(await on(backend)).toBe('local')
    expect(session.stopped).toBe(true)
    expect(await backend.removeServer('ssh:a.example')).toBe('done')
    expect(savedIn(home)).toEqual([])
  })

  it('renames a server and keeps its consent, and accepting shared storage tries it again', async () => {
    const home = tempHome()
    const { backend } = harness(home, (destination, allowed) => {
      const session = new FakeSession(destination, allowed, allowed ? 4100 : null)
      session.problem = allowed ? null : { kind: 'ssh-shared-storage', filesystem: 'lustre' }
      return session
    })

    await backend.addServer({ host: 'a.example' })
    expect(await on(backend)).toBe('local')
    expect(await backend.editServer({ key: 'ssh:a.example', allowSharedStorage: true })).toBe('done')
    expect(await on(backend)).toBe('ssh:a.example')
    await backend.editServer({ key: 'ssh:a.example', name: 'Box' })
    expect(savedIn(home)).toEqual([{ host: 'a.example', name: 'Box', allowSharedStorage: true }])
    await backend.editServer({ key: 'ssh:a.example', name: '' })
    expect(savedIn(home)).toEqual([{ host: 'a.example', allowSharedStorage: true }])
    expect(await backend.editServer({ key: 'local', name: 'x' })).toBe('unavailable')
  })

  it('no longer tries a server that did not start once it is removed', async () => {
    const home = tempHome()
    chooseServer(home, 'server.example')
    const { backend } = harness(home)

    expect(await backend.hosts()).toHaveLength(2)
    expect(await backend.removeServer('ssh:server.example')).toBe('done')
    expect((await backend.hosts()).map(({ key }) => key)).toEqual(['local'])
    expect(JSON.parse(readFileSync(path.join(home, 'backend.json'), 'utf8'))).toEqual({ kind: 'local' })
  })

  it('refuses a twenty-first server rather than dropping one', async () => {
    const home = tempHome()
    writeFileSync(path.join(home, 'servers.json'), JSON.stringify(Array.from({ length: 20 }, (_, n) => ({ host: `s${n}.example` }))))
    const { backend } = harness(home)

    expect(await backend.addServer({ host: 'one-more.example' })).toBe('full')
    expect(savedIn(home)).toHaveLength(20)
  })

  it.each([['2.0.0', true], ['1.2.3', false]])('says whether a server\'s backend, %s, is newer', async (version, newer) => {
    const home = tempHome()
    chooseServer(home, 'server.example')
    const session = new FakeSession('server.example', false, 4100)
    session.answer = { ...endpoint(4100), version }
    const { backend } = harness(home, () => session)
    expect((await backend.hosts()).at(-1)).toMatchObject({ version, newer })
  })

  it('stops the session with the backend', async () => {
    const home = tempHome()
    chooseServer(home, 'server.example')
    const session = new FakeSession('server.example', false, 4100)
    const { backend } = harness(home, () => session)

    await backend.endpoint()
    backend.stop()
    expect(session.stopped).toBe(true)
    expect(backend.remote()).toBeNull()
  })
})
