import { createHash, randomUUID } from 'node:crypto'
import { access, constants, copyFile, link, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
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
const MAX_RELATED_SESSIONS = 2_048
const LOCK_STALE_MS = 60_000
const LOCK_TIMEOUT_MS = 10_000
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

const SyncedSession = z.object({
  owner: z.string(),
  backend: AntigravityBackend,
  dbSig: z.string().default(''),
  transcriptSig: z.string().default(''),
  transcriptFullSig: z.string().default(''),
  annotationSig: z.string().default(''),
  membersSig: z.string().default(''),
  summarySig: z.string().default(''),
  targetHashes: ArtifactHashes.optional(),
  pendingHashes: ArtifactHashes.optional(),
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

function canonicalPath(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export const nativeAntigravityDataDir = (geminiHome = defaultGeminiHome()): string =>
  path.join(geminiHome, NATIVE_ANTIGRAVITY_APP_DATA_DIR)

export const nativeSyncManifestFile = (geminiHome = defaultGeminiHome()): string =>
  path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'native-compat-manifest.json')

const nativeSyncLockFile = (geminiHome = defaultGeminiHome()): string =>
  path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'native-compat.lock')

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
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
      try {
        const raw = await readFile(lockFile, 'utf8')
        const holder = LockPayload.safeParse(JSON.parse(raw))
        const stale = !holder.success || Date.now() - holder.data.at > LOCK_STALE_MS || !isProcessAlive(holder.data.pid)
        if (stale) {
          await rm(lockFile, { force: true }).catch(() => {})
          continue
        }
      } catch {
        // Lock was just released or is still being written.
      }
      if (Date.now() >= deadline) throw new Error('Timed out acquiring Antigravity native sync lock')
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, 20 * (attempt + 1))))
    }
  }
  try {
    return await task()
  } finally {
    try {
      const raw = await readFile(lockFile, 'utf8')
      const holder = LockPayload.safeParse(JSON.parse(raw))
      if (!holder.success || holder.data.token === token) {
        await rm(lockFile, { force: true }).catch(() => {})
      }
    } catch {
      // Already cleaned up.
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

async function sha256File(target: string): Promise<string | null> {
  try {
    const bytes = await readFile(target)
    return createHash('sha256').update(bytes).digest('hex')
  } catch {
    return null
  }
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
  // Migrate legacy per-home owner keys on shared managed-acp conversations so account switches continue syncing.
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
  return { version: 2, sessions: {} }
}

async function renameAtomic(temporary: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, target)
      return
    } catch (error) {
      const busy = error instanceof Error && 'code' in error && (error.code === 'EPERM' || error.code === 'EBUSY')
      if (process.platform !== 'win32' || attempt >= 2 || !busy) throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
}

async function placeExclusively(temporary: string, target: string): Promise<boolean> {
  try {
    await link(temporary, target)
    return true
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'EEXIST') return false
    if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS' || code === 'EACCES') {
      try {
        await copyFile(temporary, target, constants.COPYFILE_EXCL)
        return true
      } catch (copyError) {
        const copyCode = copyError instanceof Error && 'code' in copyError ? String(copyError.code) : ''
        if (copyCode === 'EEXIST') return false
        throw copyError
      }
    }
    throw error
  }
}

function isOwnedHash(existing: SyncedSession | undefined, kind: ArtifactKind, currentHash: string): boolean {
  return Boolean(existing && (existing.targetHashes?.[kind] === currentHash || existing.pendingHashes?.[kind] === currentHash))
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
    const reader = new DatabaseSync(sourceDb, { readOnly: true, timeout: 2000 })
    try {
      await sqlite.backup(reader, temporary)
    } finally {
      reader.close()
    }
    const standalone = new DatabaseSync(temporary, { timeout: 2000 })
    try {
      standalone.exec('PRAGMA journal_mode = DELETE')
    } finally {
      standalone.close()
    }
    return
  }

  // Fallback for Node 22.13-22.15 where node:sqlite.backup is not yet exported.
  let reader: sqlite.DatabaseSync | null = null
  try {
    reader = new DatabaseSync(sourceDb, { readOnly: true, timeout: 2000 })
    reader.prepare('VACUUM INTO ?').run(temporary)
    return
  } catch {
    await rm(temporary, { force: true }).catch(() => {})
  } finally {
    reader?.close()
  }

  const copyBase = `${temporary}.copy`
  try {
    await copyFile(sourceDb, copyBase)
    if (await pathExists(`${sourceDb}-wal`)) await copyFile(`${sourceDb}-wal`, `${copyBase}-wal`)
    const copied = new DatabaseSync(copyBase, { timeout: 2000 })
    try {
      copied.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;')
    } finally {
      copied.close()
    }
    await renameAtomic(copyBase, temporary)
  } finally {
    await Promise.all(['', '-wal', '-shm'].map((suffix) => rm(`${copyBase}${suffix}`, { force: true }).catch(() => {})))
  }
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
  const currentHash = await sha256File(target)
  if (currentHash === null) {
    const created = await placeExclusively(temporary, target)
    if (created) return 'published'
    const racedHash = await sha256File(target)
    return racedHash !== null && isOwnedHash(existing, kind, racedHash) ? 'published' : 'unowned'
  }
  if (!isOwnedHash(existing, kind, currentHash)) return 'unowned'
  if (currentHash === nextHash) return 'published'
  if (kind === 'db' && await targetHasForeignWal(target)) return 'unowned'
  await renameAtomic(temporary, target)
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
    db = new DatabaseSync(dbFile, { readOnly: true, timeout: 2000 })
    db.exec('PRAGMA query_only = ON')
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

function readSourceSummaryRow(summaryDbFile: string, sessionId: string): SummaryRow | null {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = new DatabaseSync(summaryDbFile, { readOnly: true, timeout: 2000 })
    db.exec('PRAGMA query_only = ON')
    if (!transcriptTables(db).has('conversation_summaries')) return null
    const row = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
    if (!row) return null
    const parsed = SummaryRow.safeParse(row)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  } finally {
    db?.close()
  }
}

function nativeSummaryHasRow(summaryDbFile: string, sessionId: string): boolean {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = new DatabaseSync(summaryDbFile, { readOnly: true, timeout: 2000 })
    db.exec('PRAGMA query_only = ON')
    if (!transcriptTables(db).has('conversation_summaries')) return false
    return Boolean(db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ? LIMIT 1').get(sessionId))
  } catch {
    return false
  } finally {
    db?.close()
  }
}

async function nativeHasUnownedSession(nativeDir: string, sessionId: string): Promise<boolean> {
  const [hasDb, hasWal, hasBrain, hasAnn, hasSummaryDb] = await Promise.all([
    pathExists(path.join(nativeDir, 'conversations', `${sessionId}.db`)),
    pathExists(path.join(nativeDir, 'conversations', `${sessionId}.db-wal`)),
    pathExists(path.join(nativeDir, 'brain', sessionId)),
    pathExists(path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)),
    pathExists(path.join(nativeDir, 'conversation_summaries.db'))
  ])
  if (hasDb || hasWal || hasBrain || hasAnn) return true
  return hasSummaryDb && nativeSummaryHasRow(path.join(nativeDir, 'conversation_summaries.db'), sessionId)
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

function upsertNativeSummary(nativeSummaryDbFile: string, row: SummaryRow, allowExistingOverwrite: boolean): boolean {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = new DatabaseSync(nativeSummaryDbFile, { timeout: 2000 })
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;')
    db.exec(SUMMARY_SCHEMA_SQL)
    if (!allowExistingOverwrite) {
      const existing = db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ? LIMIT 1').get(row.conversation_id)
      if (existing) return false
    }
    db.prepare(`
      INSERT OR REPLACE INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, source, project_id, agent_name, parent_conversation_id, nesting_depth,
        battle_id, winning_conversation_id, not_fully_idle, killed,
        last_user_input_time, last_user_input_step_index, app_data_dir, raw_summary, group_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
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
      NATIVE_ANTIGRAVITY_APP_DATA_DIR,
      row.raw_summary ?? null,
      row.group_id
    )
    return true
  } catch {
    return false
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

async function discoverRelatedSessionIds(sourceDir: string, rootSessionId: string, manifest: SyncManifest): Promise<string[]> {
  const queue = [rootSessionId]
  const visited = new Set<string>([rootSessionId])
  let summaryDb: sqlite.DatabaseSync | null = null
  const summaryDbPath = path.join(sourceDir, 'conversation_summaries.db')
  if (await pathExists(summaryDbPath)) {
    try {
      summaryDb = new DatabaseSync(summaryDbPath, { readOnly: true, timeout: 2000 })
      summaryDb.exec('PRAGMA query_only = ON')
      if (!transcriptTables(summaryDb).has('conversation_summaries')) {
        summaryDb.close()
        summaryDb = null
      }
    } catch {
      summaryDb?.close()
      summaryDb = null
    }
  }

  const enqueue = (id: string) => {
    if (SAFE_SESSION_ID.test(id) && !visited.has(id) && visited.size < MAX_RELATED_SESSIONS) {
      visited.add(id)
      queue.push(id)
    }
  }

  try {
    while (queue.length > 0 && visited.size < MAX_RELATED_SESSIONS) {
      const current = queue.shift()!
      if (summaryDb) {
        try {
          const children = summaryDb.prepare('SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?').all(current)
          for (const child of children) enqueue(string(object(child).conversation_id))
        } catch { /* Ignore unreadable summary index. */ }
      }
      const membersPath = path.join(sourceDir, 'brain', current, '.system_generated', 'swarm', 'members.json')
      try {
        const parsed: unknown = JSON.parse(await readFile(membersPath, 'utf8'))
        const rawMembers = object(parsed).members
        const members: readonly unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(rawMembers) ? rawMembers : []
        for (const entry of members) {
          const record = object(entry)
          const id = string(record.conversationId) || string(record.conversation_id) || string(record.sessionId) || string(record.id)
          if (id) enqueue(id)
        }
      } catch { /* Optional swarm roster. */ }
      for (const logName of ['transcript.jsonl', 'transcript_full.jsonl'] as const) {
        const logPath = path.join(sourceDir, 'brain', current, '.system_generated', 'logs', logName)
        try {
          const text = await readFile(logPath, 'utf8')
          for (const id of extractSessionIdsFromText(text)) enqueue(id)
        } catch { /* Optional transcript log. */ }
      }
      const dbPath = path.join(sourceDir, 'conversations', `${current}.db`)
      if (await pathExists(dbPath)) {
        let stepDb: sqlite.DatabaseSync | null = null
        try {
          stepDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
          stepDb.exec('PRAGMA query_only = ON')
          if (transcriptTables(stepDb).has('steps')) {
            const rows = stepDb.prepare('SELECT step_payload FROM steps ORDER BY idx').iterate()
            for (const row of rows) {
              if (!(row.step_payload instanceof Uint8Array)) continue
              for (const id of extractSessionIdsFromText(Buffer.from(row.step_payload).toString('utf8'))) enqueue(id)
            }
          }
        } catch { /* Optional DB step scan. */ }
        finally { stepDb?.close() }
      }
    }
  } finally {
    summaryDb?.close()
  }

  const all = [...visited]
  const root = all[0] ? [all[0]] : []
  const rest = all.slice(1).sort((a, b) => Number(Boolean(manifest.sessions[a])) - Number(Boolean(manifest.sessions[b])))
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

async function removeOwnedArtifact(
  target: string,
  kind: ArtifactKind,
  existing: SyncedSession
): Promise<'removed' | 'unowned' | 'failed'> {
  if (!await pathExists(target)) return 'removed'
  if (kind === 'db' && await targetHasForeignWal(target)) return 'unowned'
  const currentHash = await sha256File(target)
  if (currentHash === null) return 'removed'
  if (!isOwnedHash(existing, kind, currentHash)) return 'unowned'
  try {
    await rm(target, { maxRetries: 5, retryDelay: 200 })
  } catch {
    return (await pathExists(target)) ? 'failed' : 'removed'
  }
  return (await pathExists(target)) ? 'failed' : 'removed'
}

async function executeSessionRemoval(
  geminiHome: string,
  nativeDir: string,
  manifest: SyncManifest,
  sessionId: string,
  existing: SyncedSession
): Promise<boolean> {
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
  if (existing.summaryOwned && await pathExists(summaryDbPath)) {
    let db: sqlite.DatabaseSync | null = null
    try {
      db = new DatabaseSync(summaryDbPath, { timeout: 2000 })
      db.exec('PRAGMA busy_timeout = 2000;')
      if (transcriptTables(db).has('conversation_summaries')) {
        db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(sessionId)
      }
      existing.summaryOwned = false
    } catch {
      if (nativeSummaryHasRow(summaryDbPath, sessionId)) allClean = false
      else existing.summaryOwned = false
    } finally {
      db?.close()
    }
  } else {
    existing.summaryOwned = false
  }

  if (allClean) {
    delete manifest.sessions[sessionId]
  } else {
    manifest.sessions[sessionId] = {
      ...existing,
      targetHashes,
      pendingHashes,
      removing: true,
      updatedAt: Date.now()
    }
  }
  await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  return allClean
}

export type SyncHooks = {
  stageArtifact?: (kind: ArtifactKind, source: string, temporary: string) => Promise<void>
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
  const [preInspected, transcriptFp, transcriptFullFp, membersFp, annotationFp, sourceSummaryFp] = await Promise.all([
    inspectDbFile(srcDb, srcDb, checkManagedUsageIds),
    fileFingerprint(srcTranscript),
    fileFingerprint(srcTranscriptFull),
    fileFingerprint(srcMembers),
    fileFingerprint(srcAnnotation),
    dbFingerprint(sourceSummaryDb)
  ])

  const hasValidDb = Boolean(preInspected && preInspected.stepCount > 0)
  const allowDbMirror = hasValidDb && !(checkManagedUsageIds && preInspected?.hasUnidentifiedUsage)
  const hasTranscripts = Boolean(transcriptFp.sig || transcriptFullFp.sig)
  if (!hasValidDb && !hasTranscripts) return false

  const dbFp = hasValidDb ? await dbFingerprint(srcDb) : { sig: '', mtimeMs: 0 }
  const targets = targetPathsFor(nativeDir, sessionId)

  const targetHashes: ArtifactHashes = { ...activeExisting?.targetHashes }
  const pendingHashes: ArtifactHashes = { ...activeExisting?.pendingHashes }
  const nextSigs = {
    dbSig: activeExisting?.dbSig ?? '',
    transcriptSig: activeExisting?.transcriptSig ?? '',
    transcriptFullSig: activeExisting?.transcriptFullSig ?? '',
    membersSig: activeExisting?.membersSig ?? '',
    annotationSig: activeExisting?.annotationSig ?? ''
  }

  // If a shared managed-acp DB gained usage rows without deduplication IDs, retire our owned DB copy so ccusage reads antigravity-acp once.
  let retiredManagedDb = false
  if (hasValidDb && !allowDbMirror && activeExisting && (targetHashes.db || pendingHashes.db)) {
    const removed = await removeOwnedArtifact(targets.db, 'db', activeExisting)
    if (removed !== 'failed') {
      delete targetHashes.db
      delete pendingHashes.db
      nextSigs.dbSig = ''
      retiredManagedDb = true
    }
  }

  const stagingDir = path.join(geminiHome, AGY_CLI_APP_DATA_DIR, '.native-sync-tmp')
  const prepared: Array<{ kind: ArtifactKind; sigKey: keyof typeof nextSigs; sig: string; tempFile: string; hash: string }> = []
  let snapshotInspected: InspectedDb | null = preInspected

  const canRefreshTarget = async (kind: ArtifactKind): Promise<boolean> => {
    const target = targets[kind]
    if (kind === 'db' && await targetHasForeignWal(target)) return false
    const currentHash = await sha256File(target)
    return currentHash === null || isOwnedHash(activeExisting, kind, currentHash)
  }

  const shouldStage = async (kind: ArtifactKind, sig: string, prevSig: string | undefined): Promise<boolean> => {
    if (!sig) return false
    const exists = await pathExists(targets[kind])
    if (prevSig === sig && exists) return false
    return canRefreshTarget(kind)
  }

  let stageError: unknown = null
  try {
    if (allowDbMirror && await shouldStage('db', dbFp.sig, activeExisting?.dbSig)) {
      await mkdir(stagingDir, { recursive: true, mode: 0o700 })
      const tempDb = path.join(stagingDir, `${sessionId}.db.${randomUUID()}.tmp`)
      if (hooks?.stageArtifact) await hooks.stageArtifact('db', srcDb, tempDb)
      else await snapshotSqliteDbToTemp(srcDb, tempDb)
      const hash = await sha256File(tempDb)
      if (!hash) throw new Error(`Failed to hash staged SQLite snapshot for ${sessionId}`)
      snapshotInspected = (await inspectDbFile(tempDb, srcDb, false)) ?? preInspected
      prepared.push({ kind: 'db', sigKey: 'dbSig', sig: dbFp.sig, tempFile: tempDb, hash })
    }

    const fileSpecs: ReadonlyArray<{ kind: Exclude<ArtifactKind, 'db'>; sigKey: keyof typeof nextSigs; src: string; fp: FileFingerprint; prevSig: string | undefined }> = [
      { kind: 'transcript', sigKey: 'transcriptSig', src: srcTranscript, fp: transcriptFp, prevSig: activeExisting?.transcriptSig },
      { kind: 'transcriptFull', sigKey: 'transcriptFullSig', src: srcTranscriptFull, fp: transcriptFullFp, prevSig: activeExisting?.transcriptFullSig },
      { kind: 'members', sigKey: 'membersSig', src: srcMembers, fp: membersFp, prevSig: activeExisting?.membersSig },
      { kind: 'annotation', sigKey: 'annotationSig', src: srcAnnotation, fp: annotationFp, prevSig: activeExisting?.annotationSig }
    ]

    for (const spec of fileSpecs) {
      if (!await shouldStage(spec.kind, spec.fp.sig, spec.prevSig)) continue
      await mkdir(stagingDir, { recursive: true, mode: 0o700 })
      const tempFile = path.join(stagingDir, `${sessionId}.${spec.kind}.${randomUUID()}.tmp`)
      try {
        if (hooks?.stageArtifact) await hooks.stageArtifact(spec.kind, spec.src, tempFile)
        else await copyFile(spec.src, tempFile)
        const hash = await sha256File(tempFile)
        if (!hash) throw new Error(`Failed to hash staged ${spec.kind} for ${sessionId}`)
        prepared.push({ kind: spec.kind, sigKey: spec.sigKey, sig: spec.fp.sig, tempFile, hash })
      } catch (error) {
        await rm(tempFile, { force: true }).catch(() => {})
        stageError ??= error
      }
    }

    if (prepared.length > 0) {
      for (const item of prepared) pendingHashes[item.kind] = item.hash
      manifest.sessions[sessionId] = {
        owner: ownerInfo.owner,
        backend,
        ...nextSigs,
        summarySig: activeExisting?.summarySig ?? '',
        targetHashes,
        pendingHashes,
        summaryOwned: activeExisting?.summaryOwned,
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
    let summarySig = activeExisting?.summarySig ?? ''
    let summaryOwned = Boolean(activeExisting?.summaryOwned)

    if (latestMtimeMs > 0 && (publishedAny || summarySig !== combinedSummarySig)) {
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

      if (upsertNativeSummary(path.join(nativeDir, 'conversation_summaries.db'), summaryRow, summaryOwned)) {
        summarySig = combinedSummarySig
        summaryOwned = true
        publishedAny = true
      }
    }

    const hasOwnedState = Boolean(activeExisting || publishedAny || Object.keys(targetHashes).length > 0 || summaryOwned)
    if (hasOwnedState) {
      manifest.sessions[sessionId] = {
        owner: ownerInfo.owner,
        backend,
        ...nextSigs,
        summarySig,
        targetHashes,
        ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
        ...(summaryOwned ? { summaryOwned: true } : {}),
        updatedAt: Date.now()
      }
      await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
    }

    if (stageError) throw stageError
    return publishedAny || (!activeExisting && hasOwnedState)
  } finally {
    await Promise.all(prepared.flatMap((item) => [
      rm(item.tempFile, { force: true }).catch(() => {}),
      ...(item.kind === 'db' ? ['-wal', '-shm'].map((suffix) => rm(`${item.tempFile}${suffix}`, { force: true }).catch(() => {})) : [])
    ]))
  }
}

async function findArchivedAccountDb(geminiHome: string, accountId: string, sessionId: string): Promise<string | null> {
  const archiveDir = path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'archived-conversations', accountId)
  const entries = await readdir(archiveDir, { withFileTypes: true }).catch(() => [])
  const exact = `${sessionId}.db`
  const suffixed = `-${sessionId}.db`
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (entry.name === exact || entry.name.endsWith(suffixed)) {
      return path.join(archiveDir, entry.name)
    }
  }
  return null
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
      const archivedDb = await findArchivedAccountDb(geminiHome, accountId, sessionId)
      if (!archivedDb) return
      const manifest = await readManifest(geminiHome)
      const ownerInfo = await resolveOwnerInfo({ backend, accountId })
      await syncSingleSession({
        geminiHome,
        sourceDir: path.dirname(archivedDb),
        sourceDbOverride: archivedDb,
        nativeDir,
        manifest,
        sessionId,
        ownerInfo,
        backend,
        fallbackCwd: cwd,
        hooks
      })
    })
    return
  }

  const sourceDir = backendDataDir(backend, home)
  if (canonicalPath(sourceDir) === canonicalPath(nativeDir)) return

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const ownerInfo = await resolveOwnerInfo({ backend, home, accountId })
    const relatedIds = await discoverRelatedSessionIds(sourceDir, sessionId, manifest)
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
      if (backend === 'managed-acp' && ownerInfo.sharedManaged) {
        const brainEntries = await readdir(path.join(sourceDir, 'brain'), { withFileTypes: true }).catch(() => [])
        for (const entry of brainEntries) {
          if (!entry.isDirectory() || !SAFE_SESSION_ID.test(entry.name)) continue
          try {
            await syncSingleSession({ geminiHome, sourceDir, nativeDir, manifest, sessionId: entry.name, ownerInfo, backend, fallbackCwd: '' })
          } catch (error) {
            firstError ??= error
          }
        }
        continue
      }
      const entries = await readdir(path.join(sourceDir, 'conversations'), { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.db')) continue
        const sessionId = entry.name.slice(0, -3)
        if (!SAFE_SESSION_ID.test(sessionId)) continue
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
