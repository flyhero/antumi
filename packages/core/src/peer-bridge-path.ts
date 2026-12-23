import type { ChildProcess } from 'node:child_process'
import { nodePeerSshHost, remoteCommand, sshArgs, sshExecutable, sshFailureFrom, validSshDestination } from './peer-ssh'
import { Rejection } from './rejection'

// Where the peer bridge lives on the target machine (design-T9b §5.2): the backend archive the
// target already holds, `~/.antumi/backend/<version>-<sha>/peer-bridge.mjs`. The initiator does not
// know the target's archive folder, so it probes for the newest one over ssh before spawning; a
// target without one has no Antumi backend, and the pairing reports that with a pointer to the
// manual path in the settings page.

// The probe: the target's home, then its archive folders. The path must be absolute: every argv
// word the bridge is started with is single-quoted (peer-ssh remoteCommand), so neither `~` nor
// `$HOME` reaches the program as the target's home. The home line is marked so a login banner or
// MOTD on stdout is never mistaken for it. The newest folder is picked here, locally — `sort -V`
// is a GNU extension that BSD sort (macOS) lacks, so putting the version sort on the target would
// break a macOS peer that has no GNU coreutils (PRD §八 requires both Linux and macOS targets).
const PROBE_COMMAND = 'printf "ANTUMI_HOME=%s\\n" "$HOME"; ls -1 "$HOME/.antumi/backend" 2>/dev/null'
const PROBE_HOME_MARKER = 'ANTUMI_HOME='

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

// The absolute bridge script path in the probe's answer: the marked home line, then the archive
// folder names listed after it. Null when the home or the folders are missing.
export function bridgeScriptFromProbe(answer: string): string | null {
  const lines = answer.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  const marker = lines.findIndex((line) => line.startsWith(PROBE_HOME_MARKER))
  if (marker === -1) return null
  const markerLine = lines[marker]
  if (!markerLine) return null
  const home = markerLine.slice(PROBE_HOME_MARKER.length)
  if (!home.startsWith('/')) return null
  const folder = newestBridgeFolder(lines.slice(marker + 1).join('\n'))
  return folder ? `${home.replace(/\/+$/, '')}/.antumi/backend/${folder}/peer-bridge.mjs` : null
}

// How long a probe may take before it is abandoned: ConnectTimeout covers reaching the host, this
// covers a target whose ssh or shell answers but never returns.
const PROBE_TIMEOUT_MS = 20_000

// The newest bridge script under ~/.antumi/backend, or null when the target holds none. The probe
// runs over the system ssh with the peer channel's own arguments, so a target that refuses a
// connection fails the probe rather than hanging. Every failure is a Rejection with the reason
// the user can act on (FR-01), never a bare Error the caller would mistake for a transient drop.
export async function probeBridgeScript(destination: string): Promise<string | null> {
  if (!validSshDestination(destination)) throw new Rejection('ssh-bad-destination', 'SSH 目标地址无效')
  const host = nodePeerSshHost()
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
      // The marker line is printed before `ls`, which exits non-zero when the folder is absent; a
      // missing marker with a failure exit means ssh itself could not reach or run on the target.
      if (out.includes(PROBE_HOME_MARKER) || code === 0 || code === null) {
        finish(null, bridgeScriptFromProbe(out))
        return
      }
      finish(sshFailureFrom(err) ?? new Rejection('peer-bridge-probe', '对端 Antumi 后端探测失败', err.trim().slice(0, 300) || `ssh exited ${String(code)}`), null)
    })
  })
}

// The bridge's path on the target: the newest archive's peer-bridge.mjs, or null when the target
// holds no backend archive. `manual` is the operator's own full path, when the probe found nothing
// and the settings page carries one (design-T9b §5.2, the fallback the PRD asks for).
export async function resolveBridgeCommand(destination: string, manual?: string | null): Promise<string[]> {
  if (manual && manual.trim().length > 0) return ['/usr/bin/env', 'node', manual.trim()]
  const script = await probeBridgeScript(destination)
  if (!script) throw new Rejection('peer-bridge-missing', '对端未安装 Antumi 后端或找不到 peer-bridge，可在节点设置里填写手动路径')
  return ['/usr/bin/env', 'node', script]
}