import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { statSync } from 'node:fs'
import path from 'node:path'
import { envValue } from '@antumi/protocol/node'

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

export function sshArgs(destination: string, command: string): string[] {
  if (!validSshDestination(destination)) throw new Error('ssh-bad-destination')
  return ['-T', ...PEER_SSH_OPTIONS.flatMap((option) => ['-o', option]), '--', destination, command]
}

// Starts the peer bridge on the host with piped, binary-clean stdio. Throws `ssh-not-found`.
export function sshSpawn(host: PeerSshHost, destination: string, argv: readonly string[]): ChildProcess {
  const file = sshExecutable(host)
  if (!file) throw new Error('ssh-not-found')
  return host.spawn(file, sshArgs(destination, remoteCommand(argv)), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
}

// Starts the peer bridge and writes its config as the first line of stdin (design-T9b §3.2): the
// bridge reads that line, then the frames that follow. The token is never in the config — the
// bridge reads core.json on the target itself.
export function spawnPeerBridge(host: PeerSshHost, destination: string, argv: readonly string[], config: string): ChildProcess {
  const child = sshSpawn(host, destination, argv)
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