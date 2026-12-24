import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { statSync } from 'node:fs'
import os from 'node:os'
import fs from 'node:fs'
import { remoteCommand, shellQuote, windowsPowerShellCommand, nonPosixAnswer, sshFailureFrom, validSshDestination } from './peer-ssh'
import { Rejection } from './rejection'

// The one-time SSH trust bootstrap (settings → 跨主机节点): the operator types the far node's
// password once, this machine's public key is appended to the far node's authorized_keys, and the
// password is dropped the moment the run ends — never stored, never sent anywhere but that one
// ssh. Everything after this goes through key login, exactly as if the operator had run
// ssh-copy-id by hand (FR-01). A POSIX target takes the sh script; one whose default shell is cmd
// or PowerShell takes the PowerShell script, which also lands the key in
// administrators_authorized_keys — the file Windows OpenSSH reads for administrators — when the
// far user is one.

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

// Antumi's own SSH identity for peer channels (`~/.ssh/antumi_ed25519`), never the user's personal
// key by preference: that one may carry a passphrase, and a passphrase-protected key answers
// sshd's offer but cannot sign under BatchMode — the server accepts the key, then the client sends
// nothing, and the login fails as if the key were not there.
const PEER_IDENTITY_NAME = 'antumi_ed25519'

export type PeerIdentityKey = {
  // The private half every ssh of the channel hands over with -i.
  file: string
  // True when the file is Antumi's own key; false when the user's password-less key is reused
  // (then no -i rides along and ssh searches its defaults, as peers installed before did).
  dedicated: boolean
  // The public half to install on the far node.
  line: string
}

// `ssh-keygen -y` reads a private key without unlocking it: a passphrase-protected one fails, a
// password-less one answers its public line. Cached per file — the verdict only changes when the
// file is replaced, and every ssh run of the channel would otherwise pay one ssh-keygen.
const passphraseFree = new Map<string, boolean>()

async function keyWithoutPassphrase(host: PeerKeyHost, privFile: string): Promise<boolean> {
  const cached = passphraseFree.get(privFile)
  if (cached !== undefined) return cached
  const keygen = sshFileOf(host, 'ssh-keygen.exe')
  if (!host.isFile(keygen)) return false
  const run = await collect(host.spawn(keygen, ['-y', '-P', '', '-f', privFile], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }), 30_000)
  const free = run.code === 0
  passphraseFree.set(privFile, free)
  return free
}

// Exported for the tests, which stand several machines through one process: a stale verdict would
// leak between them.
export function clearPassphraseCacheForTests(): void {
  passphraseFree.clear()
}

// This machine's SSH identity for the peer channel, made ready: Antumi's own antumi_ed25519 when
// it exists or no usable key does, else the user's own password-less key — an upgrade must keep a
// peer installed with that one connected. `dedicated` decides whether ssh gets `-i`.
export async function peerIdentityKey(host: PeerKeyHost): Promise<PeerIdentityKey> {
  const home = homeOf(host)
  if (!home) throw new Rejection('peer-key-install', '本机找不到用户主目录，无法生成 SSH 密钥')
  const join = host.platform === 'win32'
    ? (parts: string[]) => parts.join('\\')
    : (parts: string[]) => parts.join('/')
  const keygen = sshFileOf(host, 'ssh-keygen.exe')
  const lineOf = async (privFile: string): Promise<string | null> => {
    const held = host.isFile(`${privFile}.pub`) ? host.readFile(`${privFile}.pub`) : null
    const line = held?.trim().split('\n')[0]?.trim() ?? ''
    if (line.length > 0) return line
    // No .pub beside it: derive the public half from the private one.
    if (!host.isFile(keygen)) return null
    const run = await collect(host.spawn(keygen, ['-y', '-P', '', '-f', privFile], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }), 30_000)
    const derived = run.stdout.trim().split('\n')[0]?.trim() ?? ''
    return derived.length > 0 ? derived : null
  }
  const dedicated = join([home, '.ssh', PEER_IDENTITY_NAME])
  if (host.isFile(dedicated)) {
    const line = await lineOf(dedicated)
    if (line) return { file: dedicated, dedicated: true, line }
  }
  for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
    const privFile = join([home, '.ssh', name])
    if (!host.isFile(privFile)) continue
    if (!(await keyWithoutPassphrase(host, privFile))) continue
    const line = await lineOf(privFile)
    if (line) return { file: privFile, dedicated: false, line }
  }
  // Nothing usable: make Antumi's own key, password-less by construction (`-N ''`).
  if (!host.isFile(keygen)) throw new Rejection('ssh-not-found', '本机找不到 ssh-keygen，无法生成 SSH 密钥')
  const child = host.spawn(keygen, ['-t', 'ed25519', '-N', '', '-q', '-f', dedicated], { stdio: 'ignore', windowsHide: true })
  await collect(child, 30_000)
  const line = await lineOf(dedicated)
  if (!line) throw new Rejection('peer-key-install', '本机 SSH 密钥生成失败，请在终端手动执行 ssh-keygen 后重试')
  return { file: dedicated, dedicated: true, line }
}

// One run of a child, its exit and streams collected. Nothing else of the child is used.
function collect(child: ChildProcess, killAfterMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    const timer = setTimeout(() => { child.kill?.() }, killAfterMs)
    const done = (code: number | null) => {
      clearTimeout(timer)
      resolve({ code, stdout: remoteText(Buffer.concat(outChunks)), stderr: remoteText(Buffer.concat(errChunks)) })
    }
    child.stdout?.on('data', (chunk: Buffer) => { outChunks.push(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { errChunks.push(chunk) })
    child.on('error', () => done(null))
    child.on('exit', (code) => done(code))
  })
}

// What a far node said, decoded: a Windows remote answers in its OEM codepage (GBK on zh-CN
// Windows), so bytes that are not valid UTF-8 get one GBK try before settling for replacement
// characters — an unreadable reason is no reason at all.
export function remoteText(raw: Buffer): string {
  const utf8 = raw.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try { return new TextDecoder('gbk').decode(raw) } catch { return utf8 }
}

// The POSIX remote script: make ~/.ssh safe and writable by its owner only, then add the key once —
// `grep -qxF` makes a rerun a no-op instead of a second copy.
function installScript(keyLine: string): string {
  const key = shellQuote(keyLine)
  return 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys' +
    ` && (grep -qxF ${key} ~/.ssh/authorized_keys || printf '%s\\n' ${key} >> ~/.ssh/authorized_keys)`
}

// The Windows remote script: the key goes to the user's own authorized_keys, and — Windows OpenSSH
// reads that file only for non-administrators — to administrators_authorized_keys when the far
// user is one. Whether the far user is an administrator is read from the group's member list, not
// from the session token: an ssh session token can carry the group as deny-only, where IsInRole
// answers false while sshd's own Match Group administrators still routes the login to the admin
// file — the key would land in a file nothing reads, and the next connection would fail as if
// nothing happened. The grant is full control, not read-only, so a retry of this very script can
// add to the file it just locked down. icacls gets SIDs, not account names, so a localized Windows
// reads them the same way. Every write failure is reported — a swallowed one would print OK while
// sshd goes on reading a file without the key. Exported for the test that runs it under a real
// PowerShell with redirected paths.
export function windowsInstallScript(keyLine: string): string {
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$k = '${keyLine}'`,
    "$ssh = Join-Path $env:USERPROFILE '.ssh'",
    'New-Item -ItemType Directory -Force -Path $ssh | Out-Null',
    '$ak = Join-Path $ssh "authorized_keys"',
    'if (-not (Test-Path $ak)) { New-Item -ItemType File -Force -Path $ak | Out-Null }',
    'if (-not (Select-String -Path $ak -SimpleMatch -Quiet -Pattern $k)) { Add-Content -Path $ak -Value $k }',
    "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    '$adm = $null',
    'try {',
    "  $g = Get-LocalGroupMember -SID ([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')) -ErrorAction Stop",
    "  $adm = [bool]($g | Where-Object { $_.SID.Value -eq $me -or $_.Name -eq (\"$env:COMPUTERNAME\\$env:USERNAME\") })",
    '} catch {',
    '  $adm = $null',
    '}',
    'if ($null -eq $adm) {',
    '  $adm = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent().IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    '}',
    'if ($adm) {',
    "  $admfile = 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
    '  if (-not (Test-Path $admfile)) { New-Item -ItemType File -Force -Path $admfile | Out-Null }',
    '  if (-not (Select-String -Path $admfile -SimpleMatch -Quiet -Pattern $k)) { Add-Content -Path $admfile -Value $k }',
    "  icacls $admfile /inheritance:r /grant '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null",
    '}',
    "Write-Output 'ANTUMI_KEY_OK'"
  ].join('\r\n')
}

// Installs this machine's public key on the far node with the password given, and answers with the
// key that was installed. The password lives only in the askpass helper of these ssh runs: on POSIX
// a 0700 temp script removed the moment the last run ends, on Windows an env var of those same
// short-lived processes (cmd's echo re-parses its input, so the password cannot sit in the script).
// A POSIX answer is tried first; one whose shell knew none of its words gets the Windows script.
export async function installPeerKey(destination: string, password: string, host: PeerKeyHost): Promise<{ publicKeyFile: string; publicKey: string }> {
  if (!validSshDestination(destination)) throw new Rejection('ssh-bad-destination', 'SSH 目标地址无效')
  if (password.length === 0) throw new Rejection('ssh-bad-password', '请填写对方 SSH 账号的密码')
  const key = await peerIdentityKey(host)
  const windows = host.platform === 'win32'
  const ssh = sshFileOf(host, 'ssh.exe')
  if (!host.isFile(ssh)) throw new Rejection('ssh-not-found', '本机找不到 ssh，无法安装公钥')
  const askpass = `${host.tmpdir()}/antumi-askpass-${Math.random().toString(36).slice(2)}${windows ? '.cmd' : '.sh'}`
  if (windows) host.writeFile(askpass, '@echo off\r\npowershell -NoProfile -Command "[Console]::Out.Write($env:ANTUMI_ASKPASS_SECRET)"\r\n')
  else host.writeFile(askpass, `#!/bin/sh\nprintf '%s\\n' ${shellQuote(password)}\n`, 0o700)
  try {
    const runOnce = (command: string) => {
      // `accept-new` confirms a first-contact host key by itself; BatchMode stays off because this
      // one run is exactly the run that may ask for a password — through the askpass helper only.
      return collect(host.spawn(ssh, [
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ConnectTimeout=15',
        '-o', 'PubkeyAuthentication=no',
        '-o', 'NumberOfPasswordPrompts=1',
        '-o', 'PreferredAuthentications=password,keyboard-interactive',
        '--', destination, command
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...host.env,
          SSH_ASKPASS: askpass,
          SSH_ASKPASS_REQUIRE: 'force',
          DISPLAY: host.env.DISPLAY ?? ':0',
          ...(windows ? { ANTUMI_ASKPASS_SECRET: password } : {})
        }
      }), 30_000)
    }
    const installed = () => ({ publicKeyFile: key.file, publicKey: key.line })
    const first = await runOnce(remoteCommand(['sh', '-c', installScript(key.line)]))
    if (first.code === 0) return installed()
    // A decisive answer — a rejected password, an unreachable node, an unconfirmed host key — is
    // the same whatever the far platform; nothing a Windows script would change.
    const said = first.stderr.toLowerCase()
    if (said.includes('permission denied') || said.includes('no supported authentication methods')) {
      throw new Rejection('ssh-password-wrong', '密码被对方拒绝，请确认对方 SSH 账号的密码后重试')
    }
    const mapped = sshFailureFrom(first.stderr)
    if (mapped) throw mapped
    // The far shell never ran the POSIX script: it is probably cmd or PowerShell. Ask PowerShell,
    // whose answer lands the key where Windows OpenSSH reads it.
    const second = await runOnce(windowsPowerShellCommand(windowsInstallScript(key.line)))
    if (second.code === 0 && second.stdout.includes('ANTUMI_KEY_OK')) return installed()
    // The real reason rides in the message: the toast shows the message only, so what the far node
    // or ssh said has to be in it for a failed install to be diagnosable without the logs. A
    // "not recognized" from the first run only says the far shell is a Windows one, so a Windows
    // answer that says something else is the one to show; a Windows answer that itself was not
    // understood leaves the first one.
    const firstWhy = first.stderr.trim().slice(0, 200)
    const secondWhy = (second.stderr.trim() || second.stdout.trim()).slice(0, 200)
    const why = nonPosixAnswer(first.stderr) && !nonPosixAnswer(second.stderr) && secondWhy.length > 0
      ? secondWhy
      : firstWhy.length > 0 ? firstWhy : secondWhy
    throw new Rejection('peer-key-install', `公钥安装失败：${why || '对方没有回传原因'}`)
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
