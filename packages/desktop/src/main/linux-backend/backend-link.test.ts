import { ChildProcess } from 'node:child_process'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTunnelHelper } from '../../../../core/src/backend-tunnel'
import type { SshBackendProblem } from '../../shared/backend-location'
import type { SshHost } from '../ssh/ssh-command'
import { SshSession } from '../ssh/ssh-session'
import { BackendLink, type BackendLinkOptions } from './backend-link'
import type { LinuxTarget } from './linux-target'

const place = { destination: 'dev@box', node: '/usr/bin/node', dir: '/home/dev/.antumi/backend/1', home: '/home/dev', path: '/usr/bin' }
const CHANGED = '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n'

// ssh running the real helper, or refusing: what it says, then its exit code.
class Child extends ChildProcess {
  override readonly stdin = new PassThrough()
  override readonly stdout = new PassThrough()
  override readonly stderr = new PassThrough()
  override exitCode: number | null = null
  constructor(refusal: { stderr: string; code: number } | null) {
    super()
    if (!refusal) {
      void startTunnelHelper({ stdin: this.stdin, stdout: this.stdout }).then((helper) => helper.stopped.then(() => this.stdout.end()), () => this.stdout.end())
      return
    }
    setImmediate(() => {
      // Its output ends before its last words are read, and before it has exited.
      this.stdout.end()
      this.stderr.write(refusal.stderr)
      setImmediate(() => {
        this.exitCode = refusal.code
        this.emit('close', refusal.code)
      })
    })
  }
  override kill(): boolean {
    this.stdin.end()
    return true
  }
}

const cleanups: (() => void)[] = []
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
})

async function port(): Promise<number> {
  const server = net.createServer((socket) => socket.pipe(socket))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => server.close())
  const address = server.address()
  return address && typeof address === 'object' ? address.port : 0
}

function link(refusals: ({ stderr: string; code: number } | null)[], options: BackendLinkOptions) {
  const children: Child[] = []
  const at: number[] = []
  const target: LinuxTarget = {
    run: async () => { throw new Error('not here') },
    launch: async () => {},
    spawn: () => {
      const child = new Child(refusals[children.length] ?? null)
      children.push(child)
      at.push(Date.now())
      return child
    }
  }
  const made = new BackendLink(target, place, { log: () => {}, ...options })
  cleanups.push(() => made.stop())
  return { made, children, at }
}

describe('a tunnel that does not come up', () => {
  it('says what its helper said and how it exited, and is tried again', async () => {
    const refused = vi.fn()
    const { made, children } = link([{ stderr: CHANGED, code: 255 }], { onRefused: refused, retryMs: 5 })
    expect(await made.connect({ corePort: await port(), browserHost: null })).toBe(false)
    expect(refused).toHaveBeenCalledExactlyOnceWith({ code: 255, stderr: CHANGED, error: expect.any(String) })
    await vi.waitFor(() => expect(made.corePort()).not.toBeNull())
    expect(children).toHaveLength(2)
  })

  it('is not tried again once the one told of it has stopped it', async () => {
    let stop = () => {}
    const onLink = vi.fn()
    const { made, children } = link([{ stderr: CHANGED, code: 255 }], { onRefused: () => stop(), onLink, retryMs: 1 })
    stop = () => made.stop()
    await made.connect({ corePort: await port(), browserHost: null })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(children).toHaveLength(1)
    expect(onLink).not.toHaveBeenCalled()
  })

  it('is tried ever more slowly, one that comes up and goes at once too', async () => {
    const { made, children, at } = link([], { retryMs: 20 })
    await made.connect({ corePort: await port(), browserHost: null })
    for (let gone = 1; gone <= 4; gone++) {
      await vi.waitFor(() => { expect(children).toHaveLength(gone); expect(made.corePort()).not.toBeNull() })
      children[gone - 1]?.kill()
      await vi.waitFor(() => expect(children).toHaveLength(gone + 1))
    }
    expect((at[4] ?? 0) - (at[3] ?? 0)).toBeGreaterThanOrEqual(150)
  })
})

describe('a session on a server that was up', () => {
  // The tunnel as ssh makes it, the rest of the server stood in for.
  async function broken(refusal: { stderr: string; code: number }) {
    const children: Child[] = []
    const host: SshHost = {
      platform: 'darwin', env: {}, isFile: () => true, controlDir: null,
      spawn: () => {
        const child = new Child(children.length === 0 ? null : refusal)
        children.push(child)
        return child
      }
    }
    const lost = vi.fn<(problem: SshBackendProblem) => void>()
    const problem = vi.fn<(problem: SshBackendProblem) => void>()
    const session = new SshSession({ destination: 'dev@box', version: '1.0.0', archive: async () => null, host, log: () => {}, reportLost: lost, reportProblem: problem })
    const corePort = await port()
    // Installed and started already.
    session['parts'].ensure = async () => ({ ok: true, place, endpoint: { port: corePort, token: 't', pid: 1, protocolVersion: 1, version: '1.0.0' } })
    cleanups.push(() => session.stop())
    expect(await session.start()).toBeNull()
    children[0]?.kill()
    await vi.waitFor(() => expect(lost).toHaveBeenCalled(), { timeout: 4000 })
    return { lost, problem }
  }

  it('says a changed host key as it does at a first start', async () => {
    const { lost, problem } = await broken({ stderr: CHANGED, code: 255 })
    expect(lost).toHaveBeenCalledWith({ kind: 'ssh-host-key', detail: expect.stringContaining('IDENTIFICATION HAS CHANGED'), changed: { name: null, file: null } })
    expect(problem).toHaveBeenCalledWith(lost.mock.calls[0]?.[0])
  })

  it('says a server out of reach in ssh\'s words', async () => {
    const { lost, problem } = await broken({ stderr: 'ssh: connect to host box port 22: No route to host\n', code: 255 })
    expect(lost).toHaveBeenCalledWith({ kind: 'ssh-unreachable', detail: expect.stringContaining('No route to host') })
    expect(problem).not.toHaveBeenCalled()
  })
})
