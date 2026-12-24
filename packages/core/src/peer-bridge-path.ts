import type { ChildProcess } from 'node:child_process'
import { nodePeerSshHost, remoteCommand, remoteText, sshArgs, sshExecutable, sshFailureFrom, validSshDestination, windowsPowerShellCommand, nonPosixAnswer, type PeerSshHost } from './peer-ssh'
import { Rejection } from './rejection'

// Where the peer bridge lives on the target machine (design-T9b §5.2): the backend archive the
// target already holds, `~/.antumi/backend/<version>-<sha>/peer-bridge.mjs`. The initiator does not
// know the target's archive folder, so it probes for the newest one over ssh before spawning; a
// target without one has no Antumi backend, and the pairing reports that with a pointer to the
// manual path in the settings page.

// The probe of a POSIX target: the target's home, then only the archive folders that hold a
// peer-bridge.mjs — a backend that predates the cross-host feature (a folder without the script)
// reads as an outdated peer, not a missing one. The count of all folders rides at the end to tell
// the two apart, and the path must be absolute: every argv word the bridge is started with is
// single-quoted (peer-ssh remoteCommand), so neither `~` nor `$HOME` reaches the program as the
// target's home. The newest folder is picked here, locally — `sort -V` is a GNU extension that BSD
// sort (macOS) lacks, so putting the version sort on the target would break a macOS peer that has
// no GNU coreutils (PRD §八 requires both Linux and macOS targets).
const PROBE_COMMAND = 'printf "ANTUMI_HOME=%s\\n" "$HOME"; found=0; for d in "$HOME"/.antumi/backend/*/; do [ -d "$d" ] || continue; found=$((found+1)); if [ -f "${d}peer-bridge.mjs" ]; then b=${d%/}; printf "%s\\n" "${b##*/}"; fi; done; printf "ANTUMI_BACKENDS=%s\\n" "$found"'
const PROBE_HOME_MARKER = 'ANTUMI_HOME='
const PROBE_BACKENDS_MARKER = 'ANTUMI_BACKENDS='

// The same probe of a Windows target, answered by the Windows default shell (cmd or PowerShell)
// through PowerShell itself: its home, its backend folders that hold a peer-bridge.mjs, and the
// count of all of them — the same three lines the POSIX probe prints, so one parser reads both.
const WINDOWS_PROBE_SCRIPT = [
  "Write-Output ('ANTUMI_HOME=' + $env:USERPROFILE)",
  '$be = Join-Path $env:USERPROFILE \'.antumi\\backend\'',
  '$found = 0; $with = @()',
  'if (Test-Path $be) { foreach ($d in Get-ChildItem $be -Directory) { $found++; if (Test-Path (Join-Path $d.FullName \'peer-bridge.mjs\')) { $with += $d.Name } } }',
  "Write-Output ('ANTUMI_BACKENDS=' + $found)",
  'foreach ($n in $with) { Write-Output $n }'
].join('; ')

// Compares version-like folder names (`<version>-<sha>`) the way version sort does: digit runs read
// as numbers, so 0.10.x follows 0.9.x, while a plain lexical sort would put it before. Non-digit
// text compares literally. Exported for the platform-independent test below.
export function compareBridgeFolders(a: string, b: string): number {
  const left = a.match(/(\d+|\D+)/g) ?? []
  const right = b.match(/(\d+|\D+)/g) ?? []
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i] ?? ''
    const y = right[i] ?? ''
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) - Number(y)
    // Numeric parts sort after text parts, matching GNU version sort's ordering of mixed names.
    if (xn !== yn) return xn ? 1 : -1
    return x < y ? -1 : 1
  }
  return 0
}

// The newest archive folder the probe listed, or null when there were none.
export function newestBridgeFolder(listing: string): string | null {
  const folders = listing.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  if (folders.length === 0) return null
  return folders.sort(compareBridgeFolders).at(-1) ?? null
}

// The probe's answer parsed: the newest folder holding a peer-bridge.mjs, and how many backend
// folders the target holds at all — a target with folders but no script runs an Antumi too old
// for cross-host, one without any folder has no backend. Null when the home line is missing or
// not an absolute path; a POSIX home starts with `/`, a Windows one with a drive letter.
export function bridgeScriptFromProbe(answer: string): { script: string | null; backendCount: number | null } | null {
  const lines = answer.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  const marker = lines.findIndex((line) => line.startsWith(PROBE_HOME_MARKER))
  if (marker === -1) return null
  const markerLine = lines[marker]
  if (!markerLine) return null
  const home = markerLine.slice(PROBE_HOME_MARKER.length)
  const windows = /^[A-Za-z]:/.test(home)
  if (!windows && !home.startsWith('/')) return null
  const rest = lines.slice(marker + 1)
  const countLine = rest.find((line) => line.startsWith(PROBE_BACKENDS_MARKER))
  const backendCount = countLine && /^\d+$/.test(countLine.slice(PROBE_BACKENDS_MARKER.length))
    ? Number(countLine.slice(PROBE_BACKENDS_MARKER.length))
    : null
  const folders = rest.filter((line) => !line.startsWith(PROBE_BACKENDS_MARKER))
  const folder = newestBridgeFolder(folders.join('\n'))
  if (!folder) return { script: null, backendCount }
  const root = home.replace(/[\\/]+$/, '')
  const script = windows
    ? `${root}\\.antumi\\backend\\${folder}\\peer-bridge.mjs`
    : `${root}/.antumi/backend/${folder}/peer-bridge.mjs`
  return { script, backendCount }
}

// How long a probe may take before it is abandoned: ConnectTimeout covers reaching the host, this
// covers a target whose ssh or shell answers but never returns.
const PROBE_TIMEOUT_MS = 20_000

// One ssh run of a probe command, its output and exit collected. Nothing is interpreted here;
// `timedOut` says the timer killed the run, which alone is never a verdict about the target.
function probeOnce(destination: string, command: string, host: PeerSshHost, identity?: string | null): Promise<{ out: string; err: string; code: number | null; timedOut?: boolean }> {
  return new Promise((resolve, reject) => {
    const file = sshExecutable(host)
    if (!file) { reject(new Rejection('ssh-not-found', '本机找不到 ssh，无法连接远端节点')); return }
    let child: ChildProcess
    try {
      child = host.spawn(file, sshArgs(destination, command, identity), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(error instanceof Rejection ? error : new Rejection('peer-bridge-probe', '无法执行 SSH 探测', error instanceof Error ? error.message : String(error)))
      return
    }
    let out: Buffer[] = []
    let err: Buffer[] = []
    let settled = false
    const finish = (code: number | null, timedOut = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // A zh-CN Windows remote answers in GBK: decode before the answer is read at all, or the
      // words that tell a Windows shell from a refusing one come through as replacement characters.
      resolve({ out: remoteText(Buffer.concat(out)), err: remoteText(Buffer.concat(err)), code, timedOut })
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(null, true)
    }, PROBE_TIMEOUT_MS)
    timer.unref()
    child.stdout?.on('data', (chunk: Buffer) => { out.push(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { err.push(chunk) })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Rejection(error.code === 'ENOENT' ? 'ssh-not-found' : 'peer-bridge-probe', error.code === 'ENOENT' ? '本机找不到 ssh，无法连接远端节点' : '无法执行 SSH 探测', error.message))
    })
    child.on('exit', (code) => finish(code))
  })
}

// What one probe run answers: the bridge script, a target too old for cross-host, a target with no
// backend at all, or a failure with the reason the user can act on (FR-01). A run the timer killed
// and that never printed a marker is a timeout, not a verdict about the target.
function probeOutcome(run: { out: string; err: string; code: number | null; timedOut?: boolean }): { script: string | null; outdated: boolean } | Rejection {
  const parsed = bridgeScriptFromProbe(run.out)
  if (parsed) {
    if (parsed.script) return { script: parsed.script, outdated: false }
    if (parsed.backendCount !== null && parsed.backendCount > 0) {
      // The target holds Antumi backends but none carries a peer-bridge: its version predates the
      // cross-host feature. Named apart from peer-bridge-missing so the user upgrades the peer
      // instead of hunting for a manual path (FR-01).
      return new Rejection('peer-bridge-outdated', '对端 Antumi 版本过旧，不支持跨主机节点，请先将对端升级到与本机相同的版本后重试')
    }
    return { script: null, outdated: false }
  }
  // No marker: the run never reached the target's shell — a refused login, an unconfirmed host
  // key, an unreachable node, or a default shell that knew none of the probe's words.
  if (run.timedOut) return new Rejection('channel-timeout', '探测对端 Antumi 后端超时')
  if (run.code === 0 || run.code === null) return { script: null, outdated: false }
  return sshFailureFrom(run.err) ?? new Rejection('peer-bridge-probe', '对端 Antumi 后端探测失败', run.err.trim().slice(0, 300) || `ssh exited ${String(run.code)}`)
}

// The newest bridge script under ~/.antumi/backend, or null when the target holds none. A POSIX
// target answers the first probe; one whose shell knew none of its words is probed the Windows way
// (a cmd or PowerShell default shell that cannot run `/bin/sh`), so Linux, macOS and Windows peers
// all come through the same door. Every failure is a Rejection with the reason the user can act on
// (FR-01), never a bare Error the caller would mistake for a transient drop.
export async function probeBridgeScript(destination: string, host: PeerSshHost = nodePeerSshHost(), identity?: string | null): Promise<string | null> {
  if (!validSshDestination(destination)) throw new Rejection('ssh-bad-destination', 'SSH 目标地址无效')
  let posix: { out: string; err: string; code: number | null }
  try {
    posix = await probeOnce(destination, remoteCommand(['/bin/sh', '-c', PROBE_COMMAND]), host, identity)
  } catch (error) {
    throw error instanceof Rejection ? error : new Rejection('peer-bridge-probe', '无法执行 SSH 探测', error instanceof Error ? error.message : String(error))
  }
  const first = probeOutcome(posix)
  if (!(first instanceof Rejection) || first.reason === 'peer-bridge-outdated') {
    if (first instanceof Rejection) throw first
    return first.script
  }
  if (!nonPosixAnswer(posix.err)) throw first
  // The far shell is a Windows one: ask PowerShell, whose answer the same parser reads.
  let win: { out: string; err: string; code: number | null }
  try {
    win = await probeOnce(destination, windowsPowerShellCommand(WINDOWS_PROBE_SCRIPT), host, identity)
  } catch (error) {
    throw error instanceof Rejection ? error : new Rejection('peer-bridge-probe', '无法执行 SSH 探测', error instanceof Error ? error.message : String(error))
  }
  const second = probeOutcome(win)
  if (second instanceof Rejection && nonPosixAnswer(win.err)) throw first
  if (second instanceof Rejection) throw second
  return second.script
}

// The bridge's path on the target: the newest archive's peer-bridge.mjs, or null when the target
// holds no backend archive at all (a backend without the script is refused by the probe itself as
// `peer-bridge-outdated`). `manual` is the operator's own full path, when the probe found nothing
// and the settings page carries one (design-T9b §5.2, the fallback the PRD asks for).
export async function resolveBridgeCommand(destination: string, manual?: string | null, host: PeerSshHost = nodePeerSshHost(), identity?: string | null): Promise<string[]> {
  if (manual && manual.trim().length > 0) {
    const path = manual.trim()
    // A drive-letter manual path belongs to a Windows target, where nothing walks `/usr/bin/env`.
    return /^[A-Za-z]:[\\/]/.test(path) ? ['node', path] : ['/usr/bin/env', 'node', path]
  }
  const script = await probeBridgeScript(destination, host, identity)
  if (!script) throw new Rejection('peer-bridge-missing', '对端未安装 Antumi 后端，可先在对端安装并运行一次 Antumi，或在节点设置里填写手动路径')
  return /^[A-Za-z]:[\\/]/.test(script) ? ['node', script] : ['/usr/bin/env', 'node', script]
}