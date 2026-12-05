import { randomUUID } from 'node:crypto'
import { access, constants, copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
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
  writePrivateJsonAtomic
} from './antigravity-backend'

export const NATIVE_ANTIGRAVITY_APP_DATA_DIR = 'antigravity'

const SAFE_SESSION_ID = /^[\w-]+$/
const MAX_RELATED_SESSIONS = 64
const ZERO_TIME = '0001-01-01 00:00:00+00:00'

const SyncedSession = z.object({
  owner: z.string(),
  backend: AntigravityBackend,
  dbSig: z.string().default(''),
  transcriptSig: z.string().default(''),
  transcriptFullSig: z.string().default(''),
  annotationSig: z.string().default(''),
  membersSig: z.string().default(''),
  summarySig: z.string().default(''),
  updatedAt: z.number()
})
type SyncedSession = z.infer<typeof SyncedSession>

const SyncManifest = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), SyncedSession)
})
type SyncManifest = z.infer<typeof SyncManifest>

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

function ownerKey(backend: AntigravityBackend, home?: string): string {
  return `${canonicalPath(effectiveGeminiHome(home))}|${backend}`
}

async function withNativeSyncLock<T>(geminiHome: string, task: () => Promise<T>): Promise<T> {
  const key = canonicalPath(geminiHome)
  const previous = syncLocks.get(key) ?? Promise.resolve()
  const tail = previous.catch(() => {}).then(task)
  syncLocks.set(key, tail)
  try { return await tail }
  finally { if (syncLocks.get(key) === tail) syncLocks.delete(key) }
}

async function pathExists(target: string): Promise<boolean> {
  return access(target, constants.F_OK).then(() => true, () => false)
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
  return { version: 1, sessions: {} }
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

async function copyFileAtomic(source: string, target: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true })
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    await copyFile(source, temporary)
    await renameAtomic(temporary, target)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

// Consolidate live WAL frames through SQLite's online backup API without checkpointing or locking the running agent.
async function snapshotSqliteDb(sourceDb: string, targetDb: string): Promise<void> {
  await mkdir(path.dirname(targetDb), { recursive: true })
  const temporary = `${targetDb}.${randomUUID()}.tmp`
  try {
    const reader = new DatabaseSync(sourceDb, { readOnly: true, timeout: 2000 })
    try {
      await backup(reader, temporary)
    } finally {
      reader.close()
    }
    const standalone = new DatabaseSync(temporary, { timeout: 2000 })
    try {
      standalone.exec('PRAGMA journal_mode = DELETE')
    } finally {
      standalone.close()
    }
    await renameAtomic(temporary, targetDb)
    await Promise.all(['-wal', '-shm'].map((suffix) => rm(targetDb + suffix, { force: true }).catch(() => {})))
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
    await Promise.all(['-wal', '-shm'].map((suffix) => rm(temporary + suffix, { force: true }).catch(() => {})))
  }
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

type InspectedDb = {
  stepCount: number
  firstPrompt: string
  firstUserAtMs: number | null
  cwd: string
}

async function inspectSourceDb(dbFile: string): Promise<InspectedDb | null> {
  if (!(await fileFingerprint(dbFile)).sig) return null
  let metaCwd = ''
  try {
    metaCwd = string(object(json(await readFile(dbFile.replace(/\.db$/, '.meta'), 'utf8'))).cwd)
  } catch { /* Optional sidecar written by managed-acp. */ }

  let db: DatabaseSync | null = null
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
    return { stepCount, firstPrompt, firstUserAtMs, cwd: blobCwd }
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
  let db: DatabaseSync | null = null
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
  let db: DatabaseSync | null = null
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
  const [hasDb, hasBrain, hasAnn, hasSummaryDb] = await Promise.all([
    pathExists(path.join(nativeDir, 'conversations', `${sessionId}.db`)),
    pathExists(path.join(nativeDir, 'brain', sessionId)),
    pathExists(path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)),
    pathExists(path.join(nativeDir, 'conversation_summaries.db'))
  ])
  if (hasDb || hasBrain || hasAnn) return true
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
  let db: DatabaseSync | null = null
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

async function discoverRelatedSessionIds(sourceDir: string, rootSessionId: string): Promise<string[]> {
  const queue = [rootSessionId]
  const visited = new Set<string>([rootSessionId])
  let summaryDb: DatabaseSync | null = null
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
  try {
    while (queue.length > 0 && visited.size < MAX_RELATED_SESSIONS) {
      const current = queue.shift()!
      if (summaryDb) {
        try {
          const children = summaryDb.prepare('SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?').all(current)
          for (const child of children) {
            const id = string(object(child).conversation_id)
            if (SAFE_SESSION_ID.test(id) && !visited.has(id) && visited.size < MAX_RELATED_SESSIONS) {
              visited.add(id)
              queue.push(id)
            }
          }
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
          if (SAFE_SESSION_ID.test(id) && !visited.has(id) && visited.size < MAX_RELATED_SESSIONS) {
            visited.add(id)
            queue.push(id)
          }
        }
      } catch { /* Optional swarm roster. */ }
    }
  } finally {
    summaryDb?.close()
  }
  return [...visited]
}

async function syncSingleSession(
  sourceDir: string,
  nativeDir: string,
  manifest: SyncManifest,
  sessionId: string,
  owner: string,
  backend: AntigravityBackend,
  fallbackCwd: string
): Promise<boolean> {
  if (!SAFE_SESSION_ID.test(sessionId)) return false
  const existing = manifest.sessions[sessionId]
  if (existing && existing.owner !== owner) return false
  if (!existing && await nativeHasUnownedSession(nativeDir, sessionId)) return false

  const srcDb = path.join(sourceDir, 'conversations', `${sessionId}.db`)
  const srcTranscript = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  const srcTranscriptFull = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
  const srcMembers = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'swarm', 'members.json')
  const srcAnnotation = path.join(sourceDir, 'annotations', `${sessionId}.pbtxt`)

  const [inspected, transcriptFp, transcriptFullFp, membersFp, annotationFp] = await Promise.all([
    inspectSourceDb(srcDb),
    fileFingerprint(srcTranscript),
    fileFingerprint(srcTranscriptFull),
    fileFingerprint(srcMembers),
    fileFingerprint(srcAnnotation)
  ])

  const hasValidDb = Boolean(inspected && inspected.stepCount > 0)
  const hasTranscripts = Boolean(transcriptFp.sig || transcriptFullFp.sig)
  if (!hasValidDb && !hasTranscripts) return false

  const dbFp = hasValidDb ? await dbFingerprint(srcDb) : { sig: '', mtimeMs: 0 }
  const targetDb = path.join(nativeDir, 'conversations', `${sessionId}.db`)
  const targetTranscript = path.join(nativeDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  const targetTranscriptFull = path.join(nativeDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
  const targetMembers = path.join(nativeDir, 'brain', sessionId, '.system_generated', 'swarm', 'members.json')
  const targetAnnotation = path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)

  let changed = false

  if (hasValidDb && dbFp.sig && (existing?.dbSig !== dbFp.sig || !await pathExists(targetDb))) {
    await snapshotSqliteDb(srcDb, targetDb)
    changed = true
  }
  if (transcriptFp.sig && (existing?.transcriptSig !== transcriptFp.sig || !await pathExists(targetTranscript))) {
    await copyFileAtomic(srcTranscript, targetTranscript)
    changed = true
  }
  if (transcriptFullFp.sig && (existing?.transcriptFullSig !== transcriptFullFp.sig || !await pathExists(targetTranscriptFull))) {
    await copyFileAtomic(srcTranscriptFull, targetTranscriptFull)
    changed = true
  }
  if (membersFp.sig && (existing?.membersSig !== membersFp.sig || !await pathExists(targetMembers))) {
    await copyFileAtomic(srcMembers, targetMembers)
    changed = true
  }
  if (annotationFp.sig && (existing?.annotationSig !== annotationFp.sig || !await pathExists(targetAnnotation))) {
    await copyFileAtomic(srcAnnotation, targetAnnotation)
    changed = true
  }

  const latestMtimeMs = Math.max(dbFp.mtimeMs, transcriptFp.mtimeMs, transcriptFullFp.mtimeMs, annotationFp.mtimeMs)
  const combinedSummarySig = `${dbFp.sig}|${transcriptFullFp.sig}|${annotationFp.sig}|${inspected?.stepCount ?? 0}`
  let summarySig = existing?.summarySig ?? ''
  if (latestMtimeMs > 0 && (changed || summarySig !== combinedSummarySig)) {
    await mkdir(nativeDir, { recursive: true })
    const sourceSummaryDb = path.join(sourceDir, 'conversation_summaries.db')
    const sourceRow = await pathExists(sourceSummaryDb) ? readSourceSummaryRow(sourceSummaryDb, sessionId) : null
    const annTitle = annotationFp.sig ? await annotationTitle(srcAnnotation) : ''
    const resolvedCwd = inspected?.cwd || fallbackCwd
    const resolvedTitle = sourceRow?.title || annTitle || (inspected?.firstPrompt ? titleOf(inspected.firstPrompt) : '')
    const resolvedPreview = sourceRow?.preview || (inspected?.firstPrompt ? titleOf(inspected.firstPrompt, 200) : resolvedTitle)
    const modifiedIso = sourceRow?.last_modified_time || new Date(latestMtimeMs).toISOString()
    const userInputIso = sourceRow?.last_user_input_time && sourceRow.last_user_input_time !== ZERO_TIME
      ? sourceRow.last_user_input_time
      : (inspected?.firstUserAtMs ? new Date(inspected.firstUserAtMs).toISOString() : modifiedIso)

    const summaryRow: SummaryRow = {
      conversation_id: sessionId,
      title: resolvedTitle,
      preview: resolvedPreview,
      step_count: Math.max(sourceRow?.step_count ?? 0, inspected?.stepCount ?? 0),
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

    if (upsertNativeSummary(path.join(nativeDir, 'conversation_summaries.db'), summaryRow, Boolean(existing))) {
      summarySig = combinedSummarySig
      changed = true
    }
  }

  if (!existing && !changed) return false

  manifest.sessions[sessionId] = {
    owner,
    backend,
    dbSig: hasValidDb ? dbFp.sig : (existing?.dbSig ?? ''),
    transcriptSig: transcriptFp.sig || (existing?.transcriptSig ?? ''),
    transcriptFullSig: transcriptFullFp.sig || (existing?.transcriptFullSig ?? ''),
    annotationSig: annotationFp.sig || (existing?.annotationSig ?? ''),
    membersSig: membersFp.sig || (existing?.membersSig ?? ''),
    summarySig,
    updatedAt: Date.now()
  }
  return changed || !existing
}

export async function syncAntigravitySessionToNative(options: {
  sessionId: string
  backend: AntigravityBackend
  home?: string
  cwd?: string
}): Promise<void> {
  const { sessionId, backend, home, cwd = '' } = options
  if (!SAFE_SESSION_ID.test(sessionId)) return
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)
  const sourceDir = backendDataDir(backend, home)
  if (canonicalPath(sourceDir) === canonicalPath(nativeDir)) return

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const owner = ownerKey(backend, home)
    const relatedIds = await discoverRelatedSessionIds(sourceDir, sessionId)
    let dirty = false
    for (const id of relatedIds) {
      const updated = await syncSingleSession(sourceDir, nativeDir, manifest, id, owner, backend, id === sessionId ? cwd : '')
      if (updated) dirty = true
    }
    if (dirty) await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  })
}

export async function removeSyncedAntigravitySession(sessionId: string, backend: AntigravityBackend, home?: string): Promise<void> {
  if (!SAFE_SESSION_ID.test(sessionId)) return
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)
  const owner = ownerKey(backend, home)

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const existing = manifest.sessions[sessionId]
    if (!existing || existing.owner !== owner) return

    const retry = { force: true, maxRetries: 5, retryDelay: 200 }
    await Promise.all([
      ...['.db', '.db-wal', '.db-shm', '.meta'].map((suffix) => rm(path.join(nativeDir, 'conversations', sessionId + suffix), retry)),
      rm(path.join(nativeDir, 'brain', sessionId), { ...retry, recursive: true }),
      rm(path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`), retry)
    ].map((task) => task.catch(() => {})))

    const summaryDbPath = path.join(nativeDir, 'conversation_summaries.db')
    if (await pathExists(summaryDbPath)) {
      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(summaryDbPath, { timeout: 2000 })
        db.exec('PRAGMA busy_timeout = 2000;')
        if (transcriptTables(db).has('conversation_summaries')) {
          db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(sessionId)
        }
      } catch { /* Leave summary untouched if busy. */ }
      finally { db?.close() }
    }

    delete manifest.sessions[sessionId]
    await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  })
}

export async function syncAntigravityAccountSessions(home: string): Promise<void> {
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    let dirty = false
    const sharedManagedConv = canonicalPath(await realpath(path.join(backendDataDir('managed-acp'), 'conversations')).catch(() => path.join(backendDataDir('managed-acp'), 'conversations')))
    for (const backend of ['agy-cli', 'managed-acp'] as const) {
      const sourceDir = backendDataDir(backend, home)
      if (canonicalPath(sourceDir) === canonicalPath(nativeDir)) continue
      const convDir = path.join(sourceDir, 'conversations')
      const resolvedConv = canonicalPath(await realpath(convDir).catch(() => convDir))
      const owner = ownerKey(backend, home)
      if (backend === 'managed-acp' && resolvedConv === sharedManagedConv) {
        const brainEntries = await readdir(path.join(sourceDir, 'brain'), { withFileTypes: true }).catch(() => [])
        for (const entry of brainEntries) {
          if (!entry.isDirectory() || !SAFE_SESSION_ID.test(entry.name)) continue
          const updated = await syncSingleSession(sourceDir, nativeDir, manifest, entry.name, owner, backend, '')
          if (updated) dirty = true
        }
        continue
      }
      const entries = await readdir(convDir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.db')) continue
        const sessionId = entry.name.slice(0, -3)
        if (!SAFE_SESSION_ID.test(sessionId)) continue
        const updated = await syncSingleSession(sourceDir, nativeDir, manifest, sessionId, owner, backend, '')
        if (updated) dirty = true
      }
    }
    if (dirty) await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  })
}
