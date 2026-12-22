import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { RemotePlatform } from './bundled-archive'
import type { LinuxResult, LinuxTarget } from './linux-target'

// The Node the backend runs on where the machine has none new enough (docs/REMOTE.md 自带 Node):
// the official build, pinned with its hash, fetched by the machine itself as VS Code's server is,
// from nodejs.org or its China mirror, else by this app and sent over. Only bin/node is kept, in
// ~/.antumi/node/<version>/.

// Raise with the Node Electron runs the backend on here; the hashes are nodejs.org's SHASUMS256.txt.
export const MANAGED_NODE = {
  version: 'v24.22.3',
  files: {
    'linux-x64': { name: 'node-v24.22.3-linux-x64.tar.gz', sha256: '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2' },
    'linux-arm64': { name: 'node-v24.22.3-linux-arm64.tar.gz', sha256: '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8' },
    'darwin-x64': { name: 'node-v24.22.3-darwin-x64.tar.gz', sha256: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7' },
    'darwin-arm64': { name: 'node-v24.22.3-darwin-arm64.tar.gz', sha256: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd' }
  }
} as const

// Tried in turn; the hash makes a mirror as good as the original.
export const NODE_SOURCES = ['https://nodejs.org/dist', 'https://npmmirror.com/mirrors/node'] as const

type NodeRelease = { version: string; files: Record<RemotePlatform, { name: string; sha256: string }> }

const nodeUrls = (platform: RemotePlatform, release: NodeRelease = MANAGED_NODE) => NODE_SOURCES.map((source) => `${source}/${release.version}/${release.files[platform].name}`)

// $1 the folder, $2 the archive's name, $3 its hash; then the URLs to try, or "-" for the archive on
// stdin. Prints node's path once it is there; exits 11 when no URL gave the archive.
const INSTALL_SCRIPT = [
  'dir=$1; file=$2; sum=$3; shift 3',
  'if [ -f "$dir/.ready" ] && [ -x "$dir/node" ]; then echo "$dir/node"; exit 0; fi',
  'umask 077',
  'mkdir -p "$dir" || exit 12',
  'tmp="$dir/.archive.$$"',
  'got=',
  // An older macOS has no sha256sum.
  'if command -v sha256sum > /dev/null 2>&1; then check() { sha256sum -c -; }; else check() { shasum -a 256 -c -; }; fi',
  'for url in "$@"; do',
  '  if [ "$url" = - ]; then cat > "$tmp" || continue',
  '  elif command -v curl > /dev/null 2>&1; then curl -fsSL --connect-timeout 15 --max-time 600 -o "$tmp" "$url" 2> /dev/null || continue',
  '  elif command -v wget > /dev/null 2>&1; then wget -q -T 30 -O "$tmp" "$url" 2> /dev/null || continue',
  '  else continue',
  '  fi',
  '  if echo "$sum  $tmp" | check > /dev/null 2>&1; then got=1; break; fi',
  'done',
  'if [ -z "$got" ]; then rm -f "$tmp"; exit 11; fi',
  // Not as Node's builders own it: as root, that uid would be some other account here.
  'tar -xzf "$tmp" -C "$dir" --no-same-owner --strip-components=2 "${file%.tar.gz}/bin/node" || { rm -f "$tmp"; exit 13; }',
  'rm -f "$tmp"',
  ': > "$dir/.ready"',
  'echo "$dir/node"'
].join('\n')

const DOWNLOAD_TIMEOUT_MS = 15 * 60_000

export type ManagedNode = { ok: true; node: string } | { ok: false; detail: string }

// The archive as this app fetched it, from its cache when it already did; null when it could not.
export type FetchNode = (platform: RemotePlatform) => Promise<Buffer | null>

function failed(result: LinuxResult, what: string): string {
  return `${what}: ${(result.stderr.trim() || `exit ${String(result.code)}`).slice(-400)}`
}

// Node there, installed if it is not yet: the machine downloads it, else `fetch` brings it.
export async function ensureManagedNode(target: LinuxTarget, home: string, platform: RemotePlatform, fetch: FetchNode | null, report?: (stage: 'managed-node' | 'local-node' | 'send-node') => void): Promise<ManagedNode> {
  const { name, sha256 } = MANAGED_NODE.files[platform]
  const dir = `${home}/.antumi/node/${MANAGED_NODE.version}`
  const args = ['/bin/sh', '-c', INSTALL_SCRIPT, 'sh', dir, name, sha256]
  report?.('managed-node')
  const there = await target.run([...args, ...nodeUrls(platform)], { timeoutMs: DOWNLOAD_TIMEOUT_MS })
  const said = there.stdout.trim().split('\n').at(-1) ?? ''
  if (there.code === 0 && said.startsWith('/')) return { ok: true, node: said }
  if (there.code !== 11) return { ok: false, detail: failed(there, 'installing Node') }
  if (fetch) report?.('local-node')
  const archive = fetch ? await fetch(platform) : null
  if (!archive) return { ok: false, detail: `the machine could not download ${name}, and neither could this computer` }
  report?.('send-node')
  const sent = await target.run([...args, '-'], { input: archive, timeoutMs: DOWNLOAD_TIMEOUT_MS })
  const sentSaid = sent.stdout.trim().split('\n').at(-1) ?? ''
  return sent.code === 0 && sentSaid.startsWith('/') ? { ok: true, node: sentSaid } : { ok: false, detail: failed(sent, 'sending Node') }
}

// This app's way to the archive, kept in `cache` once fetched and checked.
export function fetchNodeInto(cache: string, download: (url: string) => Promise<Buffer | null> = downloadBytes, release: NodeRelease = MANAGED_NODE): FetchNode {
  return async (platform) => {
    const { name, sha256 } = release.files[platform]
    const file = path.join(cache, name)
    const matches = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex') === sha256
    const cached = await readFile(file).catch(() => null)
    if (cached && matches(cached)) return cached
    for (const url of nodeUrls(platform, release)) {
      const bytes = await download(url).catch(() => null)
      if (!bytes || !matches(bytes)) continue
      await mkdir(cache, { recursive: true })
      await writeFile(`${file}.part`, bytes)
      await rename(`${file}.part`, file)
      return bytes
    }
    return null
  }
}

async function downloadBytes(url: string): Promise<Buffer | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  return response.ok ? Buffer.from(await response.arrayBuffer()) : null
}
