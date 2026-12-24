import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { statSync } from 'node:fs'
import path from 'node:path'
import { envValue } from '@antumi/protocol/node'
import { Rejection } from './rejection'

// The core side of the SSH channel (docs/PRD 跨主机智能体团队, design-T9b §5): a minimal copy of
// desktop's ssh-command.ts. Core must stay headless and may not import from desktop, so the shapes
// are repeated here rather than shared — the peer bridge is started with these, and a malformed
// destination or a missing ssh is caught before anything is spawned.

// What running ssh reads of this machine; tests stand theirs in.
export type PeerSshHost = {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  isFile(file: string): boolean
  spawn(file: string, args: string[], options: SpawnOptions): ChildProcess
}

// The system's ssh by its absolute path, never one found on PATH or in the cwd; null without one.
export function sshExecutable(host: PeerSshHost): string | null {
  const file = host.platform === 'win32'
    ? path.win32.join(envValue(host.env, 'SystemRoot', 'win32') ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
    : '/usr/bin/ssh'
  return host.isFile(file) ? file : null
}

// What the user typed as the server: `user@host` or an alias of ~/.ssh/config. Never an option.
export function validSshDestination(destination: string): boolean {
  return destination.length > 0 && destination.length <= 255 && !destination.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(destination)
}

// sh's quoting: everything literal inside single quotes, a quote itself closed, escaped, reopened.
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`
}

// The command line ssh hands the host's login shell, which may be sh, bash, zsh or fish and quotes
// each its own way: the program, quoted for sh, goes as base64, which no shell changes, and sh
// unpacks it there.
export function remoteCommand(argv: readonly string[]): string {
  if (argv.length === 0 || !argv[0]) throw new Error('ssh-empty-command')
  const script = `exec ${argv.map(shellQuote).join(' ')}`
  return `/bin/sh -c 'eval "$(echo ${Buffer.from(script).toString('base64')} | base64 -d)"'`
}

// What ssh hands the target's login shell, for the bridge start: a POSIX target gets the /bin/sh
// wrapper above; a Windows target (whose default shell is cmd or PowerShell) gets the words
// plainly — `node "C:\path"` runs the same under both, and a drive-letter script path only ever
// arrives from the Windows probe, so the shape of the argv decides the shell treatment.
export function remoteCommandFor(argv: readonly string[]): string {
  const last = argv.at(-1) ?? ''
  if (argv[0] === 'node' && /^[A-Za-z]:[\\/]/.test(last)) return `node "${last}"`
  return remoteCommand(argv)
}

// A PowerShell one-liner for a Windows target, as its whole answer must be: the script rides as
// base64 of its UTF-16LE bytes, which no shell on the far side can reshape — cmd and PowerShell
// both run `powershell -NoProfile -EncodedCommand` unchanged, quotes and newlines included.
export function windowsPowerShellCommand(script: string): string {
  return `powershell -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`
}

// What a far node said, decoded: a Windows remote answers in its OEM codepage (GBK on zh-CN
// Windows), so bytes that are not valid UTF-8 get one GBK try before settling for replacement
// characters — an unreadable reason is no reason at all.
export function remoteText(raw: Buffer): string {
  const utf8 = raw.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try { return new TextDecoder('gbk').decode(raw) } catch { return utf8 }
}

// What a far node's stderr says when its login shell knew none of the words it was given — a
// Windows target whose default shell is cmd or PowerShell, not one that is unreachable or
// refusing. Shared by the probe and the key install, which both try the POSIX way first. cmd
// answers `/bin/sh` with the path-not-found line, PowerShell with the cmdlet one.
export function nonPosixAnswer(stderr: string): boolean {
  return /not recognized|不是内部或外部命令|无法将|is not recognized as the name of a cmdlet|系统找不到指定的路径|The system cannot find the path specified/i.test(stderr)
}

// Every connection: never a prompt (there is no terminal to answer it), none of what the user's
// config sets up for an interactive login (a remote command, forwarded ports, a local command),
// and a dead link noticed within a minute. No shared connections: the peer channel is one long-lived
// process per peer, not many short asks.
export const PEER_SSH_OPTIONS = [
  'BatchMode=yes',
  'ConnectTimeout=15',
  'ServerAliveInterval=15',
  'ServerAliveCountMax=3',
  'RequestTTY=no',
  'RemoteCommand=none',
  'ClearAllForwardings=yes',
  'PermitLocalCommand=no'
] as const

export function sshArgs(destination: string, command: string, identity?: string | null): string[] {
  if (!validSshDestination(destination)) throw new Rejection('ssh-bad-destination', 'SSH 目标地址无效')
  // Antumi's own identity when the channel has one: IdentitiesOnly keeps ssh from also trying the
  // user's personal keys, which may sit behind a passphrase BatchMode can never answer.
  const mine = identity ? ['-i', identity, '-o', 'IdentitiesOnly=yes'] : []
  return [...mine, '-T', ...PEER_SSH_OPTIONS.flatMap((option) => ['-o', option]), '--', destination, command]
}

// Starts the peer bridge on the host with piped, binary-clean stdio. Throws `ssh-not-found`.
export function sshSpawn(host: PeerSshHost, destination: string, argv: readonly string[], identity?: string | null): ChildProcess {
  const file = sshExecutable(host)
  if (!file) throw new Rejection('ssh-not-found', '本机找不到 ssh，无法连接远端节点')
  return host.spawn(file, sshArgs(destination, remoteCommandFor(argv), identity), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
}

// What ssh's stderr says when the connection itself failed, before any handshake could happen: a
// refused login, an unconfirmed host key, or a node that is not reachable. Null for anything else.
// Exposed so the bridge probe and the channel read the same failures the same way (FR-01).
export function sshFailureFrom(stderr: string): Rejection | null {
  const text = stderr.toLowerCase()
  if (!text) return null
  if (text.includes('host key verification failed') || text.includes('remote host identification has changed')) {
    return new Rejection('ssh-host-key', '远端主机指纹未确认，请先在终端执行 ssh 登录一次该节点后重试')
  }
  if (text.includes('permission denied') || text.includes('too many authentication failures') || text.includes('no supported authentication methods')) {
    return new Rejection('ssh-auth-failed', 'SSH 认证失败，请先在终端配置免密登录并执行 ssh 登录一次该节点后重试')
  }
  if (text.includes('connection refused') || text.includes('could not resolve hostname') || text.includes('timed out') || text.includes('no route to host')) {
    return new Rejection('ssh-unreachable', '无法连接远端节点，请确认网络与 SSH 配置')
  }
  return null
}

// Starts the peer bridge and writes its config as the first line of stdin (design-T9b §3.2): the
// bridge reads that line, then the frames that follow. The token is never in the config — the
// bridge reads core.json on the target itself.
export function spawnPeerBridge(host: PeerSshHost, destination: string, argv: readonly string[], config: string, identity?: string | null): ChildProcess {
  const child = sshSpawn(host, destination, argv, identity)
  child.stdin?.on('error', () => {})
  child.stdin?.write(config + '\n')
  return child
}

// The real host: this machine's own ssh, as the peer channel starts it.
export function nodePeerSshHost(): PeerSshHost {
  return {
    platform: process.platform,
    env: process.env,
    isFile(file) {
      try {
        return statSync(file).isFile()
      } catch {
        return false
      }
    },
    spawn: (file, args, options) => spawn(file, args, options)
  }
}