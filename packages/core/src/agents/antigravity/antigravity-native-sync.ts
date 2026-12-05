import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, constants, copyFile, link, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as sqlite from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { titleOf } from '../../agent-transcripts'
import { transcriptTables } from '../../sqlite-transcripts'
import { protoAllBytes, protoBytes, protoFields, protoNumber, protoText } from '../../transcript-protobuf'
import { json, object, string } from '../../transcript-values'
import {
  AGY_CLI_APP_DATA_DIR,
  AntigravityBackend,
  backendDataDir,
  defaultGeminiHome,
  effectiveGeminiHome,
  isDefaultGeminiHome,
  writePrivateJsonAtomic
} from './antigravity-backend'

const { DatabaseSync } = sqlite

export const NATIVE_ANTIGRAVITY_APP_DATA_DIR = 'antigravity'

const SAFE_SESSION_ID = /^[\w-]+$/
const ARCHIVE_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-([\w-]+)\.db$/i
const MAX_RELATED_SESSIONS = 2_048
const MAX_DISCOVERED_IDS = 16_384
const CORRUPT_LOCK_GRACE_MS = 5_000
const LOCK_TIMEOUT_MS = 10_000
const STALE_TEMP_MS = 24 * 60 * 60 * 1_000
const ZERO_TIME = '0001-01-01 00:00:00+00:00'

const ARTIFACT_KINDS = ['db', 'transcript', 'transcriptFull', 'members', 'annotation'] as const
type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

const ArtifactHashes = z.object({
  db: z.string().optional(),
  transcript: z.string().optional(),
  transcriptFull: z.string().optional(),
  members: z.string().optional(),
  annotation: z.string().optional()
})
type ArtifactHashes = z.infer<typeof ArtifactHashes>

const ArtifactMtimes = z.object({
  db: z.number().optional(),
  transcript: z.number().optional(),
  transcriptFull: z.number().optional(),
  members: z.number().optional(),
  annotation: z.number().optional(),
  summary: z.number().optional()
})
type ArtifactMtimes = z.infer<typeof ArtifactMtimes>

const SyncedSession = z.object({
  owner: z.string(),
  backend: AntigravityBackend,
  dbSig: z.string().default(''),
  transcriptSig: z.string().default(''),
  transcriptFullSig: z.string().default(''),
  annotationSig: z.string().default(''),
  membersSig: z.string().default(''),
  summarySig: z.string().default(''),
  sourceSummarySig: z.string().default(''),
  targetHashes: ArtifactHashes.optional(),
  pendingHashes: ArtifactHashes.optional(),
  artifactMtimes: ArtifactMtimes.optional(),
  summaryHash: z.string().optional(),
  pendingSummaryHash: z.string().optional(),
  summaryOwned: z.boolean().optional(),
  removing: z.boolean().optional(),
  updatedAt: z.number()
})
type SyncedSession = z.infer<typeof SyncedSession>

const SyncManifest = z.object({
  version: z.number().int().positive(),
  sessions: z.record(z.string(), SyncedSession)
})
type SyncManifest = z.infer<typeof SyncManifest>

const LockPayload = z.object({
  pid: z.number().int().positive(),
  token: z.string(),
  at: z.number()
})

const SummaryRow = z.looseObject({
  conversation_id: z.string(),
  title: z.string().catch(''),
  preview: z.string().catch(''),
  step_count: z.number().int().nonnegative().catch(0),
  last_modified_time: z.string().catch(''),
  workspace_uris: z.string().catch('[]'),
  status: z.string().catch(''),
  source: z.string().catch(''),
  project_id: z.string().catch(''),
  agent_name: z.string().catch(''),
  parent_conversation_id: z.string().catch(''),
  nesting_depth: z.number().int().nonnegative().catch(0),
  battle_id: z.string().catch(''),
  winning_conversation_id: z.string().catch(''),
  not_fully_idle: z.union([z.number(), z.boolean()]).catch(0),
  killed: z.union([z.number(), z.boolean()]).catch(0),
  last_user_input_time: z.string().catch(ZERO_TIME),
  last_user_input_step_index: z.number().int().catch(-1),
  app_data_dir: z.string().catch(NATIVE_ANTIGRAVITY_APP_DATA_DIR),
  raw_summary: z.instanceof(Uint8Array).nullable().catch(null),
  group_id: z.string().catch('')
})
type SummaryRow = z.infer<typeof SummaryRow>

const SUMMARY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS \`conversation_summaries\` (
  \`conversation_id\` text,
  \`title\` text NOT NULL DEFAULT "",
  \`preview\` text NOT NULL DEFAULT "",
  \`step_count\` integer NOT NULL DEFAULT 0,
  \`last_modified_time\` datetime NOT NULL,
  \`workspace_uris\` text NOT NULL,
  \`status\` text NOT NULL DEFAULT "",
  \`source\` text NOT NULL DEFAULT "",
  \`project_id\` text NOT NULL DEFAULT "",
  \`agent_name\` text NOT NULL DEFAULT "",
  \`parent_conversation_id\` text NOT NULL DEFAULT "",
  \`nesting_depth\` integer NOT NULL DEFAULT 0,
  \`battle_id\` text NOT NULL DEFAULT "",
  \`winning_conversation_id\` text NOT NULL DEFAULT "",
  \`not_fully_idle\` numeric NOT NULL DEFAULT false,
  \`killed\` numeric NOT NULL DEFAULT false,
  \`last_user_input_time\` datetime NOT NULL,
  \`last_user_input_step_index\` integer NOT NULL DEFAULT -1,
  \`app_data_dir\` text NOT NULL DEFAULT "",
  \`raw_summary\` blob,
  \`group_id\` text NOT NULL DEFAULT "",
  PRIMARY KEY (\`conversation_id\`)
);
CREATE INDEX IF NOT EXISTS \`idx_conversation_summaries_last_user_input_time\` ON \`conversation_summaries\`(\`last_user_input_time\`);
CREATE INDEX IF NOT EXISTS \`idx_conversation_summaries_last_modified_time\` ON \`conversation_summaries\`(\`last_modified_time\`);
`

const syncLocks = new Map<string, Promise<unknown>>()
const sweptStagingHomes = new Set<string>()

function canonicalPath(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

// Node 22.13-22.15 does not support DatabaseSync's constructor timeout option; apply busy_timeout via SQLite PRAGMA.
function openSqlite(file: string, options: { readOnly?: boolean; queryOnly?: boolean; timeoutMs?: number } = {}): sqlite.DatabaseSync {
  const db = options.readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file)
  try {
    if (options.timeoutMs !== undefined) {
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(options.timeoutMs))}`)
    }
    if (options.queryOnly) {
      db.exec('PRAGMA query_only = ON')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export const nativeAntigravityDataDir = (geminiHome = defaultGeminiHome()): string =>
  path.join(geminiHome, NATIVE_ANTIGRAVITY_APP_DATA_DIR)

export const nativeSyncManifestFile = (geminiHome = defaultGeminiHome()): string =>
  path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'native-compat-manifest.json')

const nativeSyncLockFile = (geminiHome = defaultGeminiHome()): string =>
  path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'native-compat.lock')

const nativeStagingDir = (nativeDir: string): string =>
  path.join(nativeDir, '.antumi-staging')

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

async function sweepStaleTempFilesOnce(geminiHome: string): Promise<void> {
  const homeKey = canonicalPath(geminiHome)
  if (sweptStagingHomes.has(homeKey)) return
  sweptStagingHomes.add(homeKey)
  const cutoff = Date.now() - STALE_TEMP_MS
  const dirs = [
    nativeStagingDir(nativeAntigravityDataDir(geminiHome)),
    path.join(geminiHome, AGY_CLI_APP_DATA_DIR, '.native-sync-tmp')
  ]
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.includes('.tmp')) continue
      const candidate = path.join(dir, entry.name)
      const info = await stat(candidate).catch(() => null)
      if (info && info.mtimeMs < cutoff) {
        await rm(candidate, { force: true }).catch(() => {})
      }
    }
    await rmdir(dir).catch(() => {})
  }
}

async function tryReclaimDeadLock(lockFile: string): Promise<boolean> {
  let raw: string | null = null
  try {
    raw = await readFile(lockFile, 'utf8')
  } catch {
    return false
  }
  let parsedHolder: z.infer<typeof LockPayload> | null = null
  try {
    const parsed = LockPayload.safeParse(JSON.parse(raw))
    if (parsed.success) parsedHolder = parsed.data
  } catch {
    parsedHolder = null
  }
  if (parsedHolder) {
    if (isProcessAlive(parsedHolder.pid)) return false
  } else {
    const info = await stat(lockFile).catch(() => null)
    if (!info || Date.now() - info.mtimeMs <= CORRUPT_LOCK_GRACE_MS) return false
  }

  const tombstone = `${lockFile}.reclaim.${randomUUID()}`
  const moved = await rename(lockFile, tombstone).then(() => true, () => false)
  if (!moved) return false
  try {
    const verifyRaw = await readFile(tombstone, 'utf8')
    const verify = LockPayload.safeParse(JSON.parse(verifyRaw))
    if (verify.success && isProcessAlive(verify.data.pid)) {
      await link(tombstone, lockFile).catch(() => {})
      return false
    }
    return true
  } catch {
    return true
  } finally {
    await rm(tombstone, { force: true }).catch(() => {})
  }
}

async function withCrossProcessLock<T>(geminiHome: string, task: () => Promise<T>): Promise<T> {
  const lockFile = nativeSyncLockFile(geminiHome)
  await mkdir(path.dirname(lockFile), { recursive: true, mode: 0o700 })
  const token = randomUUID()
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(lockFile, JSON.stringify({ pid: process.pid, token, at: Date.now() }), { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      const exists = error instanceof Error && 'code' in error && error.code === 'EEXIST'
      if (!exists) throw error
      if (await tryReclaimDeadLock(lockFile)) {
        attempt = -1
        continue
      }
      if (Date.now() >= deadline) throw new Error('Timed out acquiring Antigravity native sync lock')
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, 20 * (attempt + 1))))
    }
  }
  try {
    await sweepStaleTempFilesOnce(geminiHome)
    return await task()
  } finally {
    try {
      const raw = await readFile(lockFile, 'utf8')
      const holder = LockPayload.safeParse(JSON.parse(raw))
      if (holder.success && holder.data.token === token) {
        await rm(lockFile, { force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {})
      }
    } catch {
      // Lock was already released.
    }
  }
}

async function withNativeSyncLock<T>(geminiHome: string, task: () => Promise<T>): Promise<T> {
  const key = canonicalPath(geminiHome)
  const previous = syncLocks.get(key) ?? Promise.resolve()
  const tail = previous.catch(() => {}).then(() => withCrossProcessLock(geminiHome, task))
  syncLocks.set(key, tail)
  try { return await tail }
  finally { if (syncLocks.get(key) === tail) syncLocks.delete(key) }
}

async function pathExists(target: string): Promise<boolean> {
  return access(target, constants.F_OK).then(() => true, () => false)
}

type FileDigest = { state: 'ok'; hash: string } | { state: 'missing' } | { state: 'error'; error: unknown }

async function readFileDigest(target: string): Promise<FileDigest> {
  return new Promise((resolve) => {
    const hash = createHash('sha256')
    const stream = createReadStream(target)
    stream.on('data', (chunk) => { hash.update(chunk) })
    stream.on('end', () => resolve({ state: 'ok', hash: hash.digest('hex') }))
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') resolve({ state: 'missing' })
      else resolve({ state: 'error', error })
    })
  })
}

async function resolveOwnerInfo(options: {
  backend: AntigravityBackend
  home?: string
  accountId?: string | null
}): Promise<{ owner: string; legacyOwner: string; sharedManaged: boolean }> {
  const { backend, home, accountId } = options
  const legacyOwner = `${canonicalPath(effectiveGeminiHome(home))}|${backend}`
  if (backend === 'managed-acp') {
    const sourceConv = path.join(backendDataDir('managed-acp', home), 'conversations')
    const defaultConv = path.join(backendDataDir('managed-acp'), 'conversations')
    const [resolvedSource, resolvedDefault] = await Promise.all([
      realpath(sourceConv).catch(() => sourceConv),
      realpath(defaultConv).catch(() => defaultConv)
    ])
    const sharedManaged = canonicalPath(resolvedSource) === canonicalPath(resolvedDefault)
    return { owner: `managed-acp:${canonicalPath(resolvedSource)}`, legacyOwner, sharedManaged }
  }
  const acct = accountId && accountId !== 'default'
    ? accountId
    : (!home || isDefaultGeminiHome(home) ? 'default' : path.basename(home))
  return { owner: `agy-cli:account:${acct}`, legacyOwner, sharedManaged: false }
}

function sameOwner(
  existing: SyncedSession,
  info: { owner: string; legacyOwner: string; sharedManaged: boolean },
  backend: AntigravityBackend
): boolean {
  if (existing.owner === info.owner || existing.owner === info.legacyOwner) return true
  return backend === 'managed-acp' && existing.backend === 'managed-acp' && info.sharedManaged && existing.owner.endsWith('|managed-acp')
}

type FileFingerprint = { sig: string; mtimeMs: number }

async function fileFingerprint(target: string): Promise<FileFingerprint> {
  try {
    const info = await stat(target)
    return info.isFile() && info.size > 0 ? { sig: `${info.mtimeMs}:${info.size}`, mtimeMs: info.mtimeMs } : { sig: '', mtimeMs: 0 }
  } catch {
    return { sig: '', mtimeMs: 0 }
  }
}

async function dbFingerprint(dbFile: string): Promise<FileFingerprint> {
  try {
    const main = await stat(dbFile)
    if (!main.isFile() || main.size === 0) return { sig: '', mtimeMs: 0 }
    const wal = await stat(`${dbFile}-wal`).catch(() => null)
    const mtimeMs = Math.max(main.mtimeMs, wal?.mtimeMs ?? 0)
    return { sig: `${main.mtimeMs}:${main.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`, mtimeMs }
  } catch {
    return { sig: '', mtimeMs: 0 }
  }
}

async function readManifest(geminiHome: string): Promise<SyncManifest> {
  try {
    const raw = await readFile(nativeSyncManifestFile(geminiHome), 'utf8')
    const parsed = SyncManifest.safeParse(JSON.parse(raw))
    if (parsed.success) return parsed.data
  } catch {
    // Missing or unreadable manifest starts empty; existing native files remain protected by disk checks.
  }
  return { version: 3, sessions: {} }
}

// Stage files live inside <nativeDir>/.antumi-staging on the exact same volume, so hard-link creation
// atomically publishes complete files without exposing partially copied bytes at the target path.
async function placeExclusively(temporary: string, target: string): Promise<boolean> {
  try {
    await link(temporary, target)
    return true
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'EEXIST') return false
    throw error
  }
}

function isOwnedHash(existing: SyncedSession | undefined, kind: ArtifactKind, currentHash: string): boolean {
  return Boolean(existing && (existing.targetHashes?.[kind] === currentHash || existing.pendingHashes?.[kind] === currentHash))
}

function isOwnedSummaryHash(existing: SyncedSession | undefined, currentHash: string): boolean {
  return Boolean(existing && (existing.summaryHash === currentHash || existing.pendingSummaryHash === currentHash))
}

async function targetHasForeignWal(targetDb: string): Promise<boolean> {
  const [hasWal, hasShm] = await Promise.all([pathExists(`${targetDb}-wal`), pathExists(`${targetDb}-shm`)])
  return hasWal || hasShm
}

// Consolidate live WAL frames into a standalone DELETE-mode SQLite file without checkpointing or locking the running agent.
// Falls back cleanly to SQLite's read-only VACUUM INTO on Node 22.13-22.15 where node:sqlite.backup is absent.
export async function snapshotSqliteDbToTemp(
  sourceDb: string,
  temporary: string,
  options: { preferVacuum?: boolean } = {}
): Promise<void> {
  await mkdir(path.dirname(temporary), { recursive: true })
  const useBackup = !options.preferVacuum && typeof sqlite.backup === 'function'
  if (useBackup) {
    const reader = openSqlite(sourceDb, { readOnly: true, timeoutMs: 2000 })
    try {
      await sqlite.backup(reader, temporary)
    } finally {
      reader.close()
    }
    const standalone = openSqlite(temporary, { timeoutMs: 2000 })
    try {
      standalone.exec('PRAGMA journal_mode = DELETE')
    } finally {
      standalone.close()
    }
    return
  }

  const reader = openSqlite(sourceDb, { readOnly: true, timeoutMs: 2000 })
  try {
    reader.prepare('VACUUM INTO ?').run(temporary)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  } finally {
    reader.close()
  }
}

async function withExclusiveTargetDbInterlock<T>(
  targetDb: string,
  onLocked: (recheck: () => Promise<FileDigest | 'foreign-wal'>) => Promise<T>,
  onBusy: (error: unknown) => T
): Promise<T> {
  const recheck = async (): Promise<FileDigest | 'foreign-wal'> => {
    if (await targetHasForeignWal(targetDb)) return 'foreign-wal'
    return readFileDigest(targetDb)
  }

  if (process.platform !== 'win32') {
    let lockDb: sqlite.DatabaseSync | null = null
    try {
      lockDb = openSqlite(targetDb, { timeoutMs: 0 })
      lockDb.exec('BEGIN EXCLUSIVE')
    } catch (error) {
      lockDb?.close()
      return onBusy(error)
    }
    try {
      return await onLocked(recheck)
    } finally {
      try { lockDb.exec('ROLLBACK') } catch { /* Closing cleans up lock. */ }
      lockDb.close()
    }
  }

  // On Windows an open SQLite handle prevents rename/unlink on the path; probe exclusive SQLite lock first,
  // then re-verify WAL absence and SHA-256 right before single-shot filesystem replacement/unlink.
  let probeDb: sqlite.DatabaseSync | null = null
  try {
    probeDb = openSqlite(targetDb, { timeoutMs: 0 })
    probeDb.exec('BEGIN EXCLUSIVE')
    probeDb.exec('ROLLBACK')
    probeDb.close()
    probeDb = null
  } catch (error) {
    probeDb?.close()
    return onBusy(error)
  }
  return onLocked(recheck)
}

async function publishPreparedArtifact(
  temporary: string,
  nextHash: string,
  target: string,
  kind: ArtifactKind,
  existing: SyncedSession | undefined
): Promise<'published' | 'unowned'> {
  await mkdir(path.dirname(target), { recursive: true })
  if (kind === 'db' && await targetHasForeignWal(target)) return 'unowned'
  const initialDigest = await readFileDigest(target)
  if (initialDigest.state === 'error') throw initialDigest.error
  if (initialDigest.state === 'missing') {
    const created = await placeExclusively(temporary, target)
    if (created) return 'published'
    if (kind === 'db' && await targetHasForeignWal(target)) return 'unowned'
    const raced = await readFileDigest(target)
    if (raced.state === 'error') throw raced.error
    return raced.state === 'ok' && isOwnedHash(existing, kind, raced.hash) ? 'published' : 'unowned'
  }

  if (!isOwnedHash(existing, kind, initialDigest.hash)) return 'unowned'
  if (initialDigest.hash === nextHash) return 'published'

  if (kind === 'db') {
    return withExclusiveTargetDbInterlock(
      target,
      async (recheck) => {
        const verified = await recheck()
        if (verified === 'foreign-wal') return 'unowned'
        if (verified.state === 'error') throw verified.error
        if (verified.state === 'missing') {
          return (await placeExclusively(temporary, target)) ? 'published' : 'unowned'
        }
        if (!isOwnedHash(existing, 'db', verified.hash)) return 'unowned'
        if (verified.hash === nextHash) return 'published'
        await rename(temporary, target)
        return 'published'
      },
      (error) => { throw error }
    )
  }

  await rename(temporary, target)
  return 'published'
}

function metadataCwd(data: Uint8Array): string {
  let fields: ReturnType<typeof protoFields> = []
  try { fields = protoFields(data) } catch { /* Leaf string field. */ }
  for (const field of fields) {
    if (!(field.value instanceof Uint8Array)) continue
    const found = metadataCwd(field.value)
    if (found) return found
  }
  const uri = Buffer.from(data).toString('utf8').match(/file:\/\/[^\s\x00-\x1f"<>]+/)?.[0]
  if (!uri) return ''
  try { return fileURLToPath(uri) } catch { return '' }
}

function modelUsageLacksIdentity(usage: Uint8Array): boolean {
  const tokenFields = [2, 3, 4, 5, 9, 10]
  const hasTokens = tokenFields.some((field) => (protoNumber(usage, field) ?? 0) > 0)
  if (!hasTokens) return false
  const hasId = [7, 11, 12].some((field) => Boolean(protoText(usage, field).trim()))
  return !hasId
}

function dbHasUnidentifiedUsage(db: sqlite.DatabaseSync, tables: ReadonlySet<string>): boolean {
  if (tables.has('gen_metadata')) {
    const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC').iterate()
    for (const row of rows) {
      if (!(row.data instanceof Uint8Array)) continue
      let chatModel: Uint8Array | null = null
      try { chatModel = protoBytes(row.data, 1) } catch { continue }
      if (!chatModel) continue
      const primary = protoBytes(chatModel, 4)
      if (primary && modelUsageLacksIdentity(primary)) return true
      for (const retry of protoAllBytes(chatModel, 17)) {
        const retryUsage = protoBytes(retry, 2)
        if (retryUsage && modelUsageLacksIdentity(retryUsage)) return true
      }
    }
  }
  if (tables.has('steps')) {
    try {
      const cols = db.prepare('PRAGMA table_info(steps)').all()
      if (cols.some((col) => string(object(col).name) === 'metadata')) {
        const rows = db.prepare('SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC').iterate()
        for (const row of rows) {
          if (!(row.metadata instanceof Uint8Array)) continue
          const primary = protoBytes(row.metadata, 9)
          if (primary && modelUsageLacksIdentity(primary)) return true
          for (const retry of protoAllBytes(row.metadata, 28)) {
            const retryUsage = protoBytes(retry, 2)
            if (retryUsage && modelUsageLacksIdentity(retryUsage)) return true
          }
        }
      }
    } catch { /* Optional metadata column. */ }
  }
  return false
}

type InspectedDb = {
  stepCount: number
  firstPrompt: string
  firstUserAtMs: number | null
  cwd: string
  hasUnidentifiedUsage: boolean
}

async function inspectDbFile(dbFile: string, metaSourceDbFile = dbFile, checkUsageIds = false): Promise<InspectedDb | null> {
  if (!(await fileFingerprint(dbFile)).sig) return null
  let metaCwd = ''
  try {
    metaCwd = string(object(json(await readFile(metaSourceDbFile.replace(/\.db$/, '.meta'), 'utf8'))).cwd)
  } catch { /* Optional sidecar written by managed-acp. */ }

  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(dbFile, { readOnly: true, queryOnly: true, timeoutMs: 2000 })
    const tables = transcriptTables(db)
    if (!tables.has('steps')) return null
    const countRow = db.prepare('SELECT COUNT(*) AS count FROM steps').get()
    const stepCount = Number(object(countRow).count ?? 0)
    let firstPrompt = ''
    let firstUserAtMs: number | null = null
    if (stepCount > 0) {
      const rows = db.prepare('SELECT step_payload FROM steps ORDER BY idx LIMIT 20').iterate()
      for (const row of rows) {
        if (!(row.step_payload instanceof Uint8Array)) continue
        const user = protoBytes(row.step_payload, 19)
        if (!user) continue
        const text = protoText(user, 1) || protoAllBytes(user, 3).map((item) => protoText(item, 1)).join('') || protoText(user, 2)
        if (!text.trim()) continue
        firstPrompt = text.trim()
        const metadata = protoBytes(row.step_payload, 5)
        const stamp = metadata ? protoBytes(metadata, 1) : undefined
        if (stamp) firstUserAtMs = (protoNumber(stamp, 1) ?? 0) * 1000 + (protoNumber(stamp, 2) ?? 0) / 1_000_000
        break
      }
    }
    let blobCwd = metaCwd
    if (!blobCwd && tables.has('trajectory_metadata_blob')) {
      const row = db.prepare("SELECT data FROM trajectory_metadata_blob ORDER BY id = 'main' DESC LIMIT 1").get()
      if (row?.data instanceof Uint8Array) blobCwd = metadataCwd(row.data)
    }
    const hasUnidentifiedUsage = checkUsageIds ? dbHasUnidentifiedUsage(db, tables) : false
    return { stepCount, firstPrompt, firstUserAtMs, cwd: blobCwd, hasUnidentifiedUsage }
  } catch {
    return null
  } finally {
    db?.close()
  }
}

async function annotationTitle(annotationFile: string): Promise<string> {
  try {
    const raw = await readFile(annotationFile, 'utf8')
    const match = /(?:^|\n)\s*title:\s*"((?:\\.|[^"\\])*)"/.exec(raw)
    return match?.[1] ? match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim() : ''
  } catch {
    return ''
  }
}

function hashSummaryRow(row: SummaryRow): string {
  const canonical = JSON.stringify([
    row.conversation_id,
    row.title,
    row.preview,
    row.step_count,
    row.last_modified_time,
    row.workspace_uris,
    row.status,
    row.source,
    row.project_id,
    row.agent_name,
    row.parent_conversation_id,
    row.nesting_depth,
    row.battle_id,
    row.winning_conversation_id,
    Number(Boolean(row.not_fully_idle)),
    Number(Boolean(row.killed)),
    row.last_user_input_time || ZERO_TIME,
    row.last_user_input_step_index,
    row.app_data_dir || NATIVE_ANTIGRAVITY_APP_DATA_DIR,
    row.raw_summary ? Buffer.from(row.raw_summary).toString('base64') : null,
    row.group_id
  ])
  return createHash('sha256').update(canonical).digest('hex')
}

function readSummaryRowState(
  summaryDbFile: string,
  sessionId: string
): { state: 'ok'; row: SummaryRow } | { state: 'missing' } | { state: 'error'; error: unknown } {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(summaryDbFile, { readOnly: true, queryOnly: true, timeoutMs: 2000 })
    if (!transcriptTables(db).has('conversation_summaries')) return { state: 'missing' }
    const row = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
    if (!row) return { state: 'missing' }
    const parsed = SummaryRow.safeParse(row)
    return parsed.success ? { state: 'ok', row: parsed.data } : { state: 'error', error: parsed.error }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ERR_SQLITE_ERROR' && String(error).includes('unable to open database file')) {
      return { state: 'missing' }
    }
    return { state: 'error', error }
  } finally {
    db?.close()
  }
}

function readSourceSummaryRow(summaryDbFile: string, sessionId: string): SummaryRow | null {
  const result = readSummaryRowState(summaryDbFile, sessionId)
  return result.state === 'ok' ? result.row : null
}

async function nativeHasUnownedSession(nativeDir: string, sessionId: string): Promise<boolean> {
  const [hasDb, hasWal, hasShm, hasBrain, hasAnn, hasSummaryDb] = await Promise.all([
    pathExists(path.join(nativeDir, 'conversations', `${sessionId}.db`)),
    pathExists(path.join(nativeDir, 'conversations', `${sessionId}.db-wal`)),
    pathExists(path.join(nativeDir, 'conversations', `${sessionId}.db-shm`)),
    pathExists(path.join(nativeDir, 'brain', sessionId)),
    pathExists(path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)),
    pathExists(path.join(nativeDir, 'conversation_summaries.db'))
  ])
  if (hasDb || hasWal || hasShm || hasBrain || hasAnn) return true
  if (!hasSummaryDb) return false
  const summaryState = readSummaryRowState(path.join(nativeDir, 'conversation_summaries.db'), sessionId)
  return summaryState.state !== 'missing'
}

function workspaceUrisJson(existingUris: string | undefined, fallbackCwd: string): string {
  if (existingUris && existingUris.trim() !== '' && existingUris.trim() !== '[]') return existingUris
  if (!fallbackCwd) return '[]'
  try {
    return JSON.stringify([pathToFileURL(fallbackCwd).href])
  } catch {
    return '[]'
  }
}

function upsertNativeSummary(
  nativeSummaryDbFile: string,
  row: SummaryRow,
  nextHash: string,
  existing: SyncedSession | undefined
): { status: 'written'; hash: string } | { status: 'unowned' } | { status: 'failed'; error: unknown } {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(nativeSummaryDbFile, { timeoutMs: 2000 })
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec(SUMMARY_SCHEMA_SQL)
    db.exec('BEGIN IMMEDIATE')
    try {
      const currentRaw = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(row.conversation_id)
      const params = [
        row.title,
        row.preview,
        row.step_count,
        row.last_modified_time,
        row.workspace_uris,
        row.status,
        row.source,
        row.project_id,
        row.agent_name,
        row.parent_conversation_id,
        row.nesting_depth,
        row.battle_id,
        row.winning_conversation_id,
        Number(Boolean(row.not_fully_idle)),
        Number(Boolean(row.killed)),
        row.last_user_input_time || ZERO_TIME,
        row.last_user_input_step_index,
        NATIVE_ANTIGRAVITY_APP_DATA_DIR,
        row.raw_summary ?? null,
        row.group_id,
        row.conversation_id
      ] as const

      if (!currentRaw) {
        db.prepare(`
          INSERT INTO conversation_summaries (
            title, preview, step_count, last_modified_time, workspace_uris,
            status, source, project_id, agent_name, parent_conversation_id, nesting_depth,
            battle_id, winning_conversation_id, not_fully_idle, killed,
            last_user_input_time, last_user_input_step_index, app_data_dir, raw_summary, group_id,
            conversation_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(...params)
        db.exec('COMMIT')
        return { status: 'written', hash: nextHash }
      }

      const parsed = SummaryRow.safeParse(currentRaw)
      if (!parsed.success) {
        db.exec('ROLLBACK')
        return { status: 'unowned' }
      }
      const currentHash = hashSummaryRow(parsed.data)
      if (!isOwnedSummaryHash(existing, currentHash)) {
        db.exec('ROLLBACK')
        return { status: 'unowned' }
      }
      if (currentHash === nextHash) {
        db.exec('COMMIT')
        return { status: 'written', hash: nextHash }
      }
      db.prepare(`
        UPDATE conversation_summaries SET
          title = ?, preview = ?, step_count = ?, last_modified_time = ?, workspace_uris = ?,
          status = ?, source = ?, project_id = ?, agent_name = ?, parent_conversation_id = ?, nesting_depth = ?,
          battle_id = ?, winning_conversation_id = ?, not_fully_idle = ?, killed = ?,
          last_user_input_time = ?, last_user_input_step_index = ?, app_data_dir = ?, raw_summary = ?, group_id = ?
        WHERE conversation_id = ?
      `).run(...params)
      db.exec('COMMIT')
      return { status: 'written', hash: nextHash }
    } catch (txError) {
      try { db.exec('ROLLBACK') } catch { /* Already rolled back. */ }
      return { status: 'failed', error: txError }
    }
  } catch (error) {
    return { status: 'failed', error }
  } finally {
    db?.close()
  }
}

function removeOwnedSummaryRow(
  nativeSummaryDbFile: string,
  sessionId: string,
  existing: SyncedSession
): 'removed' | 'unowned' | 'failed' {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(nativeSummaryDbFile, { timeoutMs: 2000 })
    if (!transcriptTables(db).has('conversation_summaries')) return 'removed'
    db.exec('BEGIN IMMEDIATE')
    try {
      const currentRaw = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
      if (!currentRaw) {
        db.exec('COMMIT')
        return 'removed'
      }
      const parsed = SummaryRow.safeParse(currentRaw)
      if (!parsed.success || !isOwnedSummaryHash(existing, hashSummaryRow(parsed.data))) {
        db.exec('ROLLBACK')
        return 'unowned'
      }
      db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(sessionId)
      db.exec('COMMIT')
      return 'removed'
    } catch {
      try { db.exec('ROLLBACK') } catch { /* Already rolled back. */ }
      return 'failed'
    }
  } catch {
    return 'failed'
  } finally {
    db?.close()
  }
}

function extractSessionIdsFromText(text: string): string[] {
  const found: string[] = []
  const patterns = [
    /conversation:\/\/([\w-]+)/g,
    /"(?:conversationId|conversation_id|subagentSessionId)"\s*:\s*"([\w-]+)"/g
  ]
  for (const pattern of patterns) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) {
      const id = match[1]
      if (id && SAFE_SESSION_ID.test(id)) found.push(id)
    }
  }
  return found
}

async function discoverRelatedSessionIds(
  sourceDir: string,
  rootSessionId: string,
  manifest: SyncManifest,
  archivedDbMap?: ReadonlyMap<string, string>,
  maxRelatedSessions = MAX_RELATED_SESSIONS
): Promise<string[]> {
  const discovered = new Set<string>([rootSessionId])
  const expanded = new Set<string>()
  const unsyncedQueue: string[] = [rootSessionId]
  const syncedQueue: string[] = []

  const [convEntries, brainEntries] = await Promise.all([
    readdir(path.join(sourceDir, 'conversations'), { withFileTypes: true }).catch(() => []),
    readdir(path.join(sourceDir, 'brain'), { withFileTypes: true }).catch(() => [])
  ])
  const dbOnDisk = new Set<string>()
  for (const entry of convEntries) {
    if (entry.isFile() && entry.name.endsWith('.db')) dbOnDisk.add(entry.name.slice(0, -3))
  }
  const brainOnDisk = new Set<string>()
  for (const entry of brainEntries) {
    if (entry.isDirectory()) brainOnDisk.add(entry.name)
  }
  const hasArtifactsOnDisk = (id: string): boolean =>
    dbOnDisk.has(id) || brainOnDisk.has(id) || Boolean(archivedDbMap?.has(id))

  let summaryDb: sqlite.DatabaseSync | null = null
  const summaryDbPath = path.join(sourceDir, 'conversation_summaries.db')
  if (await pathExists(summaryDbPath)) {
    try {
      summaryDb = openSqlite(summaryDbPath, { readOnly: true, queryOnly: true, timeoutMs: 2000 })
      if (!transcriptTables(summaryDb).has('conversation_summaries')) {
        summaryDb.close()
        summaryDb = null
      }
    } catch {
      summaryDb?.close()
      summaryDb = null
    }
  }

  const enqueueBatch = (candidates: readonly string[]) => {
    const ordered = [...candidates].sort((a, b) => Number(Boolean(manifest.sessions[a])) - Number(Boolean(manifest.sessions[b])))
    for (const id of ordered) {
      if (!SAFE_SESSION_ID.test(id) || discovered.has(id) || !hasArtifactsOnDisk(id)) continue
      if (discovered.size >= MAX_DISCOVERED_IDS) break
      discovered.add(id)
      if (!manifest.sessions[id]) unsyncedQueue.push(id)
      else syncedQueue.push(id)
    }
  }

  try {
    while ((unsyncedQueue.length > 0 || syncedQueue.length > 0) && expanded.size < maxRelatedSessions) {
      const current = unsyncedQueue.shift() ?? syncedQueue.shift()
      if (!current || expanded.has(current)) continue
      expanded.add(current)

      const stepCandidates: string[] = []
      if (summaryDb) {
        try {
          const children = summaryDb.prepare('SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?').all(current)
          for (const child of children) stepCandidates.push(string(object(child).conversation_id))
        } catch { /* Ignore unreadable summary index. */ }
      }
      const existingCurrent = current !== rootSessionId ? manifest.sessions[current] : undefined
      if (brainOnDisk.has(current)) {
        const membersPath = path.join(sourceDir, 'brain', current, '.system_generated', 'swarm', 'members.json')
        try {
          const parsed: unknown = JSON.parse(await readFile(membersPath, 'utf8'))
          const rawMembers = object(parsed).members
          const members: readonly unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(rawMembers) ? rawMembers : []
          for (const entry of members) {
            const record = object(entry)
            const id = string(record.conversationId) || string(record.conversation_id) || string(record.sessionId) || string(record.id)
            if (id) stepCandidates.push(id)
          }
        } catch { /* Optional swarm roster. */ }
        for (const logName of ['transcript.jsonl', 'transcript_full.jsonl'] as const) {
          const logPath = path.join(sourceDir, 'brain', current, '.system_generated', 'logs', logName)
          try {
            const text = await readFile(logPath, 'utf8')
            for (const id of extractSessionIdsFromText(text)) stepCandidates.push(id)
          } catch { /* Optional transcript log. */ }
        }
      }
      const dbPath = archivedDbMap?.get(current) ?? path.join(sourceDir, 'conversations', `${current}.db`)
      const hasDb = Boolean(archivedDbMap?.has(current) || dbOnDisk.has(current))
      if (hasDb && (!existingCurrent || existingCurrent.dbSig !== (await dbFingerprint(dbPath)).sig)) {
        let stepDb: sqlite.DatabaseSync | null = null
        try {
          stepDb = openSqlite(dbPath, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
          if (transcriptTables(stepDb).has('steps')) {
            const rows = stepDb.prepare('SELECT step_payload FROM steps ORDER BY idx LIMIT 500').iterate()
            for (const row of rows) {
              if (!(row.step_payload instanceof Uint8Array)) continue
              for (const id of extractSessionIdsFromText(Buffer.from(row.step_payload).toString('utf8'))) stepCandidates.push(id)
            }
          }
        } catch { /* Optional DB step scan. */ }
        finally { stepDb?.close() }
      }
      enqueueBatch(stepCandidates)
    }
  } finally {
    summaryDb?.close()
  }

  const all = [...discovered]
  const root = all[0] ? [all[0]] : []
  const rest = all
    .slice(1)
    .sort((a, b) => Number(Boolean(manifest.sessions[a])) - Number(Boolean(manifest.sessions[b])))
    .slice(0, Math.max(0, maxRelatedSessions - root.length))
  return [...root, ...rest]
}

function targetPathsFor(nativeDir: string, sessionId: string): Record<ArtifactKind, string> {
  return {
    db: path.join(nativeDir, 'conversations', `${sessionId}.db`),
    transcript: path.join(nativeDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
    transcriptFull: path.join(nativeDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    members: path.join(nativeDir, 'brain', sessionId, '.system_generated', 'swarm', 'members.json'),
    annotation: path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)
  }
}

async function pruneEmptyBrainDirs(nativeDir: string, sessionId: string): Promise<void> {
  const dirs = [
    path.join(nativeDir, 'brain', sessionId, '.system_generated', 'logs'),
    path.join(nativeDir, 'brain', sessionId, '.system_generated', 'swarm'),
    path.join(nativeDir, 'brain', sessionId, '.system_generated'),
    path.join(nativeDir, 'brain', sessionId)
  ]
  for (const dir of dirs) {
    await rmdir(dir).catch(() => {})
  }
}

// Promote any staged pendingHashes / pendingSummaryHash that reached disk before an interrupted sync,
// so a subsequent sync with newer source content never mistakes its own published file for a foreign edit.
async function reconcilePendingSessionState(
  nativeDir: string,
  sessionId: string,
  existing: SyncedSession
): Promise<boolean> {
  let mutated = false
  const targets = targetPathsFor(nativeDir, sessionId)
  if (existing.pendingHashes) {
    const targetHashes: ArtifactHashes = { ...existing.targetHashes }
    const pendingHashes: ArtifactHashes = { ...existing.pendingHashes }
    for (const kind of ARTIFACT_KINDS) {
      const pending = pendingHashes[kind]
      if (!pending) continue
      if (kind === 'db' && await targetHasForeignWal(targets.db)) {
        delete pendingHashes.db
        mutated = true
        continue
      }
      const digest = await readFileDigest(targets[kind])
      if (digest.state === 'error') continue
      if (digest.state === 'ok' && digest.hash === pending) {
        targetHashes[kind] = pending
      }
      delete pendingHashes[kind]
      mutated = true
    }
    existing.targetHashes = targetHashes
    existing.pendingHashes = Object.keys(pendingHashes).length > 0 ? pendingHashes : undefined
  }

  if (existing.pendingSummaryHash) {
    const summaryDbPath = path.join(nativeDir, 'conversation_summaries.db')
    if (!await pathExists(summaryDbPath)) {
      delete existing.pendingSummaryHash
      mutated = true
    } else {
      const state = readSummaryRowState(summaryDbPath, sessionId)
      if (state.state === 'ok') {
        if (hashSummaryRow(state.row) === existing.pendingSummaryHash) {
          existing.summaryHash = existing.pendingSummaryHash
          existing.summaryOwned = true
        }
        delete existing.pendingSummaryHash
        mutated = true
      } else if (state.state === 'missing') {
        delete existing.pendingSummaryHash
        mutated = true
      }
    }
  }
  return mutated
}

async function removeOwnedArtifact(
  target: string,
  kind: ArtifactKind,
  existing: SyncedSession
): Promise<'removed' | 'unowned' | 'failed'> {
  if (kind === 'db' && await targetHasForeignWal(target)) {
    const digest = await readFileDigest(target)
    if (digest.state === 'missing') return 'removed'
    if (digest.state === 'ok' && !isOwnedHash(existing, 'db', digest.hash)) return 'unowned'
    // Never delete a DB while a WAL/SHM sidecar exists; retain removal state until sidecars settle or main DB diverges.
    return 'failed'
  }

  const initialDigest = await readFileDigest(target)
  if (initialDigest.state === 'missing') return 'removed'
  if (initialDigest.state === 'error') return 'failed'
  if (!isOwnedHash(existing, kind, initialDigest.hash)) return 'unowned'

  if (kind === 'db') {
    return withExclusiveTargetDbInterlock(
      target,
      async (recheck) => {
        const verified = await recheck()
        if (verified === 'foreign-wal') return 'failed'
        if (verified.state === 'missing') return 'removed'
        if (verified.state === 'error') return 'failed'
        if (!isOwnedHash(existing, 'db', verified.hash)) return 'unowned'
        try {
          await unlink(target)
          return 'removed'
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? String(error.code) : ''
          return code === 'ENOENT' ? 'removed' : 'failed'
        }
      },
      () => 'failed'
    )
  }

  try {
    await unlink(target)
    return 'removed'
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    return code === 'ENOENT' ? 'removed' : 'failed'
  }
}

async function executeSessionRemoval(
  geminiHome: string,
  nativeDir: string,
  manifest: SyncManifest,
  sessionId: string,
  existing: SyncedSession
): Promise<boolean> {
  await reconcilePendingSessionState(nativeDir, sessionId, existing)
  existing.removing = true
  await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)

  const targets = targetPathsFor(nativeDir, sessionId)
  const targetHashes: ArtifactHashes = { ...existing.targetHashes }
  const pendingHashes: ArtifactHashes = { ...existing.pendingHashes }
  let allClean = true

  for (const kind of ARTIFACT_KINDS) {
    const outcome = await removeOwnedArtifact(targets[kind], kind, existing)
    if (outcome === 'failed') {
      allClean = false
    } else {
      delete targetHashes[kind]
      delete pendingHashes[kind]
    }
  }
  await pruneEmptyBrainDirs(nativeDir, sessionId)

  const summaryDbPath = path.join(nativeDir, 'conversation_summaries.db')
  const hasSummaryOwnership = Boolean(existing.summaryHash || existing.pendingSummaryHash)
  if (hasSummaryOwnership && await pathExists(summaryDbPath)) {
    const summaryOutcome = removeOwnedSummaryRow(summaryDbPath, sessionId, existing)
    if (summaryOutcome === 'failed') {
      allClean = false
    } else {
      delete existing.summaryHash
      delete existing.pendingSummaryHash
      existing.summaryOwned = false
    }
  } else {
    delete existing.summaryHash
    delete existing.pendingSummaryHash
    existing.summaryOwned = false
  }

  if (allClean) {
    delete manifest.sessions[sessionId]
  } else {
    manifest.sessions[sessionId] = {
      ...existing,
      targetHashes,
      ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
      removing: true,
      updatedAt: Date.now()
    }
  }
  await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  return allClean
}

export type SyncHooks = {
  stageArtifact?: (kind: ArtifactKind, source: string, temporary: string) => Promise<void>
  maxRelatedSessions?: number
}

async function syncSingleSession(options: {
  geminiHome: string
  sourceDir: string
  sourceDbOverride?: string
  nativeDir: string
  manifest: SyncManifest
  sessionId: string
  ownerInfo: { owner: string; legacyOwner: string; sharedManaged: boolean }
  backend: AntigravityBackend
  fallbackCwd: string
  hooks?: SyncHooks
}): Promise<boolean> {
  const { geminiHome, sourceDir, sourceDbOverride, nativeDir, manifest, sessionId, ownerInfo, backend, fallbackCwd, hooks } = options
  if (!SAFE_SESSION_ID.test(sessionId)) return false
  const existing = manifest.sessions[sessionId]
  if (existing && !sameOwner(existing, ownerInfo, backend)) return false
  if (existing) {
    const promoted = await reconcilePendingSessionState(nativeDir, sessionId, existing)
    if (promoted) await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  }
  if (existing?.removing) {
    const cleaned = await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing)
    if (!cleaned) return false
  }
  const activeExisting = manifest.sessions[sessionId]
  if (!activeExisting && await nativeHasUnownedSession(nativeDir, sessionId)) return false

  const srcDb = sourceDbOverride ?? path.join(sourceDir, 'conversations', `${sessionId}.db`)
  const srcTranscript = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  const srcTranscriptFull = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
  const srcMembers = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'swarm', 'members.json')
  const srcAnnotation = path.join(sourceDir, 'annotations', `${sessionId}.pbtxt`)
  const sourceSummaryDb = path.join(sourceDir, 'conversation_summaries.db')

  const checkManagedUsageIds = backend === 'managed-acp' && ownerInfo.sharedManaged
  const targets = targetPathsFor(nativeDir, sessionId)
  const [rawDbFp, transcriptFp, transcriptFullFp, membersFp, annotationFp, sourceSummaryFp] = await Promise.all([
    dbFingerprint(srcDb),
    fileFingerprint(srcTranscript),
    fileFingerprint(srcTranscriptFull),
    fileFingerprint(srcMembers),
    fileFingerprint(srcAnnotation),
    dbFingerprint(sourceSummaryDb)
  ])

  if (
    activeExisting &&
    !activeExisting.removing &&
    !activeExisting.pendingHashes &&
    !activeExisting.pendingSummaryHash &&
    rawDbFp.sig === activeExisting.dbSig &&
    transcriptFp.sig === activeExisting.transcriptSig &&
    transcriptFullFp.sig === activeExisting.transcriptFullSig &&
    membersFp.sig === activeExisting.membersSig &&
    annotationFp.sig === activeExisting.annotationSig &&
    sourceSummaryFp.sig === activeExisting.sourceSummarySig
  ) {
    const ownedKinds = ARTIFACT_KINDS.filter((kind) => Boolean(activeExisting.targetHashes?.[kind]))
    const checks = await Promise.all([
      ...ownedKinds.map((kind) => pathExists(targets[kind])),
      ...(activeExisting.summaryHash ? [pathExists(path.join(nativeDir, 'conversation_summaries.db'))] : [])
    ])
    if (checks.every(Boolean)) return false
  }

  const preInspected = rawDbFp.sig ? await inspectDbFile(srcDb, srcDb, checkManagedUsageIds) : null

  const hasValidDb = Boolean(preInspected && preInspected.stepCount > 0)
  let allowDbMirror = hasValidDb && !(checkManagedUsageIds && preInspected?.hasUnidentifiedUsage)
  const hasTranscripts = Boolean(transcriptFp.sig || transcriptFullFp.sig)
  if (!hasValidDb && !hasTranscripts) return false

  const dbFp = hasValidDb ? rawDbFp : { sig: '', mtimeMs: 0 }

  const targetHashes: ArtifactHashes = { ...activeExisting?.targetHashes }
  const pendingHashes: ArtifactHashes = { ...activeExisting?.pendingHashes }
  const artifactMtimes: ArtifactMtimes = { ...activeExisting?.artifactMtimes }
  const nextSigs = {
    dbSig: activeExisting?.dbSig ?? '',
    transcriptSig: activeExisting?.transcriptSig ?? '',
    transcriptFullSig: activeExisting?.transcriptFullSig ?? '',
    membersSig: activeExisting?.membersSig ?? '',
    annotationSig: activeExisting?.annotationSig ?? ''
  }

  let stageError: unknown = null
  let retiredManagedDb = false
  const retireOwnedManagedDb = async () => {
    if (!activeExisting || (!targetHashes.db && !pendingHashes.db)) return
    const removed = await removeOwnedArtifact(targets.db, 'db', {
      ...activeExisting,
      targetHashes,
      pendingHashes
    })
    if (removed === 'failed') {
      stageError ??= new Error(`Deferred retiring unidentified managed-acp DB for ${sessionId}`)
    } else {
      delete targetHashes.db
      delete pendingHashes.db
      delete artifactMtimes.db
      nextSigs.dbSig = ''
      retiredManagedDb = true
    }
  }

  if (hasValidDb && !allowDbMirror) {
    await retireOwnedManagedDb()
  }

  const stagingDir = nativeStagingDir(nativeDir)
  const tempFilesToClean: string[] = []
  const prepared: Array<{ kind: ArtifactKind; sigKey: keyof typeof nextSigs; sig: string; mtimeMs: number; tempFile: string; hash: string }> = []
  let snapshotInspected: InspectedDb | null = preInspected

  const canRefreshTarget = async (kind: ArtifactKind): Promise<boolean> => {
    const target = targets[kind]
    if (kind === 'db' && await targetHasForeignWal(target)) return false
    const digest = await readFileDigest(target)
    if (digest.state === 'missing') return true
    if (digest.state === 'error') {
      stageError ??= digest.error
      return false
    }
    return isOwnedHash(activeExisting, kind, digest.hash)
  }

  const shouldStage = async (kind: ArtifactKind, fp: FileFingerprint, prevSig: string | undefined): Promise<boolean> => {
    if (!fp.sig) return false
    const prevMtime = artifactMtimes[kind] ?? 0
    if (prevMtime > 0 && fp.mtimeMs < prevMtime) return false
    const exists = await pathExists(targets[kind])
    if (prevSig === fp.sig && exists) return false
    return canRefreshTarget(kind)
  }

  try {
    if (allowDbMirror && await shouldStage('db', dbFp, activeExisting?.dbSig)) {
      await mkdir(stagingDir, { recursive: true, mode: 0o700 })
      const tempDb = path.join(stagingDir, `${sessionId}.db.${randomUUID()}.tmp`)
      tempFilesToClean.push(tempDb, `${tempDb}-wal`, `${tempDb}-shm`)
      try {
        if (hooks?.stageArtifact) await hooks.stageArtifact('db', srcDb, tempDb)
        else await snapshotSqliteDbToTemp(srcDb, tempDb)
        const snap = await inspectDbFile(tempDb, srcDb, checkManagedUsageIds)
        if (!snap || snap.stepCount <= 0) {
          throw new Error(`Staged SQLite snapshot for ${sessionId} failed consistency verification`)
        }
        snapshotInspected = snap
        if (checkManagedUsageIds && snap.hasUnidentifiedUsage) {
          allowDbMirror = false
          await rm(tempDb, { force: true }).catch(() => {})
          await retireOwnedManagedDb()
        } else {
          const digest = await readFileDigest(tempDb)
          if (digest.state !== 'ok') throw new Error(`Failed to hash staged SQLite snapshot for ${sessionId}`)
          prepared.push({ kind: 'db', sigKey: 'dbSig', sig: dbFp.sig, mtimeMs: dbFp.mtimeMs, tempFile: tempDb, hash: digest.hash })
        }
      } catch (error) {
        await rm(tempDb, { force: true }).catch(() => {})
        stageError ??= error
      }
    }

    const fileSpecs: ReadonlyArray<{ kind: Exclude<ArtifactKind, 'db'>; sigKey: keyof typeof nextSigs; src: string; fp: FileFingerprint; prevSig: string | undefined }> = [
      { kind: 'transcript', sigKey: 'transcriptSig', src: srcTranscript, fp: transcriptFp, prevSig: activeExisting?.transcriptSig },
      { kind: 'transcriptFull', sigKey: 'transcriptFullSig', src: srcTranscriptFull, fp: transcriptFullFp, prevSig: activeExisting?.transcriptFullSig },
      { kind: 'members', sigKey: 'membersSig', src: srcMembers, fp: membersFp, prevSig: activeExisting?.membersSig },
      { kind: 'annotation', sigKey: 'annotationSig', src: srcAnnotation, fp: annotationFp, prevSig: activeExisting?.annotationSig }
    ]

    for (const spec of fileSpecs) {
      if (!await shouldStage(spec.kind, spec.fp, spec.prevSig)) continue
      await mkdir(stagingDir, { recursive: true, mode: 0o700 })
      const tempFile = path.join(stagingDir, `${sessionId}.${spec.kind}.${randomUUID()}.tmp`)
      tempFilesToClean.push(tempFile)
      try {
        if (hooks?.stageArtifact) await hooks.stageArtifact(spec.kind, spec.src, tempFile)
        else await copyFile(spec.src, tempFile)
        const digest = await readFileDigest(tempFile)
        if (digest.state !== 'ok') throw new Error(`Failed to hash staged ${spec.kind} for ${sessionId}`)
        prepared.push({ kind: spec.kind, sigKey: spec.sigKey, sig: spec.fp.sig, mtimeMs: spec.fp.mtimeMs, tempFile, hash: digest.hash })
      } catch (error) {
        await rm(tempFile, { force: true }).catch(() => {})
        stageError ??= error
      }
    }

    let summaryHash = activeExisting?.summaryHash
    let pendingSummaryHash = activeExisting?.pendingSummaryHash
    let summarySig = activeExisting?.summarySig ?? ''
    let summaryOwned = Boolean(summaryHash)

    if (prepared.length > 0) {
      for (const item of prepared) pendingHashes[item.kind] = item.hash
      manifest.sessions[sessionId] = {
        owner: ownerInfo.owner,
        backend,
        ...nextSigs,
        summarySig,
        sourceSummarySig: sourceSummaryFp.sig,
        targetHashes,
        pendingHashes,
        artifactMtimes,
        ...(summaryHash ? { summaryHash } : {}),
        ...(pendingSummaryHash ? { pendingSummaryHash } : {}),
        ...(summaryOwned ? { summaryOwned: true } : {}),
        updatedAt: Date.now()
      }
      await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
    }

    let publishedAny = retiredManagedDb
    for (const item of prepared) {
      try {
        const outcome = await publishPreparedArtifact(item.tempFile, item.hash, targets[item.kind], item.kind, manifest.sessions[sessionId])
        if (outcome === 'published') {
          targetHashes[item.kind] = item.hash
          artifactMtimes[item.kind] = Math.max(artifactMtimes[item.kind] ?? 0, item.mtimeMs)
          delete pendingHashes[item.kind]
          nextSigs[item.sigKey] = item.sig
          publishedAny = true
        } else {
          delete pendingHashes[item.kind]
        }
      } catch (error) {
        stageError ??= error
      }
    }

    const latestMtimeMs = Math.max(dbFp.mtimeMs, transcriptFp.mtimeMs, transcriptFullFp.mtimeMs, annotationFp.mtimeMs, sourceSummaryFp.mtimeMs)
    const combinedSummarySig = `${allowDbMirror ? dbFp.sig : 'no-db'}|${transcriptFullFp.sig}|${annotationFp.sig}|${sourceSummaryFp.sig}|${snapshotInspected?.stepCount ?? 0}`
    const prevSummaryMtime = artifactMtimes.summary ?? 0
    const allowSummaryByMtime = prevSummaryMtime === 0 || latestMtimeMs >= prevSummaryMtime

    if (latestMtimeMs > 0 && allowSummaryByMtime && (publishedAny || summarySig !== combinedSummarySig)) {
      await mkdir(nativeDir, { recursive: true })
      const sourceRow = sourceSummaryFp.sig ? readSourceSummaryRow(sourceSummaryDb, sessionId) : null
      const annTitle = annotationFp.sig ? await annotationTitle(srcAnnotation) : ''
      const resolvedCwd = snapshotInspected?.cwd || fallbackCwd
      const resolvedTitle = sourceRow?.title || annTitle || (snapshotInspected?.firstPrompt ? titleOf(snapshotInspected.firstPrompt) : '')
      const resolvedPreview = sourceRow?.preview || (snapshotInspected?.firstPrompt ? titleOf(snapshotInspected.firstPrompt, 200) : resolvedTitle)
      const modifiedIso = sourceRow?.last_modified_time || new Date(latestMtimeMs).toISOString()
      const userInputIso = sourceRow?.last_user_input_time && sourceRow.last_user_input_time !== ZERO_TIME
        ? sourceRow.last_user_input_time
        : (snapshotInspected?.firstUserAtMs ? new Date(snapshotInspected.firstUserAtMs).toISOString() : modifiedIso)

      const summaryRow: SummaryRow = {
        conversation_id: sessionId,
        title: resolvedTitle,
        preview: resolvedPreview,
        step_count: Math.max(sourceRow?.step_count ?? 0, snapshotInspected?.stepCount ?? 0),
        last_modified_time: modifiedIso,
        workspace_uris: workspaceUrisJson(sourceRow?.workspace_uris, resolvedCwd),
        status: sourceRow?.status || 'CASCADE_RUN_STATUS_IDLE',
        source: sourceRow?.source ?? '',
        project_id: sourceRow?.project_id ?? '',
        agent_name: sourceRow?.agent_name ?? '',
        parent_conversation_id: sourceRow?.parent_conversation_id ?? '',
        nesting_depth: sourceRow?.nesting_depth ?? 0,
        battle_id: sourceRow?.battle_id ?? '',
        winning_conversation_id: sourceRow?.winning_conversation_id ?? '',
        not_fully_idle: 0,
        killed: sourceRow?.killed ?? 0,
        last_user_input_time: userInputIso,
        last_user_input_step_index: sourceRow?.last_user_input_step_index ?? -1,
        app_data_dir: NATIVE_ANTIGRAVITY_APP_DATA_DIR,
        raw_summary: sourceRow?.raw_summary ?? null,
        group_id: sourceRow?.group_id ?? ''
      }

      const nextSummaryHash = hashSummaryRow(summaryRow)
      pendingSummaryHash = nextSummaryHash
      manifest.sessions[sessionId] = {
        owner: ownerInfo.owner,
        backend,
        ...nextSigs,
        summarySig,
        sourceSummarySig: sourceSummaryFp.sig,
        targetHashes,
        ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
        artifactMtimes,
        ...(summaryHash ? { summaryHash } : {}),
        pendingSummaryHash,
        ...(summaryOwned ? { summaryOwned: true } : {}),
        updatedAt: Date.now()
      }
      await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)

      const summaryResult = upsertNativeSummary(
        path.join(nativeDir, 'conversation_summaries.db'),
        summaryRow,
        nextSummaryHash,
        manifest.sessions[sessionId]
      )
      if (summaryResult.status === 'written') {
        summaryHash = summaryResult.hash
        pendingSummaryHash = undefined
        summarySig = combinedSummarySig
        summaryOwned = true
        artifactMtimes.summary = Math.max(prevSummaryMtime, latestMtimeMs)
        publishedAny = true
      } else if (summaryResult.status === 'unowned') {
        pendingSummaryHash = undefined
        summaryHash = undefined
        summaryOwned = false
      } else {
        stageError ??= summaryResult.error
      }
    }

    const hasOwnedState = Boolean(
      activeExisting ||
      publishedAny ||
      Object.keys(targetHashes).length > 0 ||
      Object.keys(pendingHashes).length > 0 ||
      summaryHash ||
      pendingSummaryHash
    )
    if (hasOwnedState) {
      manifest.sessions[sessionId] = {
        owner: ownerInfo.owner,
        backend,
        ...nextSigs,
        summarySig,
        sourceSummarySig: sourceSummaryFp.sig,
        targetHashes,
        ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
        ...(Object.keys(artifactMtimes).length > 0 ? { artifactMtimes } : {}),
        ...(summaryHash ? { summaryHash } : {}),
        ...(pendingSummaryHash ? { pendingSummaryHash } : {}),
        ...(summaryOwned ? { summaryOwned: true } : {}),
        updatedAt: Date.now()
      }
      await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
    }

    if (stageError) throw stageError
    return publishedAny || (!activeExisting && hasOwnedState)
  } finally {
    await Promise.all(tempFilesToClean.map((tempFile) => rm(tempFile, { force: true }).catch(() => {})))
    await rmdir(stagingDir).catch(() => {})
  }
}

function parseArchivedDbSessionId(fileName: string): string | null {
  if (!fileName.endsWith('.db')) return null
  const prefixed = ARCHIVE_PREFIX_RE.exec(fileName)
  if (prefixed?.[1] && SAFE_SESSION_ID.test(prefixed[1])) return prefixed[1]
  const rawId = fileName.slice(0, -3)
  return SAFE_SESSION_ID.test(rawId) ? rawId : null
}

async function discoverArchivedAccountFiles(
  geminiHome: string,
  accountId: string
): Promise<{ compatDir: string; dbBySession: Map<string, string>; sessionIds: Set<string> }> {
  const archiveDir = path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'archived-conversations', accountId)
  const compatCandidate = path.join(archiveDir, '.compat')
  const compatDir = (await pathExists(compatCandidate)) ? compatCandidate : archiveDir
  const dbBySession = new Map<string, string>()
  const mtimeBySession = new Map<string, number>()
  const sessionIds = new Set<string>()

  const entries = await readdir(archiveDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue
    const sessionId = parseArchivedDbSessionId(entry.name)
    if (!sessionId) continue
    const fullPath = path.join(archiveDir, entry.name)
    const info = await stat(fullPath).catch(() => null)
    const mtimeMs = info?.mtimeMs ?? 0
    const prevMtime = mtimeBySession.get(sessionId) ?? -1
    if (mtimeMs >= prevMtime) {
      dbBySession.set(sessionId, fullPath)
      mtimeBySession.set(sessionId, mtimeMs)
    }
    sessionIds.add(sessionId)
  }

  const brainEntries = await readdir(path.join(compatDir, 'brain'), { withFileTypes: true }).catch(() => [])
  for (const entry of brainEntries) {
    if (entry.isDirectory() && SAFE_SESSION_ID.test(entry.name)) {
      sessionIds.add(entry.name)
    }
  }

  return { compatDir, dbBySession, sessionIds }
}

export async function syncAntigravitySessionToNative(options: {
  sessionId: string
  backend: AntigravityBackend
  home?: string
  accountId?: string | null
  accountRemoved?: boolean
  cwd?: string
  hooks?: SyncHooks
}): Promise<void> {
  const { sessionId, backend, home, accountId, accountRemoved = false, cwd = '', hooks } = options
  if (!SAFE_SESSION_ID.test(sessionId)) return
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)

  if (accountRemoved && accountId && backend === 'agy-cli') {
    await withNativeSyncLock(geminiHome, async () => {
      const { compatDir, dbBySession, sessionIds } = await discoverArchivedAccountFiles(geminiHome, accountId)
      if (!sessionIds.has(sessionId) && !dbBySession.has(sessionId)) return
      const manifest = await readManifest(geminiHome)
      const ownerInfo = await resolveOwnerInfo({ backend, accountId })
      const relatedIds = await discoverRelatedSessionIds(compatDir, sessionId, manifest, dbBySession, hooks?.maxRelatedSessions)
      let firstError: unknown = null
      for (const id of relatedIds) {
        try {
          await syncSingleSession({
            geminiHome,
            sourceDir: compatDir,
            sourceDbOverride: dbBySession.get(id),
            nativeDir,
            manifest,
            sessionId: id,
            ownerInfo,
            backend,
            fallbackCwd: id === sessionId ? cwd : '',
            hooks
          })
        } catch (error) {
          firstError ??= error
        }
      }
      if (firstError) throw firstError
    })
    return
  }

  const sourceDir = backendDataDir(backend, home)
  if (canonicalPath(sourceDir) === canonicalPath(nativeDir)) return

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const ownerInfo = await resolveOwnerInfo({ backend, home, accountId })
    const relatedIds = await discoverRelatedSessionIds(sourceDir, sessionId, manifest, undefined, hooks?.maxRelatedSessions)
    let firstError: unknown = null
    for (const id of relatedIds) {
      try {
        await syncSingleSession({
          geminiHome,
          sourceDir,
          nativeDir,
          manifest,
          sessionId: id,
          ownerInfo,
          backend,
          fallbackCwd: id === sessionId ? cwd : '',
          hooks
        })
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError) throw firstError
  })
}

export async function reconcilePendingAntigravitySync(): Promise<void> {
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    let firstError: unknown = null

    for (const [sessionId, existing] of Object.entries(manifest.sessions)) {
      if (!existing.removing) continue
      try {
        await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing)
      } catch (error) {
        firstError ??= error
      }
    }

    const archiveRoot = path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'archived-conversations')
    const accountDirs = await readdir(archiveRoot, { withFileTypes: true }).catch(() => [])
    for (const accountEntry of accountDirs) {
      if (!accountEntry.isDirectory() || accountEntry.name.startsWith('.')) continue
      const accountId = accountEntry.name
      const { compatDir, dbBySession, sessionIds } = await discoverArchivedAccountFiles(geminiHome, accountId)
      if (sessionIds.size === 0) continue
      const ownerInfo = await resolveOwnerInfo({ backend: 'agy-cli', accountId })
      for (const sessionId of sessionIds) {
        try {
          await syncSingleSession({
            geminiHome,
            sourceDir: compatDir,
            sourceDbOverride: dbBySession.get(sessionId),
            nativeDir,
            manifest,
            sessionId,
            ownerInfo,
            backend: 'agy-cli',
            fallbackCwd: ''
          })
        } catch (error) {
          firstError ??= error
        }
      }
    }

    if (firstError) throw firstError
  })
}

export async function removeSyncedAntigravitySession(
  sessionId: string,
  backend: AntigravityBackend,
  home?: string,
  accountId?: string | null
): Promise<void> {
  if (!SAFE_SESSION_ID.test(sessionId)) return
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const existing = manifest.sessions[sessionId]
    if (!existing) return
    const ownerInfo = await resolveOwnerInfo({ backend, home, accountId })
    if (!sameOwner(existing, ownerInfo, backend)) return
    const cleaned = await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing)
    if (!cleaned) throw new Error(`Deferred native cleanup for Antigravity session ${sessionId}`)
  })
}

export async function syncAntigravityAccountSessions(home: string): Promise<void> {
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    let firstError: unknown = null
    for (const backend of ['agy-cli', 'managed-acp'] as const) {
      const sourceDir = backendDataDir(backend, home)
      if (canonicalPath(sourceDir) === canonicalPath(nativeDir)) continue
      const ownerInfo = await resolveOwnerInfo({ backend, home })
      const candidateIds = new Set<string>()
      if (backend === 'agy-cli' || !ownerInfo.sharedManaged) {
        const entries = await readdir(path.join(sourceDir, 'conversations'), { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
          if (entry.isFile() && entry.name.endsWith('.db')) {
            const id = entry.name.slice(0, -3)
            if (SAFE_SESSION_ID.test(id)) candidateIds.add(id)
          }
        }
      }
      const brainEntries = await readdir(path.join(sourceDir, 'brain'), { withFileTypes: true }).catch(() => [])
      for (const entry of brainEntries) {
        if (entry.isDirectory() && SAFE_SESSION_ID.test(entry.name)) candidateIds.add(entry.name)
      }
      for (const sessionId of candidateIds) {
        try {
          await syncSingleSession({ geminiHome, sourceDir, nativeDir, manifest, sessionId, ownerInfo, backend, fallbackCwd: '' })
        } catch (error) {
          firstError ??= error
        }
      }
    }
    if (firstError) throw firstError
  })
}
