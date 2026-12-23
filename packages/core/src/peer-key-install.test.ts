import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { installPeerKey, localPublicKey, remoteText, type PeerKeyHost } from './peer-key-install'
import { remoteCommandFor, windowsPowerShellCommand } from './peer-ssh'

// The installer drives two programs over the host: ssh-keygen when this machine holds no key, and
// ssh for the one passworded run. A fake host stands in for both, recording what each was given.

type Spawned = { file: string; args: string[]; options: SpawnOptions }

// Extra over what a host holds: the stderr the fake ssh answers with, and so its exit code.
type FakeHostOver = Partial<PeerKeyHost> & { spawnStderr?: string }

function fakeChild(stderr = '', stdout = ''): ChildProcess {
  const child = new PassThrough() as unknown as ChildProcess
  const err = new PassThrough()
  err.end(stderr)
  child.stderr = err
  const out = new PassThrough()
  out.end(stdout)
  child.stdout = out
  child.kill = () => true
  child.on = ((event: string, handler: (...rest: unknown[]) => void) => {
    if (event === 'exit') setImmediate(() => (handler as (code: number) => void)(stderr ? 1 : 0))
    return child
  }) as ChildProcess['on']
  return child
}

// A host standing for a Windows far node: its shell answers the POSIX script with "not recognized"
// and runs the PowerShell script that follows, answering with the marker the installer waits for.
function windowsRemoteHost(winStdout = 'ANTUMI_KEY_OK', winStderr = ''): PeerKeyHost & { spawned: Spawned[]; written: Map<string, string>; removed: string[] } {
  const host = fakeHost()
  host.written.set('/home/me/.ssh/id_ed25519.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample me@here\n')
  host.spawn = (file, args, options) => {
    host.spawned.push({ file, args, options })
    const isWindowsScript = (args.at(-1) ?? '').includes('EncodedCommand')
    return fakeChild(isWindowsScript ? winStderr : `'printf' 不是内部或外部命令，也不是可运行的程序\n`, isWindowsScript ? winStdout : '')
  }
  return host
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

describe('a Windows far node', () => {
  it('installs the key through PowerShell after the POSIX script was not recognized', async () => {
    const host = windowsRemoteHost()
    const answer = await installPeerKey('bs0@10.0.0.2', 'secret-pass', host)
    expect(answer.publicKey).toBe('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample me@here')
    // Two ssh runs: the POSIX script first, then the PowerShell one that carried the key.
    expect(host.spawned.map((run) => run.args.at(-1))).toHaveLength(2)
    const [first, second] = host.spawned
    if (!first || !second) throw new Error('both runs must have happened')
    expect(second.args.at(-1)).toContain('EncodedCommand')
    // The PowerShell script is readable from its base64 and lands the key where Windows OpenSSH
    // reads it for administrators, without the password anywhere in it.
    const encoded = /EncodedCommand ([A-Za-z0-9+/=]+)/.exec(second.args.at(-1) ?? '')?.[1] ?? ''
    const script = Buffer.from(encoded, 'base64').toString('utf16le')
    expect(script).toContain('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample')
    expect(script).toContain('administrators_authorized_keys')
    // A write failure must end the script loudly instead of printing OK past it: a swallowed one
    // reports success while sshd goes on reading a file without the key. And the ACL grant is
    // full control — read-only would lock the file against this script's own retry.
    expect(script).toContain("$ErrorActionPreference = 'Stop'")
    expect(script).not.toContain('} catch { }')
    // The admin branch keys off the group's member list, not the session token: a deny-only token
    // answers IsInRole false while sshd still routes the login to the admin file.
    expect(script).toContain('Get-LocalGroupMember -SID')
    expect(script).toContain("*S-1-5-32-544:F'")
    expect(script).not.toContain('*S-1-5-32-544:R')
    expect(script).not.toContain('secret-pass')
    expect(second.args.join(' ')).not.toContain('secret-pass')
    // One askpass helper served both runs and is gone after.
    expect(first.options.env?.SSH_ASKPASS).toBe(second.options.env?.SSH_ASKPASS)
    expect(host.removed).toEqual([first.options.env?.SSH_ASKPASS as string])
  })

  it('reports the Windows answer when the Windows script failed with its own reason', async () => {
    const host = windowsRemoteHost('', 'New-Item : 拒绝访问路径。')
    await expect(installPeerKey('bs0@10.0.0.2', 'pw', host)).rejects.toMatchObject({
      reason: 'peer-key-install',
      message: expect.stringContaining('拒绝访问路径')
    })
  })
})

describe('remoteCommandFor', () => {
  it('wraps POSIX words in the /bin/sh quoting and runs a Windows node path plainly', () => {
    expect(remoteCommandFor(['/usr/bin/env', 'node', '/opt/peer-bridge.mjs'])).toContain('/bin/sh')
    expect(remoteCommandFor(['node', 'C:\\Users\\bs0\\.antumi\\backend\\x\\peer-bridge.mjs'])).toBe('node "C:\\Users\\bs0\\.antumi\\backend\\x\\peer-bridge.mjs"')
  })

  it('answers the PowerShell command form for a Windows script', () => {
    expect(windowsPowerShellCommand('Write-Output 1')).toContain('powershell -NoProfile -EncodedCommand ')
    // The script rides as base64 of its UTF-16LE bytes and decodes back intact.
    const encoded = windowsPowerShellCommand('Write-Output 1').split(' ').at(-1) ?? ''
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe('Write-Output 1')
  })
})
