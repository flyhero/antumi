import { spawn } from 'node:child_process'
import { nodePeerSshHost, remoteCommand, sshArgs, validSshDestination } from './peer-ssh'

// Where the peer bridge lives on the target machine (design-T9b §5.2): the backend archive the
// target already holds, `~/.antumi/backend/<version>-<sha>/peer-bridge.mjs`. The initiator does not
// know the target's archive folder, so it probes for the newest one over ssh before spawning; a
// target without one has no Antumi backend, and the pairing reports that with a pointer to the
// manual path in the settings page.

// The probe: only list the archive folders. The newest is picked here, locally — `sort -V` is a GNU
// extension that BSD sort (macOS) lacks, so putting the version sort on the target would break a
// macOS peer that has no GNU coreutils (PRD §八 requires both Linux and macOS targets).
const PROBE_COMMAND = 'ls -1 ~/.antumi/backend 2>/dev/null'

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

// The newest folder the probe listed, or null when there were none.
export function newestBridgeFolder(listing: string): string | null {
  const folders = listing.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  if (folders.length === 0) return null
  return folders.sort(compareBridgeFolders).at(-1) ?? null
}

// The newest archive folder under ~/.antumi/backend, or null when the target holds none. The probe
// runs over the system ssh with the peer channel's own arguments, so a target that refuses a
// connection fails the probe rather than hanging.
export async function probeBridgeFolder(destination: string): Promise<string | null> {
  if (!validSshDestination(destination)) throw new Error('ssh-bad-destination')
  const host = nodePeerSshHost()
  const file = host.platform === 'win32' ? null : '/usr/bin/ssh'
  if (!file || !host.isFile(file)) throw new Error('ssh-not-found')
  return new Promise((resolve, reject) => {
    const child = spawn(file, sshArgs(destination, remoteCommand(['/bin/sh', '-c', PROBE_COMMAND])), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString('utf8') })
    child.on('error', (error: Error) => reject(error))
    child.on('exit', (code) => {
      // ssh's own failures exit 255; an empty answer means the target holds no archive.
      if (code !== 0 && code !== null) { reject(new Error(`peer-bridge-probe: ${err.trim() || `ssh exited ${code}`}`)); return }
      resolve(newestBridgeFolder(out))
    })
  })
}

// The bridge's path on the target: the newest archive's peer-bridge.mjs, or null when the target
// holds no backend archive. `manual` is the operator's own full path, when the probe found nothing
// and the settings page carries one (design-T9b §5.2, the fallback the PRD asks for).
export async function resolveBridgeCommand(destination: string, manual?: string | null): Promise<string[]> {
  if (manual && manual.trim().length > 0) return ['/usr/bin/env', 'node', manual.trim()]
  const folder = await probeBridgeFolder(destination)
  if (!folder) throw new Error('peer-bridge-missing')
  return ['/usr/bin/env', 'node', `~/.antumi/backend/${folder}/peer-bridge.mjs`]
}