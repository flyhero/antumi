import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { statSync } from 'node:fs'
import os from 'node:os'
import fs from 'node:fs'
import { remoteCommand, shellQuote, sshFailureFrom, validSshDestination } from './peer-ssh'
import { Rejection } from './rejection'

// The one-time SSH trust bootstrap (settings → 跨主机节点): the operator types the far node's
// password once, this machine's public key is appended to the far node's authorized_keys, and the
// password is dropped the moment the run ends — never stored, never sent anywhere but that one
// ssh. Everything after this goes through key login, exactly as if the operator had run
// ssh-copy-id by hand (FR-01, the path the settings page's failure hint asks for).

// What the installer reads of this machine; tests stand theirs in. The file calls are here rather
// than direct fs calls so a test can watch the askpass file appear and vanish.
export type PeerKeyHost = {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  tmpdir(): string
  writeFile(file: string, data: string, mode?: number): void
  readFile(file: string): string | null
  removeFile(file: string): void
  isFile(file: string): boolean
  spawn(file: string, args: string[], options: SpawnOptions): ChildProcess
}

function sshFileOf(host: PeerKeyHost, name: 'ssh.exe' | 'ssh-keygen.exe'): string {
  return host.platform === 'win32'
    ? `${host.env.SystemRoot ?? 'C:\\Windows'}\\System32\\OpenSSH\\${name}`
    : name === 'ssh.exe' ? '/usr/bin/ssh' : '/usr/bin/ssh-keygen'
}

function homeOf(host: PeerKeyHost): string | null {
  return host.env.HOME ?? host.env.USERPROFILE ?? null
}

// This machine's public key line, creating an ed25519 keypair first when none exists (the same
// thing `ssh-keygen` on first login does). The private key never leaves this machine.
export async function localPublicKey(host: PeerKeyHost): Promise<{ file: string; line: string }> {
  const home = homeOf(host)
  if (!home) throw new Rejection('peer-key-install', '本机找不到用户主目录，无法生成 SSH 密钥')
  const join = host.platform === 'win32'
    ? (parts: string[]) => parts.join('\\')
    : (parts: string[]) => parts.join('/')
  const readKey = (file: string) => {
    const held = host.isFile(file) ? host.readFile(file) : null
    const line = held?.trim().split('\n')[0]?.trim() ?? ''
    return line.length > 0 ? line : null
  }
  for (const name of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
    const pubFile = join([home, '.ssh', name])
    const line = readKey(pubFile)
    if (line) return { file: pubFile.slice(0, -4), line }
  }
  // No key yet: make one, then read it back. `-N ''` keeps it password-less; a passphrase-protected
  // key would ask the channel for it on every connection, which the channel cannot answer.
  const keygen = sshFileOf(host, 'ssh-keygen.exe')
  if (!host.isFile(keygen)) throw new Rejection('ssh-not-found', '本机找不到 ssh-keygen，无法生成 SSH 密钥')
  const keyFile = join([home, '.ssh', 'id_ed25519'])
  const child = host.spawn(keygen, ['-t', 'ed25519', '-N', '', '-q', '-f', keyFile], { stdio: 'ignore', windowsHide: true })
  await exitOf(child, 30_000)
  const line = readKey(`${keyFile}.pub`)
  if (!line) throw new Rejection('peer-key-install', '本机 SSH 密钥生成失败，请在终端手动执行 ssh-keygen 后重试')
  return { file: keyFile, line }
}

// What a far node said, decoded: a Windows remote answers in its OEM codepage (GBK on zh-CN
// Windows), so bytes that are not valid UTF-8 get one GBK try before settling for replacement
// characters — an unreadable reason is no reason at all.
export function remoteText(raw: Buffer): string {
  const utf8 = raw.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try { return new TextDecoder('gbk').decode(raw) } catch { return utf8 }
}

// One run of a child, its exit and stderr collected. Nothing else of the child is used.
function exitOf(child: ChildProcess, killAfterMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    const timer = setTimeout(() => { child.kill?.() }, killAfterMs)
    const done = (code: number | null) => {
      clearTimeout(timer)
      resolve({ code, stderr: remoteText(Buffer.concat(chunks)) })
    }
    child.stderr?.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    child.on('error', () => done(null))
    child.on('exit', (code) => done(code))
  })
}

// The remote script: make ~/.ssh safe and writable by its owner only, then add the key once —
// `grep -qxF` makes a rerun a no-op instead of a second copy.
function installScript(keyLine: string): string {
  const key = shellQuote(keyLine)
  return 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys' +
    ` && (grep -qxF ${key} ~/.ssh/authorized_keys || printf '%s\\n' ${key} >> ~/.ssh/authorized_keys)`
}

// Installs this machine's public key on the far node with the password given, and answers with the
// key that was installed. The password lives only in the askpass helper of this one ssh run: on
// POSIX a 0700 temp script removed the moment the run ends, on Windows an env var of that same
// short-lived process (cmd's echo re-parses its input, so the password cannot sit in the script).
export async function installPeerKey(destination: string, password: string, host: PeerKeyHost): Promise<{ publicKeyFile: string; publicKey: string }> {
  if (!validSshDestination(destination)) throw new Rejection('ssh-bad-destination', 'SSH 目标地址无效')
  if (password.length === 0) throw new Rejection('ssh-bad-password', '请填写对方 SSH 账号的密码')
  const key = await localPublicKey(host)
  const windows = host.platform === 'win32'
  const ssh = sshFileOf(host, 'ssh.exe')
  if (!host.isFile(ssh)) throw new Rejection('ssh-not-found', '本机找不到 ssh，无法安装公钥')
  const askpass = `${host.tmpdir()}/antumi-askpass-${Math.random().toString(36).slice(2)}${windows ? '.cmd' : '.sh'}`
  if (windows) host.writeFile(askpass, '@echo off\r\npowershell -NoProfile -Command "[Console]::Out.Write($env:ANTUMI_ASKPASS_SECRET)"\r\n')
  else host.writeFile(askpass, `#!/bin/sh\nprintf '%s\\n' ${shellQuote(password)}\n`, 0o700)
  try {
    // `accept-new` confirms a first-contact host key by itself; BatchMode stays off because this
    // one run is exactly the run that may ask for a password — through the askpass helper only.
    const child = host.spawn(ssh, [
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=15',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'NumberOfPasswordPrompts=1',
      '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '--', destination, remoteCommand(['sh', '-c', installScript(key.line)])
    ], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: {
        ...host.env,
        SSH_ASKPASS: askpass,
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: host.env.DISPLAY ?? ':0',
        ...(windows ? { ANTUMI_ASKPASS_SECRET: password } : {})
      }
    })
    const { code, stderr } = await exitOf(child, 30_000)
    if (code === 0) return { publicKeyFile: key.file, publicKey: key.line }
    const said = stderr.trim()
    const low = said.toLowerCase()
    if (low.includes('permission denied') || low.includes('no supported authentication methods')) {
      throw new Rejection('ssh-password-wrong', '密码被对方拒绝，请确认对方 SSH 账号的密码后重试')
    }
    // The real reason rides in the message: the toast shows the message only, so what the far node
    // or ssh said has to be in it for a failed install to be diagnosable without the logs.
    const why = said.slice(0, 200)
    throw sshFailureFrom(stderr) ?? new Rejection(
      'peer-key-install',
      why.length > 0
        ? `公钥安装失败：${why}`
        : code === null
          ? '本机 ssh 未能启动，公钥安装没有执行'
          : '公钥安装失败且对方没有回传原因，请在终端手动执行 ssh 登录一次后重试'
    )
  } finally {
    host.removeFile(askpass)
  }
}

// The real host: this machine's own filesystem and ssh, as the installer starts them.
export function nodePeerKeyHost(): PeerKeyHost {
  return {
    platform: process.platform,
    env: process.env,
    tmpdir: () => os.tmpdir(),
    writeFile: (file, data, mode) => fs.writeFileSync(file, data, { mode: mode ?? 0o600 }),
    readFile: (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } },
    removeFile: (file) => { try { fs.rmSync(file, { force: true }) } catch { /* already gone */ } },
    isFile: (file) => { try { return statSync(file).isFile() } catch { return false } },
    spawn: (file, args, options) => spawn(file, args, options)
  }
}
