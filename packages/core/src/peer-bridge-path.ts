import type { ChildProcess } from 'node:child_process'
import { nodePeerSshHost, remoteCommand, sshArgs, sshExecutable, sshFailureFrom, validSshDestination, type PeerSshHost } from './peer-ssh'
import { Rejection } from './rejection'

// Where the peer bridge lives on the target machine (design-T9b §5.2): the backend archive the
// target already holds, `~/.antumi/backend/<version>-<sha>/peer-bridge.mjs`. The initiator does not
// know the target's archive folder, so it probes for the newest one over ssh before spawning; a
// target without one has no Antumi backend, and the pairing reports that with a pointer to the
// manual path in the settings page.

// The probe: the target's home, then only the archive folders that hold a peer-bridge.mjs — a
// backend that predates the cross-host feature (a folder without the script) reads as an outdated
// peer, not a missing one. The count of all folders rides at the end to tell the two apart, and
// the path must be absolute: every argv word the bridge is started with is single-quoted
// (peer-ssh remoteCommand), so neither `~` nor `$HOME` reaches the program as the target's home.
// The newest folder is picked here, locally — `sort -V` is a GNU extension that BSD sort (macOS)
// lacks, so putting the version sort on the target would break a macOS peer that has no GNU
// coreutils (PRD §八 requires both Linux and macOS targets).
const PROBE_COMMAND = 'printf "ANTUMI_HOME=%s\\n" "$HOME"; found=0; for d in "$HOME"/.antumi/backend/*/; do [ -d "$d" ] || continue; found=$((found+1)); if [ -f "${d}peer-bridge.mjs" ]; then b=${d%/}; printf "%s\\n" "${b##*/}"; fi; done; printf "ANTUMI_BACKENDS=%s\\n" "$found"'
const PROBE_HOME_MARKER = 'ANTUMI_HOME='
const PROBE_BACKENDS_MARKER = 'ANTUMI_BACKENDS='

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
// not an absolute path.
export function bridgeScriptFromProbe(answer: string): { script: string | null; backendCount: number | null } | null {
  const lines = answer.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  const marker = lines.findIndex((line) => line.startsWith(PROBE_HOME_MARKER))
  if (marker === -1) return null
  const markerLine = lines[marker]
  if (!markerLine) return null
  const home = markerLine.slice(PROBE_HOME_MARKER.length)
  if (!home.startsWith('/')) return null
  const rest = lines.slice(marker + 1)
  const countLine = rest.find((line) => line.startsWith(PROBE_BACKENDS_MARKER))
  const backendCount = countLine && /^\d+$/.test(countLine.slice(PROBE_BACKENDS_MARKER.length))
    ? Number(countLine.slice(PROBE_BACKENDS_MARKER.length))
    : null
  const folders = rest.filter((line) => !line.startsWith(PROBE_BACKENDS_MARKER))
  const folder = newestBridgeFolder(folders.join('\n'))
  return { script: folder ? `${home.replace(/\/+$/, '')}/.antumi/backend/${folder}/peer-bridge.mjs` : null, backendCount }
}

// How long a probe may take before it is abandoned: ConnectTimeout covers reaching the host, this
// covers a target whose ssh or shell answers but never returns.
const PROBE_TIMEOUT_MS = 20_000

// The newest bridge script under ~/.antumi/backend, or null when the target holds none. The probe
// runs over the system ssh with the peer channel's own arguments, so a target that refuses a
// connection fails the probe rather than hanging. Every failure is a Rejection with the reason
// the user can act on (FR-01), never a bare Error the caller would mistake for a transient drop.
export async function probeBridgeScript(destination: string, host: PeerSshHost = nodePeerSshHost()): Promise<string | null> {
  if (!validSshDestination(destination)) throw new Rejection('ssh-bad-destination', 'SSH 目标地址无效')
  const file = sshExecutable(host)
  if (!file) throw new Rejection('ssh-not-found', '本机找不到 ssh，无法连接远端节点')
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = host.spawn(file, sshArgs(destination, remoteCommand(['/bin/sh', '-c', PROBE_COMMAND])), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(error instanceof Rejection ? error : new Rejection('peer-bridge-probe', '无法执行 SSH 探测', error instanceof Error ? error.message : String(error)))
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (error: Error | null, script: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(script)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(new Rejection('channel-timeout', '探测对端 Antumi 后端超时'), null)
    }, PROBE_TIMEOUT_MS)
    timer.unref()
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString('utf8') })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(new Rejection(error.code === 'ENOENT' ? 'ssh-not-found' : 'peer-bridge-probe', error.code === 'ENOENT' ? '本机找不到 ssh，无法连接远端节点' : '无法执行 SSH 探测', error.message), null)
    })
    child.on('exit', (code) => {
      // The marker line is printed before the folder loop, which exits non-zero when the folder is
      // absent; a missing marker with a failure exit means ssh itself could not reach or run on the
      // target.
      if (out.includes(PROBE_HOME_MARKER) || code === 0 || code === null) {
        const parsed = bridgeScriptFromProbe(out)
        if (!parsed || parsed.script) { finish(null, parsed?.script ?? null); return }
        // The target holds Antumi backends but none carries a peer-bridge: its version predates the
        // cross-host feature. Named apart from peer-bridge-missing so the user upgrades the peer
        // instead of hunting for a manual path (FR-01).
        if (parsed.backendCount !== null && parsed.backendCount > 0) {
          finish(new Rejection('peer-bridge-outdated', '对端 Antumi 版本过旧，不支持跨主机节点，请先将对端升级到与本机相同的版本后重试'), null)
          return
        }
        finish(null, null)
        return
      }
      finish(sshFailureFrom(err) ?? new Rejection('peer-bridge-probe', '对端 Antumi 后端探测失败', err.trim().slice(0, 300) || `ssh exited ${String(code)}`), null)
    })
  })
}

// The bridge's path on the target: the newest archive's peer-bridge.mjs, or null when the target
// holds no backend archive at all (a backend without the script is refused by the probe itself as
// `peer-bridge-outdated`). `manual` is the operator's own full path, when the probe found nothing
// and the settings page carries one (design-T9b §5.2, the fallback the PRD asks for).
export async function resolveBridgeCommand(destination: string, manual?: string | null): Promise<string[]> {
  if (manual && manual.trim().length > 0) return ['/usr/bin/env', 'node', manual.trim()]
  const script = await probeBridgeScript(destination)
  if (!script) throw new Rejection('peer-bridge-missing', '对端未安装 Antumi 后端，可先在对端安装并运行一次 Antumi，或在节点设置里填写手动路径')
  return ['/usr/bin/env', 'node', script]
}