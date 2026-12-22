import { open, readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

// Read-only discovery of the local Doubao desktop client's protocol version fields (pc_version and
// runtime_version), which launch/detail require to return the check-in campaign tasks. Read from the
// client's manifest and its newest frontend log query; no device ids, no SDK and no fingerprint.

const MAX_LOG_TAIL_BYTES = 512 * 1024
const MAX_LOG_FILES = 3
const Version = /^\d+(?:\.\d+)+$/
const Manifest = z.looseObject({ version: z.string().optional() })

export type DoubaoClientVersions = {
  pcVersion: string
  runtimeVersion: string
}

export type DoubaoClientDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  appDir?: string
  logDir?: string
}

export function doubaoClientDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): { appDir: string; logDir: string } | null {
  if (platform !== 'win32') return null
  const base = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
  return {
    appDir: path.win32.join(base, 'Doubao', 'Application', 'app'),
    logDir: path.win32.join(base, 'Doubao', 'User Data', 'sdk_storage', 'log')
  }
}

function paramFromText(text: string, name: string): string | null {
  const match = new RegExp(`[?&]${name}=(\\d[^&"'\\s<]*)`).exec(text)
  const value = match?.[1]
  return value && Version.test(value) ? value : null
}

async function readTail(file: string): Promise<string | null> {
  const info = await stat(file).catch(() => null)
  if (!info) return null
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    const length = Math.min(MAX_LOG_TAIL_BYTES, info.size)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, info.size - length)
    return buffer.toString('utf8')
  } finally {
    await handle.close().catch(() => {})
  }
}

type CacheEntry = {
  manifestKey: string
  logKeys: string
  versions: DoubaoClientVersions | null
}
const cache = new Map<string, CacheEntry>()

// null where the desktop client is not installed or has not been opened yet, so its version is unknown.
export async function resolveDoubaoClientVersions(deps: DoubaoClientDeps = {}): Promise<DoubaoClientVersions | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return null
  const dirs = doubaoClientDirs(deps.env, platform, deps.home)
  if (!dirs) return null
  const appDir = deps.appDir ?? dirs.appDir
  const logDir = deps.logDir ?? dirs.logDir
  const manifestPath = path.join(appDir, 'manifest.json')
  const manifestStat = await stat(manifestPath).catch(() => null)
  const manifestKey = manifestStat ? `${manifestStat.mtimeMs}:${manifestStat.size}` : ''
  const names = (await readdir(logDir).catch(() => []))
    .filter((name) => name.startsWith('saman_frontend_') && name.endsWith('.log'))
  const logs = (await Promise.all(names.map(async (name) => {
    const full = path.join(logDir, name)
    const info = await stat(full).catch(() => null)
    return info ? { full, mtimeMs: info.mtimeMs, size: info.size } : null
  }))).filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_LOG_FILES)
  const logKeys = logs.map((entry) => `${path.basename(entry.full)}@${entry.mtimeMs}:${entry.size}`).join('|')
  const cacheKey = `${appDir}\0${logDir}`
  const cached = cache.get(cacheKey)
  if (cached && cached.manifestKey === manifestKey && cached.logKeys === logKeys) return cached.versions

  let pcVersion: string | null = null
  if (manifestStat) {
    try {
      const parsed = Manifest.safeParse(JSON.parse(await readFile(manifestPath, 'utf8')))
      const version = parsed.success ? parsed.data.version?.trim() : undefined
      if (version && Version.test(version)) pcVersion = version
    } catch {
      // Malformed manifest: try the log's pc_version below.
    }
  }
  let runtimeVersion: string | null = null
  for (const entry of logs) {
    const tail = await readTail(entry.full)
    if (!tail) continue
    runtimeVersion ??= paramFromText(tail, 'runtime_version')
    pcVersion ??= paramFromText(tail, 'pc_version')
    if (runtimeVersion && pcVersion) break
  }
  const versions = pcVersion && runtimeVersion ? { pcVersion, runtimeVersion } : null
  if (cache.size >= 4) cache.clear()
  cache.set(cacheKey, { manifestKey, logKeys, versions })
  return versions
}
