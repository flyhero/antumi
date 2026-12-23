import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { installPeerKey, localPublicKey, remoteText, type PeerKeyHost } from './peer-key-install'

// The installer drives two programs over the host: ssh-keygen when this machine holds no key, and
// ssh for the one passworded run. A fake host stands in for both, recording what each was given.

type Spawned = { file: string; args: string[]; options: SpawnOptions }

// Extra over what a host holds: the stderr the fake ssh answers with, and so its exit code.
type FakeHostOver = Partial<PeerKeyHost> & { spawnStderr?: string }

function fakeChild(stderr = ''): ChildProcess {
  const child = new PassThrough() as unknown as ChildProcess
  const err = new PassThrough()
  err.end(stderr)
  child.stderr = err
  child.kill = () => true
  child.on = ((event: string, handler: (...rest: unknown[]) => void) => {
    if (event === 'exit') setImmediate(() => (handler as (code: number) => void)(stderr ? 1 : 0))
    return child
  }) as ChildProcess['on']
  return child
}

// A host whose ssh-keygen writes the keypair it was asked for; every spawn is recorded.
function fakeHost(over: FakeHostOver = {}): PeerKeyHost & { spawned: Spawned[]; written: Map<string, string>; removed: string[] } {
  const spawned: Spawned[] = []
  const written = new Map<string, string>()
  const removed: string[] = []
  const base: PeerKeyHost = {
    platform: 'linux',
    env: { HOME: '/home/me' },
    tmpdir: () => '/tmp',
    writeFile: (file, data, mode) => { if (mode !== undefined) expect(mode).toBe(0o700); written.set(file, data) },
    readFile: (file) => written.get(file) ?? null,
    removeFile: (file) => { removed.push(file) },
    isFile: (file) => ['/usr/bin/ssh', '/usr/bin/ssh-keygen'].includes(file)
      || /\\ssh(-keygen)?\.exe$/.test(file)
      || written.has(file),
    spawn: (file, args, options) => {
      spawned.push({ file, args, options })
      if (file === '/usr/bin/ssh-keygen') written.set('/home/me/.ssh/id_ed25519.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample me@here\n')
      return fakeChild(over.spawnStderr ?? '')
    },
    ...over
  }
  return { ...base, spawned, written, removed }
}

// The remote command rides through remoteCommand as base64; the test unpacks it to read the script.
function remoteScriptOf(run: Spawned): string {
  const encoded = /echo ([A-Za-z0-9+/=]+) \| base64 -d/.exec(run.args.at(-1) ?? '')?.[1] ?? ''
  return Buffer.from(encoded, 'base64').toString('utf8')
}

describe('remoteText', () => {
  it('keeps valid UTF-8 as is and rescues GBK bytes that would garble', () => {
    expect(remoteText(Buffer.from('系统找不到指定的路径', 'utf8'))).toBe('系统找不到指定的路径')
    expect(remoteText(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))).toBe('中文')
  })
})

describe('installPeerKey', () => {
  it('generates a key when none exists, then installs it with one passworded ssh run', async () => {
    const host = fakeHost()
    const answer = await installPeerKey('dev@10.0.0.2', 'secret-pass', host)
    expect(answer).toEqual({ publicKeyFile: '/home/me/.ssh/id_ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample me@here' })
    // The keygen ran first, then the ssh run.
    expect(host.spawned.map((run) => run.file)).toEqual(['/usr/bin/ssh-keygen', '/usr/bin/ssh'])
    const ssh = host.spawned[1]
    if (!ssh) throw new Error('ssh did not run')
    // First contact's host key is accepted by itself; only password auth is offered; the remote
    // script makes ~/.ssh safe and appends the key exactly once.
    expect(ssh.args).toContain('StrictHostKeyChecking=accept-new')
    expect(ssh.args).toContain('PubkeyAuthentication=no')
    expect(ssh.args).toContain('dev@10.0.0.2')
    const script = remoteScriptOf(ssh)
    expect(script).toContain('grep -qxF')
    expect(script).toContain('authorized_keys')
    // The password rides only in the askpass script, never in ssh's argv.
    expect(ssh.args.join(' ')).not.toContain('secret-pass')
    const askpass = ssh.options.env?.SSH_ASKPASS as string
    expect(askpass).toContain('/tmp/antumi-askpass-')
    expect(host.written.get(askpass)).toContain('secret-pass')
    // The askpass file is gone the moment the run ends.
    expect(host.removed).toEqual([askpass])
  })

  it('reuses an existing key without running ssh-keygen', async () => {
    const host = fakeHost()
    host.written.set('/home/me/.ssh/id_ed25519.pub', 'ssh-ed25519 AAAAExisting me@here\n')
    const answer = await installPeerKey('dev@10.0.0.2', 'pw', host)
    expect(answer.publicKey).toBe('ssh-ed25519 AAAAExisting me@here')
    expect(host.spawned.map((run) => run.file)).toEqual(['/usr/bin/ssh'])
  })

  it('answers a rejected password with one clear reason instead of a generic failure', async () => {
    const host = fakeHost({ spawnStderr: 'dev@10.0.0.2: Permission denied (publickey,password).' })
    await expect(installPeerKey('dev@10.0.0.2', 'wrong', host)).rejects.toMatchObject({ reason: 'ssh-password-wrong' })
  })

  it('reads an unreachable node through the shared ssh failure mapping', async () => {
    const host = fakeHost({ spawnStderr: 'ssh: connect to host 10.0.0.2 port 22: Connection refused' })
    await expect(installPeerKey('dev@10.0.0.2', 'pw', host)).rejects.toMatchObject({ reason: 'ssh-unreachable' })
  })

  it('says what the far node answered when its side of the install failed', async () => {
    const host = fakeHost({ spawnStderr: 'mkdir: cannot create directory ‘/home/bs0/.ssh’: Read-only file system' })
    await expect(installPeerKey('bs0@10.0.0.2', 'pw', host)).rejects.toMatchObject({
      reason: 'peer-key-install',
      message: expect.stringContaining('Read-only file system')
    })
  })

  it('reads a GBK answer from a Windows remote instead of leaving it garbled', async () => {
    // "中文" in GBK (cp936); as UTF-8 it is invalid and would come back as replacement characters.
    const host = fakeHost()
    host.written.set('/home/me/.ssh/id_ed25519.pub', 'ssh-ed25519 AAAAExisting me@here\n')
    host.spawn = (file, args, options) => {
      host.spawned.push({ file, args, options })
      const child = new PassThrough() as unknown as ChildProcess
      const err = new PassThrough()
      err.end(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))
      child.stderr = err
      child.kill = () => true
      child.on = ((event: string, handler: (...rest: unknown[]) => void) => {
        if (event === 'exit') setImmediate(() => (handler as (code: number) => void)(1))
        return child
      }) as ChildProcess['on']
      return child
    }
    await expect(installPeerKey('bs0@10.0.0.2', 'pw', host)).rejects.toMatchObject({
      reason: 'peer-key-install',
      message: expect.stringContaining('中文')
    })
  })

  it('refuses an invalid destination before anything is spawned', async () => {
    const host = fakeHost()
    await expect(installPeerKey('-oProxyCommand=evil', 'pw', host)).rejects.toMatchObject({ reason: 'ssh-bad-destination' })
    expect(host.spawned).toEqual([])
    expect(host.removed).toEqual([])
  })

  it('on Windows the password rides in the run env and the askpass is a cmd script', async () => {
    const host = fakeHost({ platform: 'win32', env: { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\me' } })
    host.written.set('C:\\Users\\me\\.ssh\\id_ed25519.pub', 'ssh-ed25519 AAAAWin me@here\n')
    await installPeerKey('dev@10.0.0.2', 'win-pass', host)
    const ssh = host.spawned[0]
    if (!ssh) throw new Error('ssh did not run')
    expect(ssh.file).toBe('C:\\Windows\\System32\\OpenSSH\\ssh.exe')
    expect(ssh.args.join(' ')).not.toContain('win-pass')
    expect(ssh.options.env?.ANTUMI_ASKPASS_SECRET).toBe('win-pass')
    const askpass = ssh.options.env?.SSH_ASKPASS as string
    expect(askpass).toMatch(/\.cmd$/)
    expect(host.written.get(askpass)).toContain('powershell')
    expect(host.removed).toEqual([askpass])
  })
})

describe('localPublicKey', () => {
  it('answers the ed25519 public key line when the key exists', async () => {
    const host = fakeHost()
    host.written.set('/home/me/.ssh/id_ed25519.pub', 'ssh-ed25519 AAAAHere me@here\n')
    expect(await localPublicKey(host)).toEqual({ file: '/home/me/.ssh/id_ed25519', line: 'ssh-ed25519 AAAAHere me@here' })
  })

  it('falls back to an rsa key when no ed25519 key exists', async () => {
    const host = fakeHost()
    host.written.set('/home/me/.ssh/id_rsa.pub', 'ssh-rsa AAAARsa me@here\n')
    expect((await localPublicKey(host)).file).toBe('/home/me/.ssh/id_rsa')
  })
})
