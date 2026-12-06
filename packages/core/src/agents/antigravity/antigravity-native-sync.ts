import { createHash, randomUUID } from 'node:crypto'
import { access, constants, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as sqlite from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { antumiHome } from '@antumi/protocol/node'
import { z } from 'zod'
import { titleOf } from '../../agent-transcripts'
import { transcriptTables } from '../../sqlite-transcripts'
import { protoAllBytes, protoBytes, protoFields, protoText } from '../../transcript-protobuf'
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
const MIRROR_META_TABLE = '_antumi_mirror_meta'
const SUMMARY_OWNERS_TABLE = '_antumi_summary_owners'
const MAX_RELATED_SESSIONS = 2_048
const LOCK_TIMEOUT_MS = 10_000
const STALE_TEMP_MS = 24 * 60 * 60 * 1_000
const REMOVED_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1_000
const MAX_REMOVED_SESSIONS = 4_096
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
  summary: z.number().optional(),
  summaryTitle: z.number().optional(),
  summaryRow: z.number().optional()
})
type ArtifactMtimes = z.infer<typeof ArtifactMtimes>

const SyncedSession = z.object({
  owner: z.string(),
  lastAccountKey: z.string().optional(),
  accountKeys: z.array(z.string()).optional(),
  transcriptSourceDir: z.string().optional(),
  backend: AntigravityBackend,
  dbSig: z.string().default(''),
  transcriptSig: z.string().default(''),
  transcriptFullSig: z.string().default(''),
  annotationSig: z.string().default(''),
  membersSig: z.string().default(''),
  summarySig: z.string().default(''),
  sourceSummarySig: z.string().default(''),
  childrenScanSig: z.string().optional(),
  childIds: z.array(z.string()).optional(),
  targetHashes: ArtifactHashes.optional(),
  pendingHashes: ArtifactHashes.optional(),
  dbToken: z.string().optional(),
  pendingDbToken: z.string().optional(),
  artifactMtimes: ArtifactMtimes.optional(),
  summaryToken: z.string().optional(),
  pendingSummaryToken: z.string().optional(),
  established: z.boolean().optional(),
  removing: z.boolean().optional(),
  updatedAt: z.number()
})
type SyncedSession = z.infer<typeof SyncedSession>

const SyncManifest = z.object({
  version: z.number().int().positive(),
  sessions: z.record(z.string(), SyncedSession),
  removedSessions: z.record(z.string(), z.number()).optional(),
  retiredDbTokens: z.record(z.string(), z.string()).optional(),
  reconciledArchives: z.record(z.string(), z.string()).optional()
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
  app_data_dir: z.string().catch(''),
  raw_summary: z.instanceof(Uint8Array).nullable().catch(null),
  group_id: z.string().catch('')
})
type SummaryRow = z.infer<typeof SummaryRow>

const SUMMARY_TRIGGER_NAMES = [
  '_antumi_summary_owners_ai',
  '_antumi_summary_owners_au',
  '_antumi_summary_owners_ad'
] as const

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
CREATE TABLE IF NOT EXISTS \`${SUMMARY_OWNERS_TABLE}\` (
  \`conversation_id\` text PRIMARY KEY,
  \`write_token\` text NOT NULL,
  \`row_hash\` text NOT NULL,
  \`triggers_armed\` integer NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS \`_antumi_summary_owners_ai\`
AFTER INSERT ON \`conversation_summaries\`
BEGIN
  DELETE FROM \`${SUMMARY_OWNERS_TABLE}\` WHERE \`conversation_id\` = NEW.\`conversation_id\`;
END;
CREATE TRIGGER IF NOT EXISTS \`_antumi_summary_owners_au\`
AFTER UPDATE ON \`conversation_summaries\`
BEGIN
  DELETE FROM \`${SUMMARY_OWNERS_TABLE}\` WHERE \`conversation_id\` = OLD.\`conversation_id\`;
END;
CREATE TRIGGER IF NOT EXISTS \`_antumi_summary_owners_ad\`
AFTER DELETE ON \`conversation_summaries\`
BEGIN
  DELETE FROM \`${SUMMARY_OWNERS_TABLE}\` WHERE \`conversation_id\` = OLD.\`conversation_id\`;
END;
`

const MIRROR_META_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS \`${MIRROR_META_TABLE}\` (
  \`id\` integer PRIMARY KEY CHECK (\`id\` = 1),
  \`write_token\` text NOT NULL,
  \`content_hash\` text NOT NULL
);
`

const syncLocks = new Map<string, Promise<unknown>>()
const sweptStagingHomes = new Set<string>()

function canonicalPath(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function removedSessionKey(owner: string, sessionId: string): string {
  return `${owner}::${sessionId}`
}

function mergedSessionAccountKeys(existing: SyncedSession | undefined, liveKey: string | null): string[] {
  const keys = new Set<string>(existing?.accountKeys ?? (existing?.lastAccountKey ? [existing.lastAccountKey] : []))
  if (liveKey) keys.add(liveKey)
  return [...keys]
}

function pruneRemovedSessions(
  entries: Record<string, number> | undefined,
  now = Date.now()
): Record<string, number> | undefined {
  if (!entries) return undefined
  const cutoff = now - REMOVED_SESSION_TTL_MS
  const valid = Object.entries(entries)
    .filter(([, at]) => Number.isFinite(at) && at >= cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_REMOVED_SESSIONS)
  return valid.length > 0 ? Object.fromEntries(valid) : undefined
}

function latestTombstoneForSession(removedSessions: Record<string, number> | undefined, sessionId: string): number {
  if (!removedSessions) return 0
  let best = removedSessions[sessionId] ?? 0
  const suffix = `::${sessionId}`
  for (const [key, at] of Object.entries(removedSessions)) {
    if (key.endsWith(suffix) && at > best) best = at
  }
  return best
}

function pruneRetiredDbTokens(
  tokens: Record<string, string> | undefined,
  removedSessions: Record<string, number> | undefined
): Record<string, string> | undefined {
  if (!tokens) return undefined
  const entries = Object.entries(tokens).filter(([, tok]) => Boolean(tok))
  if (entries.length <= MAX_REMOVED_SESSIONS) {
    return entries.length > 0 ? Object.fromEntries(entries) : undefined
  }
  entries.sort((a, b) => latestTombstoneForSession(removedSessions, b[0]) - latestTombstoneForSession(removedSessions, a[0]))
  return Object.fromEntries(entries.slice(0, MAX_REMOVED_SESSIONS))
}

function isRemovedSessionActive(
  manifest: SyncManifest,
  sessionId: string,
  ownerInfo: OwnerInfo,
  now = Date.now()
): boolean {
  const removed = manifest.removedSessions
  if (!removed) return false
  const candidates = [
    removedSessionKey(ownerInfo.tombstoneOwner, sessionId),
    ...(!ownerInfo.sharedManaged ? [
      removedSessionKey(ownerInfo.owner, sessionId),
      ...ownerInfo.alternateOwners.map((alt) => removedSessionKey(alt, sessionId))
    ] : []),
    ...(ownerInfo.accountKey === 'default' ? [sessionId] : [])
  ]
  return candidates.some((key) => {
    const at = removed[key]
    return typeof at === 'number' && Number.isFinite(at) && now - at <= REMOVED_SESSION_TTL_MS
  })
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

const nativeSyncLockDbFile = (geminiHome = defaultGeminiHome()): string =>
  path.join(geminiHome, AGY_CLI_APP_DATA_DIR, 'native-compat-lock.db')

const nativeStagingDir = (nativeDir: string): string =>
  path.join(nativeDir, '.antumi-staging')

const nativePreservedDir = (nativeDir: string): string =>
  path.join(nativeDir, '.antumi-preserved')

async function resolveExistingOwnedDir(rootReal: string, targetDir: string): Promise<string | null> {
  const baseResolved = path.resolve(rootReal)
  const targetResolved = path.resolve(targetDir)
  const relCanon = path.relative(canonicalPath(baseResolved), canonicalPath(targetResolved))
  if (!relCanon || relCanon.startsWith('..') || path.isAbsolute(relCanon)) return null
  const segments = path.relative(baseResolved, targetResolved).split(path.sep).filter(Boolean)
  let current = baseResolved
  for (const seg of segments) {
    current = path.join(current, seg)
    const info = await lstat(current).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return null
  }
  const targetReal = await realpath(targetResolved).catch(() => null)
  if (!targetReal) return null
  const verifyRel = path.relative(canonicalPath(baseResolved), canonicalPath(targetReal))
  return verifyRel && !verifyRel.startsWith('..') && !path.isAbsolute(verifyRel) ? targetReal : null
}

async function ensureSafeOwnedDir(rootReal: string, targetDir: string): Promise<string | null> {
  const baseResolved = path.resolve(rootReal)
  const targetResolved = path.resolve(targetDir)
  const relCanon = path.relative(canonicalPath(baseResolved), canonicalPath(targetResolved))
  if (!relCanon || relCanon.startsWith('..') || path.isAbsolute(relCanon)) return null
  const segments = path.relative(baseResolved, targetResolved).split(path.sep).filter(Boolean)
  let current = baseResolved
  for (const seg of segments) {
    current = path.join(current, seg)
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) return null
    } else {
      await mkdir(current, { mode: 0o700 })
    }
  }
  const targetReal = await realpath(targetResolved).catch(() => null)
  if (!targetReal) return null
  const verifyRel = path.relative(canonicalPath(baseResolved), canonicalPath(targetReal))
  return verifyRel && !verifyRel.startsWith('..') && !path.isAbsolute(verifyRel) ? targetReal : null
}

async function sweepStaleTempFilesOnce(geminiHome: string): Promise<void> {
  const homeKey = canonicalPath(geminiHome)
  if (sweptStagingHomes.has(homeKey)) return
  sweptStagingHomes.add(homeKey)
  const homeStat = await lstat(geminiHome).catch(() => null)
  if (!homeStat || !homeStat.isDirectory() || homeStat.isSymbolicLink()) return
  const gemReal = await realpath(geminiHome).catch(() => null)
  if (!gemReal) return
  const cutoff = Date.now() - STALE_TEMP_MS
  const dirs = [
    nativeStagingDir(nativeAntigravityDataDir(gemReal)),
    path.join(gemReal, AGY_CLI_APP_DATA_DIR, '.native-sync-tmp')
  ]
  for (const dir of dirs) {
    const safeDir = await resolveExistingOwnedDir(gemReal, dir)
    if (!safeDir) continue
    const entries = await readdir(safeDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.includes('.tmp')) continue
      const candidate = path.join(safeDir, entry.name)
      const info = await lstat(candidate).catch(() => null)
      if (info && info.isFile() && !info.isSymbolicLink() && info.mtimeMs < cutoff) {
        await unlink(candidate).catch(() => {})
      }
    }
    await rmdir(safeDir).catch(() => {})
  }
}

// Kernel-level cross-process mutex via SQLite BEGIN EXCLUSIVE on a dedicated lock DB.
// Per-process callers are serialized by syncLocks so no second fd in the same process can close and drop POSIX fcntl locks.
async function withCrossProcessLock<T>(geminiHome: string, task: () => Promise<T>): Promise<T> {
  const lockDbPath = nativeSyncLockDbFile(geminiHome)
  await mkdir(path.dirname(lockDbPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let lockDb: sqlite.DatabaseSync | null = null
  for (let attempt = 0; ; attempt++) {
    try {
      lockDb = openSqlite(lockDbPath, { timeoutMs: 100 })
      lockDb.exec('BEGIN EXCLUSIVE')
      break
    } catch (error) {
      lockDb?.close()
      lockDb = null
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring Antigravity native sync lock: ${error instanceof Error ? error.message : String(error)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, 20 * (attempt + 1))))
    }
  }
  try {
    await sweepStaleTempFilesOnce(geminiHome)
    return await task()
  } finally {
    try { lockDb.exec('ROLLBACK') } catch { /* Closing releases kernel lock. */ }
    lockDb.close()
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

type PathPresence = 'present' | 'missing' | 'error'

async function checkFilePresence(target: string): Promise<{ state: PathPresence; error?: unknown }> {
  try {
    await stat(target)
    return { state: 'present' }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' }
    return { state: 'error', error }
  }
}

type FileDigest = { state: 'ok'; hash: string } | { state: 'missing' } | { state: 'error'; error: unknown }

// Read and hash using an explicit file handle so the fd is guaranteed closed before returning,
// preventing any delayed stream close from releasing POSIX fcntl locks on the same SQLite inode.
async function readFileDigest(target: string): Promise<FileDigest> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(target, 'r')
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      hash.update(buf.subarray(0, bytesRead))
    }
    return { state: 'ok', hash: hash.digest('hex') }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' }
    return { state: 'error', error }
  } finally {
    if (handle) await handle.close()
  }
}

type OwnerInfo = {
  owner: string
  tombstoneOwner: string
  accountKey: string
  alternateOwners: readonly string[]
  sharedManaged: boolean
}

function accountKeyFor(home?: string, accountId?: string | null): string {
  return accountId && accountId !== 'default'
    ? accountId
    : (!home || isDefaultGeminiHome(home) ? 'default' : path.basename(home))
}

function expectedAccountHome(accountId: string): string {
  return path.join(antumiHome(), 'agent-accounts', 'antigravity', accountId)
}

function resolveExistingSourceDir(
  geminiHome: string,
  existing: SyncedSession,
  isSharedManagedOwner: boolean
): string | undefined {
  if (isSharedManagedOwner) return backendDataDir('managed-acp')
  if (existing.owner.startsWith('agy-cli:account:')) {
    const acct = existing.owner.slice('agy-cli:account:'.length)
    return !acct || acct === 'default' ? backendDataDir('agy-cli') : backendDataDir('agy-cli', expectedAccountHome(acct))
  }
  if (existing.owner.startsWith('managed-acp:account:')) {
    const acct = existing.owner.slice('managed-acp:account:'.length)
    return !acct || acct === 'default' ? backendDataDir('managed-acp') : backendDataDir('managed-acp', expectedAccountHome(acct))
  }
  if (existing.owner.startsWith('managed-acp:')) {
    const suffix = existing.owner.slice('managed-acp:'.length)
    if (suffix && !suffix.startsWith('archived:')) return path.dirname(suffix)
  }
  if (existing.owner.endsWith('|agy-cli')) {
    const homePrefix = existing.owner.slice(0, -'|agy-cli'.length)
    return canonicalPath(homePrefix) === canonicalPath(geminiHome) ? backendDataDir('agy-cli') : backendDataDir('agy-cli', homePrefix)
  }
  if (existing.owner.endsWith('|managed-acp')) {
    const homePrefix = existing.owner.slice(0, -'|managed-acp'.length)
    return canonicalPath(homePrefix) === canonicalPath(geminiHome) ? backendDataDir('managed-acp') : backendDataDir('managed-acp', homePrefix)
  }
  return undefined
}

async function resolveOwnerInfo(options: {
  backend: AntigravityBackend
  home?: string
  accountId?: string | null
  archivedHome?: string
}): Promise<OwnerInfo> {
  const { backend, home, accountId, archivedHome } = options
  const acct = accountKeyFor(home, accountId)
  const legacyHomes = home
    ? [effectiveGeminiHome(home)]
    : acct !== 'default'
      ? [...new Set([expectedAccountHome(acct), ...(archivedHome ? [archivedHome] : [])])]
      : [defaultGeminiHome()]
  if (backend === 'managed-acp') {
    const sourceHome = home ?? (acct !== 'default' ? legacyHomes[0] : undefined)
    const sourceConv = path.join(backendDataDir('managed-acp', sourceHome), 'conversations')
    const defaultConv = path.join(backendDataDir('managed-acp'), 'conversations')
    const [resolvedSource, resolvedDefault] = await Promise.all([
      realpath(sourceConv).catch(() => sourceConv),
      realpath(defaultConv).catch(() => defaultConv)
    ])
    const sharedManaged = canonicalPath(resolvedSource) === canonicalPath(resolvedDefault)
    if (sharedManaged) {
      return {
        owner: `managed-acp:${canonicalPath(resolvedDefault)}`,
        tombstoneOwner: `managed-acp:account:${acct}`,
        accountKey: acct,
        alternateOwners: [
          ...new Set([
            `${canonicalPath(defaultGeminiHome())}|managed-acp`,
            ...legacyHomes.map((h) => `${canonicalPath(h)}|managed-acp`),
            ...legacyHomes.map((h) => `${canonicalPath(effectiveGeminiHome(h))}|managed-acp`),
            ...(home ? [`${canonicalPath(effectiveGeminiHome(home))}|managed-acp`] : [])
          ])
        ],
        sharedManaged: true
      }
    }
    return {
      owner: `managed-acp:account:${acct}`,
      tombstoneOwner: `managed-acp:account:${acct}`,
      accountKey: acct,
      alternateOwners: [
        ...new Set([
          ...legacyHomes.map((h) => `${canonicalPath(h)}|managed-acp`),
          `managed-acp:${canonicalPath(resolvedSource)}`,
          ...legacyHomes.map((h) => `managed-acp:${canonicalPath(path.join(backendDataDir('managed-acp', h), 'conversations'))}`),
          `managed-acp:archived:${acct}`
        ])
      ],
      sharedManaged: false
    }
  }
  return {
    owner: `agy-cli:account:${acct}`,
    tombstoneOwner: `agy-cli:account:${acct}`,
    accountKey: acct,
    alternateOwners: [...new Set(legacyHomes.map((h) => `${canonicalPath(h)}|agy-cli`))],
    sharedManaged: false
  }
}

function privateManagedArchiveOwner(accountId: string, archivedHome?: string): OwnerInfo {
  const homes = [...new Set([expectedAccountHome(accountId), ...(archivedHome ? [archivedHome] : [])])]
  return {
    owner: `managed-acp:account:${accountId}`,
    tombstoneOwner: `managed-acp:account:${accountId}`,
    accountKey: accountId,
    alternateOwners: [
      ...new Set([
        ...homes.map((h) => `${canonicalPath(h)}|managed-acp`),
        ...homes.map((h) => `${canonicalPath(effectiveGeminiHome(h))}|managed-acp`),
        ...homes.map((h) => `managed-acp:${canonicalPath(path.join(backendDataDir('managed-acp', h), 'conversations'))}`),
        `managed-acp:archived:${accountId}`
      ])
    ],
    sharedManaged: false
  }
}

async function sharedManagedArchiveOwner(accountId: string, archivedHome?: string): Promise<OwnerInfo> {
  const defaultConv = path.join(backendDataDir('managed-acp'), 'conversations')
  const resolvedDefault = await realpath(defaultConv).catch(() => defaultConv)
  const homes = [...new Set([expectedAccountHome(accountId), ...(archivedHome ? [archivedHome] : [])])]
  return {
    owner: `managed-acp:${canonicalPath(resolvedDefault)}`,
    tombstoneOwner: `managed-acp:account:${accountId}`,
    accountKey: accountId,
    alternateOwners: [
      ...new Set([
        `${canonicalPath(defaultGeminiHome())}|managed-acp`,
        ...homes.map((h) => `${canonicalPath(h)}|managed-acp`),
        ...homes.map((h) => `${canonicalPath(effectiveGeminiHome(h))}|managed-acp`)
      ])
    ],
    sharedManaged: true
  }
}

function sameOwner(existing: SyncedSession, info: OwnerInfo): boolean {
  return existing.owner === info.owner || info.alternateOwners.includes(existing.owner)
}

type FileFingerprint = { sig: string; mtimeMs: number }

async function fileFingerprint(target: string): Promise<FileFingerprint> {
  try {
    const info = await stat(target)
    return info.isFile() && info.size > 0 ? { sig: `${info.mtimeMs}:${info.size}`, mtimeMs: info.mtimeMs } : { sig: '', mtimeMs: 0 }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return { sig: '', mtimeMs: 0 }
    throw error
  }
}

async function dbFingerprint(dbFile: string): Promise<FileFingerprint> {
  try {
    const main = await stat(dbFile)
    if (!main.isFile() || main.size === 0) return { sig: '', mtimeMs: 0 }
    const wal = await stat(`${dbFile}-wal`).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
      throw error
    })
    const mtimeMs = Math.max(main.mtimeMs, wal?.mtimeMs ?? 0)
    return { sig: `${main.mtimeMs}:${main.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`, mtimeMs }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return { sig: '', mtimeMs: 0 }
    throw error
  }
}

async function readDirIfPresent(dirPath: string) {
  try {
    return await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
}

async function isNonSymlinkDirectory(target: string): Promise<boolean> {
  try {
    const info = await lstat(target)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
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
  return { version: 5, sessions: {} }
}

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

async function restoreRetiredExclusively(retiredBak: string, target: string): Promise<'restored' | 'exists' | 'error'> {
  try {
    await mkdir(path.dirname(target), { recursive: true })
    const created = await placeExclusively(retiredBak, target)
    return created ? 'restored' : 'exists'
  } catch {
    return 'error'
  }
}

function isOwnedHash(existing: SyncedSession | undefined, kind: ArtifactKind, currentHash: string): boolean {
  return Boolean(existing && (existing.targetHashes?.[kind] === currentHash || existing.pendingHashes?.[kind] === currentHash))
}

async function targetHasForeignWal(targetDb: string): Promise<boolean> {
  const [wal, shm] = await Promise.all([checkFilePresence(`${targetDb}-wal`), checkFilePresence(`${targetDb}-shm`)])
  return wal.state !== 'missing' || shm.state !== 'missing'
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function normalizeRawSqliteValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return { blob: Buffer.from(value).toString('base64') }
  if (typeof value === 'bigint') return { bigint: value.toString() }
  return value
}

// Compute a deterministic digest over all non-mirror user schema and rows inside an open SQLite transaction,
// so any subsequent external commit by native AGY immediately diverges from _antumi_mirror_meta.content_hash.
function computeSqliteContentHash(db: sqlite.DatabaseSync): string {
  const hash = createHash('sha256')
  const schemaRows = db
    .prepare(`SELECT type, name, sql FROM main.sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != ? ORDER BY type, name`)
    .all(MIRROR_META_TABLE)
  for (const row of schemaRows) {
    const rec = object(row)
    hash.update(JSON.stringify([string(rec.type), string(rec.name), string(rec.sql)]))
  }
  for (const row of schemaRows) {
    const rec = object(row)
    if (string(rec.type) !== 'table') continue
    const tableName = string(rec.name)
    if (!tableName) continue
    const quoted = quoteIdent(tableName)
    let iter: IterableIterator<Record<string, unknown>>
    try {
      iter = db.prepare(`SELECT * FROM main.${quoted} ORDER BY rowid ASC`).iterate()
    } catch {
      iter = db.prepare(`SELECT * FROM main.${quoted}`).iterate()
    }
    for (const dataRow of iter) {
      const obj = object(dataRow)
      const pairs = Object.keys(obj)
        .sort()
        .map((col) => [col, normalizeRawSqliteValue(obj[col])] as const)
      hash.update(JSON.stringify(pairs))
    }
  }
  return hash.digest('hex')
}

function stampMirrorMetaInTransaction(db: sqlite.DatabaseSync, writeToken: string): string {
  db.exec(MIRROR_META_SCHEMA_SQL)
  const contentHash = computeSqliteContentHash(db)
  db.prepare(`INSERT OR REPLACE INTO main.${quoteIdent(MIRROR_META_TABLE)} (id, write_token, content_hash) VALUES (1, ?, ?)`).run(
    writeToken,
    contentHash
  )
  return contentHash
}

function readMirrorMetaState(
  db: sqlite.DatabaseSync
): { writeToken: string; contentHash: string; liveContentHash: string } | null {
  const tables = transcriptTables(db)
  if (!tables.has(MIRROR_META_TABLE)) return null
  const row = db.prepare(`SELECT write_token, content_hash FROM main.${quoteIdent(MIRROR_META_TABLE)} WHERE id = 1`).get()
  if (!row) return null
  const rec = object(row)
  const writeToken = string(rec.write_token)
  const contentHash = string(rec.content_hash)
  if (!writeToken || !contentHash) return null
  const liveContentHash = computeSqliteContentHash(db)
  return { writeToken, contentHash, liveContentHash }
}

function isOwnedMirrorDbInTransaction(
  db: sqlite.DatabaseSync,
  priorTokens: ReadonlySet<string>
): boolean {
  if (priorTokens.size === 0) return false
  const meta = readMirrorMetaState(db)
  if (!meta) return false
  return priorTokens.has(meta.writeToken) && meta.contentHash === meta.liveContentHash
}

function clearUserSchemaInTransaction(db: sqlite.DatabaseSync): void {
  const existingObjects = db
    .prepare(`SELECT type, name FROM main.sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != ?`)
    .all(MIRROR_META_TABLE)
  for (const kind of ['trigger', 'view', 'index', 'table'] as const) {
    for (const row of existingObjects) {
      const rec = object(row)
      if (string(rec.type) !== kind) continue
      const name = string(rec.name)
      if (!name) continue
      const upper = kind.toUpperCase()
      db.exec(`DROP ${upper} IF EXISTS main.${quoteIdent(name)}`)
    }
  }
}

function cloneStagedIntoTransaction(targetConn: sqlite.DatabaseSync): void {
  clearUserSchemaInTransaction(targetConn)
  const stagedObjects = targetConn
    .prepare(`SELECT type, name, sql FROM staged.sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != ? AND sql IS NOT NULL`)
    .all(MIRROR_META_TABLE)
  for (const row of stagedObjects) {
    const rec = object(row)
    if (string(rec.type) === 'table') {
      const sql = string(rec.sql)
      if (sql) targetConn.exec(sql)
    }
  }
  for (const row of stagedObjects) {
    const rec = object(row)
    if (string(rec.type) === 'table') {
      const name = string(rec.name)
      if (name) {
        const quoted = quoteIdent(name)
        targetConn.exec(`INSERT INTO main.${quoted} SELECT * FROM staged.${quoted}`)
      }
    }
  }
  for (const kind of ['view', 'index', 'trigger'] as const) {
    for (const row of stagedObjects) {
      const rec = object(row)
      if (string(rec.type) === kind) {
        const sql = string(rec.sql)
        if (sql) targetConn.exec(sql)
      }
    }
  }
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

export function mergeArchivedSummarySqlite(srcSnapshotDb: string, dstArchiveDb: string): void {
  const db = openSqlite(dstArchiveDb, { timeoutMs: 2000 })
  try {
    db.prepare('ATTACH DATABASE ? AS incoming').run(srcSnapshotDb)
    try {
      const incomingTable = db
        .prepare(`SELECT sql FROM incoming.sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'`)
        .get()
      const createSql = string(object(incomingTable).sql)
      if (!createSql) return

      db.exec('BEGIN IMMEDIATE')
      try {
        const mainHasTable = Boolean(
          db.prepare(`SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'`).get()
        )
        if (!mainHasTable) {
          db.exec(createSql)
          db.exec('INSERT INTO main.conversation_summaries SELECT * FROM incoming.conversation_summaries')
          db.exec('COMMIT')
          return
        }

        const mainCols = new Map<string, string>()
        for (const row of db.prepare(`PRAGMA main.table_info(conversation_summaries)`).all()) {
          const rec = object(row)
          const name = string(rec.name)
          if (name) mainCols.set(name, string(rec.type) || 'TEXT')
        }
        const incomingCols: Array<{ name: string; type: string }> = []
        for (const row of db.prepare(`PRAGMA incoming.table_info(conversation_summaries)`).all()) {
          const rec = object(row)
          const name = string(rec.name)
          if (name) incomingCols.push({ name, type: string(rec.type) || 'TEXT' })
        }
        for (const col of incomingCols) {
          if (!mainCols.has(col.name)) {
            db.exec(`ALTER TABLE main.conversation_summaries ADD COLUMN ${quoteIdent(col.name)} ${col.type}`)
            mainCols.set(col.name, col.type)
          }
        }

        const sharedCols = incomingCols.map((c) => c.name).filter((name) => mainCols.has(name))
        const keyCol = sharedCols.includes('conversation_id')
          ? 'conversation_id'
          : (sharedCols.includes('cascade_id') ? 'cascade_id' : null)
        if (!keyCol || sharedCols.length === 0) {
          db.exec('ROLLBACK')
          return
        }

        const hasModTime = sharedCols.includes('last_modified_time')
        const existingModTimes = new Map<string, string>()
        const selectExistingSql = hasModTime
          ? `SELECT ${quoteIdent(keyCol)} AS k, last_modified_time AS m FROM main.conversation_summaries`
          : `SELECT ${quoteIdent(keyCol)} AS k FROM main.conversation_summaries`
        for (const row of db.prepare(selectExistingSql).all()) {
          const rec = object(row)
          const k = string(rec.k)
          if (k) existingModTimes.set(k, string(rec.m))
        }

        const quotedCols = sharedCols.map(quoteIdent).join(', ')
        const placeholders = sharedCols.map(() => '?').join(', ')
        const deleteStmt = db.prepare(`DELETE FROM main.conversation_summaries WHERE ${quoteIdent(keyCol)} = ?`)
        const insertStmt = db.prepare(`INSERT INTO main.conversation_summaries (${quotedCols}) VALUES (${placeholders})`)
        for (const row of db.prepare(`SELECT ${quotedCols} FROM incoming.conversation_summaries`).all()) {
          const rec = object(row)
          const k = string(rec[keyCol])
          if (!k) continue
          if (existingModTimes.has(k) && hasModTime) {
            const prevMod = existingModTimes.get(k) ?? ''
            const nextMod = string(rec.last_modified_time)
            if (prevMod && nextMod && nextMod < prevMod) continue
          }
          deleteStmt.run(k)
          const values = sharedCols.map((col) => {
            const v = rec[col]
            if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || v instanceof Uint8Array) {
              return v
            }
            return v === undefined ? null : String(v)
          })
          insertStmt.run(...values)
        }
        db.exec('COMMIT')
      } catch (txErr) {
        try { db.exec('ROLLBACK') } catch { /* Already rolled back. */ }
        throw txErr
      }
    } finally {
      try { db.exec('DETACH DATABASE incoming') } catch { /* Ignore detach error. */ }
    }
  } finally {
    db.close()
  }
}

function stampStagedSqliteTemp(tempDb: string, writeToken: string): void {
  const conn = openSqlite(tempDb, { timeoutMs: 2000 })
  try {
    conn.exec('BEGIN EXCLUSIVE')
    stampMirrorMetaInTransaction(conn, writeToken)
    conn.exec('COMMIT')
  } finally {
    conn.close()
  }
}

type StatStamp = { dev: number; ino: number; size: number; mtimeMs: number }

async function capturePreOpenLegacyOwnership(
  target: string,
  existing: SyncedSession | undefined
): Promise<{ owned: boolean; stamp: StatStamp | null }> {
  if (!existing || (!existing.targetHashes?.db && !existing.pendingHashes?.db)) {
    return { owned: false, stamp: null }
  }
  const info = await stat(target).catch(() => null)
  if (!info?.isFile()) return { owned: false, stamp: null }
  const digest = await readFileDigest(target)
  if (digest.state !== 'ok' || !isOwnedHash(existing, 'db', digest.hash)) {
    return { owned: false, stamp: null }
  }
  const afterInfo = await stat(target).catch(() => null)
  if (
    !afterInfo?.isFile() ||
    afterInfo.dev !== info.dev ||
    afterInfo.ino !== info.ino ||
    afterInfo.size !== info.size ||
    afterInfo.mtimeMs !== info.mtimeMs
  ) {
    return { owned: false, stamp: null }
  }
  return {
    owned: true,
    stamp: { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }
  }
}

async function matchesStatStampWithoutFd(target: string, stamp: StatStamp | null): Promise<boolean> {
  if (!stamp) return false
  const cur = await stat(target).catch(() => null)
  return Boolean(
    cur?.isFile() &&
    cur.dev === stamp.dev &&
    cur.ino === stamp.ino &&
    cur.size === stamp.size &&
    cur.mtimeMs === stamp.mtimeMs
  )
}

async function publishPreparedDb(
  temporary: string,
  plannedToken: string,
  target: string,
  priorDbTokens: ReadonlySet<string>,
  existing: SyncedSession | undefined
): Promise<{ status: 'published'; dbToken: string } | { status: 'unowned' }> {
  await mkdir(path.dirname(target), { recursive: true })
  if (await targetHasForeignWal(target)) return { status: 'unowned' }

  const presence = await checkFilePresence(target)
  if (presence.state === 'error') throw presence.error
  if (presence.state === 'missing') {
    const created = await placeExclusively(temporary, target)
    if (created) return { status: 'published', dbToken: plannedToken }
    if (await targetHasForeignWal(target)) return { status: 'unowned' }
  }

  // Compute any legacy file-hash check BEFORE opening SQLite so closing a stream fd never drops POSIX fcntl locks mid-transaction.
  const preLegacy = await capturePreOpenLegacyOwnership(target, existing)

  // Update existing target in-place inside BEGIN EXCLUSIVE on all platforms so open idle handles never keep an unlinked inode,
  // and verify + commit ownership token atomically inside the transaction without any post-COMMIT hash race.
  let lockDb: sqlite.DatabaseSync | null = null
  let attached = false
  let committed = false
  try {
    lockDb = openSqlite(target, { timeoutMs: 0 })
    lockDb.prepare('ATTACH DATABASE ? AS staged').run(temporary)
    attached = true
    lockDb.exec('BEGIN EXCLUSIVE')
    if (await targetHasForeignWal(target)) {
      lockDb.exec('ROLLBACK')
      return { status: 'unowned' }
    }
    const tokenOwned = isOwnedMirrorDbInTransaction(lockDb, priorDbTokens)
    const legacyOwned = !tokenOwned && preLegacy.owned && await matchesStatStampWithoutFd(target, preLegacy.stamp)
    if (!tokenOwned && !legacyOwned) {
      lockDb.exec('ROLLBACK')
      return { status: 'unowned' }
    }
    cloneStagedIntoTransaction(lockDb)
    stampMirrorMetaInTransaction(lockDb, plannedToken)
    lockDb.exec('COMMIT')
    committed = true
    return { status: 'published', dbToken: plannedToken }
  } finally {
    if (lockDb) {
      if (!committed) {
        try { lockDb.exec('ROLLBACK') } catch { /* Already rolled back. */ }
      }
      if (attached) {
        try { lockDb.exec('DETACH DATABASE staged') } catch { /* Closed right below. */ }
      }
      lockDb.close()
    }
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

function readProtoVarintAt(buf: Uint8Array, start: number): { value: bigint; next: number } | null {
  let result = 0n
  for (let i = 0; i < 10; i++) {
    const idx = start + i
    if (idx >= buf.length) return null
    const byte = buf[idx]!
    if (i === 9 && byte > 0x01) return null
    result |= BigInt(byte & 0x7f) << BigInt(i * 7)
    if ((byte & 0x80) === 0) return { value: result, next: idx + 1 }
  }
  return null
}

type ExactProtoField =
  | { field: number; wireType: 0; varint: bigint }
  | { field: number; wireType: 1 | 5 }
  | { field: number; wireType: 2; bytes: Uint8Array }

// Parse protobuf wire fields preserving exact wireType (0 = varint, 1 = fixed64, 2 = length-delimited, 5 = fixed32),
// matching prost and ccusage's decode_fields (rust/adapters/antigravity/src/parser/proto.rs) so fixed32/fixed64 fields
// never alias length-delimited submessages or strings.
function parseExactProtoFields(buf: Uint8Array): ExactProtoField[] {
  const out: ExactProtoField[] = []
  let offset = 0
  while (offset < buf.length) {
    const tag = readProtoVarintAt(buf, offset)
    if (!tag) break
    const wireType = Number(tag.value & 7n)
    const fieldBig = tag.value >> 3n
    if (fieldBig <= 0n || fieldBig > 0xffff_ffffn) break
    const field = Number(fieldBig)
    if (wireType === 0) {
      const val = readProtoVarintAt(buf, tag.next)
      if (!val) break
      out.push({ field, wireType: 0, varint: val.value })
      offset = val.next
    } else if (wireType === 1) {
      if (tag.next + 8 > buf.length) break
      out.push({ field, wireType: 1 })
      offset = tag.next + 8
    } else if (wireType === 2) {
      const len = readProtoVarintAt(buf, tag.next)
      if (!len || len.value > BigInt(buf.length - len.next)) break
      const end = len.next + Number(len.value)
      out.push({ field, wireType: 2, bytes: buf.subarray(len.next, end) })
      offset = end
    } else if (wireType === 5) {
      if (tag.next + 4 > buf.length) break
      out.push({ field, wireType: 5 })
      offset = tag.next + 4
    } else {
      break
    }
  }
  return out
}

function protoWireAllBytes(data: Uint8Array, fieldNumber: number): Uint8Array[] {
  const out: Uint8Array[] = []
  for (const entry of parseExactProtoFields(data)) {
    if (entry.wireType === 2 && entry.field === fieldNumber) out.push(entry.bytes)
  }
  return out
}

function protoWireFirstBytes(data: Uint8Array, fieldNumber: number): Uint8Array | undefined {
  for (const entry of parseExactProtoFields(data)) {
    if (entry.wireType === 2 && entry.field === fieldNumber) return entry.bytes
  }
  return undefined
}

function protoWireLastBytes(data: Uint8Array, fieldNumber: number): Uint8Array | undefined {
  let last: Uint8Array | undefined
  for (const entry of parseExactProtoFields(data)) {
    if (entry.wireType === 2 && entry.field === fieldNumber) last = entry.bytes
  }
  return last
}

function protoWireLastVarint(data: Uint8Array, fieldNumber: number): bigint | undefined {
  let last: bigint | undefined
  for (const entry of parseExactProtoFields(data)) {
    if (entry.wireType === 0 && entry.field === fieldNumber) last = entry.varint
  }
  return last
}

function protoLastNumber(data: Uint8Array, fieldNumber: number): number | undefined {
  const val = protoWireLastVarint(data, fieldNumber)
  if (val === undefined || val > 0x7fff_ffff_ffff_ffffn) return undefined
  const num = Number(val)
  return Number.isFinite(num) ? num : undefined
}

function protoPositiveTokenVarint(data: Uint8Array, fieldNumber: number): boolean {
  const val = protoWireLastVarint(data, fieldNumber)
  return val !== undefined && val > 0n && val <= 0x7fff_ffff_ffff_ffffn
}

function protoLastText(data: Uint8Array, fieldNumber: number): string {
  const last = protoWireLastBytes(data, fieldNumber)
  return last ? Buffer.from(last).toString('utf8') : ''
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// ccusage decodes protobuf strings strictly via std::str::from_utf8 (preserving U+FEFF BOM) and drops invalid UTF-8 sequences.
function protoLastStrictUtf8Text(data: Uint8Array, fieldNumber: number): string {
  let last = ''
  for (const entry of parseExactProtoFields(data)) {
    if (entry.wireType === 2 && entry.field === fieldNumber) {
      try {
        last = STRICT_UTF8.decode(entry.bytes)
      } catch {
        last = ''
      }
    }
  }
  return last
}

// Match Rust char::is_whitespace / str::trim() (Unicode White_Space property, including U+0085 NEL and excluding U+FEFF BOM).
function trimRustWhitespace(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
}

function modelUsageHasPositiveTokens(usage: Uint8Array): boolean {
  return [2, 3, 4, 5, 9, 10].some((field) => protoPositiveTokenVarint(usage, field))
}

function modelUsageLacksIdentity(usage: Uint8Array): boolean {
  if (!modelUsageHasPositiveTokens(usage)) return false
  const hasId = [7, 11, 12].some((field) => trimRustWhitespace(protoLastStrictUtf8Text(usage, field)).length > 0)
  return !hasId
}

// In ccusage (rust/adapters/antigravity/src/parser/proto.rs:145, 269-277), parse_retry_info calls field_bytes(&fields, 2)
// which uses fields.iter().find_map(...) (selecting the FIRST wireType=2 field 2, unlike field_varint/field_text which use .rev()).
// Neither Cockpit nor CC Switch reads RetryInfo (field 17 / field 28). Thus a RetryInfo is non-deduplicable in ccusage
// iff its first wireType=2 field 2 lacks identity; when kept, we collapse any trailing wireType=2 field 2 entries to that first one.
function retryInfoLacksIdentity(retryBytes: Uint8Array): boolean {
  const ccusageSelected = protoWireFirstBytes(retryBytes, 2)
  return ccusageSelected ? modelUsageLacksIdentity(ccusageSelected) : false
}

function encodeProtoVarint(num: number | bigint): Uint8Array {
  const bytes: number[] = []
  let rem = typeof num === 'bigint' ? (num > 0n ? num : 0n) : BigInt(Math.max(0, Math.trunc(num)))
  while (rem > 0x7fn) {
    bytes.push(Number(rem & 0x7fn) | 0x80)
    rem >>= 7n
  }
  bytes.push(Number(rem & 0x7fn))
  return Uint8Array.from(bytes)
}

function encodeProtoVarintField(fieldNumber: number, value: number | bigint): Uint8Array {
  const tag = encodeProtoVarint(BigInt(fieldNumber) * 8n)
  const val = encodeProtoVarint(value)
  const out = new Uint8Array(tag.length + val.length)
  out.set(tag, 0)
  out.set(val, tag.length)
  return out
}

function encodeProtoBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const tag = encodeProtoVarint(BigInt(fieldNumber) * 8n + 2n)
  const len = encodeProtoVarint(payload.length)
  const out = new Uint8Array(tag.length + len.length + payload.length)
  out.set(tag, 0)
  out.set(len, tag.length)
  out.set(payload, tag.length + len.length)
  return out
}

function encodeProtoStringField(fieldNumber: number, text: string): Uint8Array {
  return encodeProtoBytesField(fieldNumber, Buffer.from(text, 'utf8'))
}

function concatProtoBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const part of parts) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

function filterProtoWireFields(
  buf: Uint8Array,
  transform: (fieldNumber: number, wireType: number, rawSlice: Uint8Array, payload?: Uint8Array) => Uint8Array | 'keep' | 'drop'
): { bytes: Uint8Array; changed: boolean } | null {
  const parts: Uint8Array[] = []
  let changed = false
  let offset = 0
  while (offset < buf.length) {
    const fieldStart = offset
    const tag = readProtoVarintAt(buf, offset)
    if (!tag) return null
    const wireType = Number(tag.value & 7n)
    const fieldBig = tag.value >> 3n
    if (fieldBig <= 0n || fieldBig > 0xffff_ffffn) return null
    const fieldNumber = Number(fieldBig)
    let fieldEnd = tag.next
    let payload: Uint8Array | undefined
    if (wireType === 0) {
      const val = readProtoVarintAt(buf, tag.next)
      if (!val) return null
      fieldEnd = val.next
    } else if (wireType === 1) {
      fieldEnd = tag.next + 8
      if (fieldEnd > buf.length) return null
    } else if (wireType === 2) {
      const len = readProtoVarintAt(buf, tag.next)
      if (!len || len.value > BigInt(buf.length - len.next)) return null
      fieldEnd = len.next + Number(len.value)
      payload = buf.subarray(len.next, fieldEnd)
    } else if (wireType === 5) {
      fieldEnd = tag.next + 4
      if (fieldEnd > buf.length) return null
    } else {
      return null
    }
    const rawSlice = buf.subarray(fieldStart, fieldEnd)
    const decision = transform(fieldNumber, wireType, rawSlice, payload)
    if (decision === 'drop') {
      changed = true
    } else if (decision === 'keep') {
      parts.push(rawSlice)
    } else {
      changed = true
      parts.push(decision)
    }
    offset = fieldEnd
  }
  if (!changed) return { bytes: buf, changed: false }
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const merged = new Uint8Array(total)
  let pos = 0
  for (const part of parts) {
    merged.set(part, pos)
    pos += part.length
  }
  return { bytes: merged, changed: true }
}

function extractGenMetadataStepIndices(buf: Uint8Array): number[] {
  const indices: number[] = []
  let offset = 0
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
  while (offset < buf.length) {
    const tag = readProtoVarintAt(buf, offset)
    if (!tag) return indices
    const wireType = Number(tag.value & 7n)
    const fieldBig = tag.value >> 3n
    if (wireType === 0) {
      const val = readProtoVarintAt(buf, tag.next)
      if (!val) return indices
      if (fieldBig === 2n && val.value <= maxSafe) indices.push(Number(val.value))
      offset = val.next
    } else if (wireType === 1) {
      offset = tag.next + 8
    } else if (wireType === 2) {
      const len = readProtoVarintAt(buf, tag.next)
      if (!len || len.value > BigInt(buf.length - len.next)) return indices
      const end = len.next + Number(len.value)
      if (fieldBig === 2n && len.value > 0n) {
        const sub = buf.subarray(len.next, end)
        let subPos = 0
        while (subPos < sub.length) {
          const packed = readProtoVarintAt(sub, subPos)
          if (!packed) break
          if (packed.value <= maxSafe) indices.push(Number(packed.value))
          subPos = packed.next
        }
      }
      offset = end
    } else if (wireType === 5) {
      offset = tag.next + 4
    } else {
      return indices
    }
  }
  return indices
}

function genMetadataHasStepIndices(buf: Uint8Array): boolean {
  let offset = 0
  const i64Max = 0x7fff_ffff_ffff_ffffn
  while (offset < buf.length) {
    const tag = readProtoVarintAt(buf, offset)
    if (!tag) return false
    const wireType = Number(tag.value & 7n)
    const fieldBig = tag.value >> 3n
    if (wireType === 0) {
      const val = readProtoVarintAt(buf, tag.next)
      if (!val) return false
      if (fieldBig === 2n && val.value <= i64Max) return true
      offset = val.next
    } else if (wireType === 1) {
      offset = tag.next + 8
    } else if (wireType === 2) {
      const len = readProtoVarintAt(buf, tag.next)
      if (!len || len.value > BigInt(buf.length - len.next)) return false
      const end = len.next + Number(len.value)
      if (fieldBig === 2n && len.value > 0n) {
        const firstPacked = readProtoVarintAt(buf.subarray(len.next, end), 0)
        if (firstPacked && firstPacked.value <= i64Max) return true
      }
      offset = end
    } else if (wireType === 5) {
      offset = tag.next + 4
    } else {
      return false
    }
  }
  return false
}

function normalizeKeptRetryField(fieldNumber: number, retryBytes: Uint8Array): Uint8Array | 'keep' {
  const allUsages = protoWireAllBytes(retryBytes, 2)
  if (allUsages.length <= 1) return 'keep'
  let seen = 0
  const collapsed = filterProtoWireFields(retryBytes, (f, wt) => {
    if (f === 2 && wt === 2) {
      seen++
      return seen === 1 ? 'keep' : 'drop'
    }
    return 'keep'
  })
  return collapsed?.changed ? encodeProtoBytesField(fieldNumber, collapsed.bytes) : 'keep'
}

// In shared managed-acp mode, ccusage scans both antigravity-acp and antigravity while Cockpit scans only antigravity.
// Primary step usages and step-linked/ID-bearing generation usages always deduplicate across roots in ccusage;
// strip only non-deduplicable retry submessages (and unlinked ID-less gen_metadata primary usage ignored by Cockpit) in the staged copy.
// Proto group wire types (3/4) are deprecated in proto3; filterProtoWireFields conservatively returns null on them.
function sanitizeSharedManagedStagedDb(tempDb: string): void {
  const conn = openSqlite(tempDb, { timeoutMs: 2000 })
  try {
    conn.exec('BEGIN EXCLUSIVE')
    const tables = transcriptTables(conn)
    if (tables.has('gen_metadata')) {
      const genCols = conn.prepare('PRAGMA table_info(gen_metadata)').all()
      const hasDataCol = genCols.some((col) => string(object(col).name) === 'data')
      const hasSizeCol = genCols.some((col) => string(object(col).name) === 'size')
      if (hasDataCol) {
        const rows = conn.prepare('SELECT rowid AS rid, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY rowid ASC').all()
        const updateGen = hasSizeCol
          ? conn.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE rowid = ?')
          : conn.prepare('UPDATE gen_metadata SET data = ? WHERE rowid = ?')
        for (const row of rows) {
          const rec = object(row)
          const rid = rec.rid
          if (!(rec.data instanceof Uint8Array) || (typeof rid !== 'number' && typeof rid !== 'bigint')) continue
          const hasStepIndices = genMetadataHasStepIndices(rec.data)
          const rewritten = filterProtoWireFields(rec.data, (fieldNum, wireType, _raw, payload) => {
            if (fieldNum !== 1 || wireType !== 2 || !payload) return 'keep'
            const allPrimary = protoWireAllBytes(payload, 4)
            // In ccusage (proto.rs:25, 269-277) field_bytes selects allPrimary[0], while standard protobuf/Cockpit selects allPrimary.at(-1).
            // When !hasStepIndices, Cockpit ignores gen_metadata completely; drop ALL field 4 occurrences whenever either selected entry lacks ID
            // so no overridden or secondary field 4 can ever resurface or diverge across roots.
            const firstPrimary = allPrimary[0]
            const lastPrimary = allPrimary.at(-1)
            const dropPrimary = !hasStepIndices && Boolean(
              (firstPrimary && modelUsageLacksIdentity(firstPrimary)) ||
              (lastPrimary && modelUsageLacksIdentity(lastPrimary))
            )
            let seenPrimary = 0
            const filteredChat = filterProtoWireFields(payload, (cf, cwt, _craw, cp) => {
              if (cf === 17 && cwt === 2 && cp) {
                return retryInfoLacksIdentity(cp) ? 'drop' : normalizeKeptRetryField(17, cp)
              }
              if (cf === 4 && cwt === 2) {
                if (dropPrimary) return 'drop'
                if (!hasStepIndices && allPrimary.length > 1) {
                  seenPrimary++
                  return seenPrimary === 1 ? 'keep' : 'drop'
                }
              }
              return 'keep'
            })
            if (!filteredChat) {
              const unsafe = protoWireAllBytes(payload, 17).some(retryInfoLacksIdentity) || dropPrimary
              return unsafe ? 'drop' : 'keep'
            }
            return filteredChat.changed ? encodeProtoBytesField(1, filteredChat.bytes) : 'keep'
          })
          if (rewritten?.changed) {
            if (hasSizeCol) updateGen.run(rewritten.bytes, rewritten.bytes.length, rid)
            else updateGen.run(rewritten.bytes, rid)
          }
        }
      }
    }
    if (tables.has('steps')) {
      const cols = conn.prepare('PRAGMA table_info(steps)').all()
      if (cols.some((col) => string(object(col).name) === 'metadata')) {
        const rows = conn.prepare('SELECT rowid AS rid, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY rowid ASC').all()
        const updateStep = conn.prepare('UPDATE steps SET metadata = ? WHERE rowid = ?')
        for (const row of rows) {
          const rec = object(row)
          const rid = rec.rid
          if (!(rec.metadata instanceof Uint8Array) || (typeof rid !== 'number' && typeof rid !== 'bigint')) continue
          const filteredStep = filterProtoWireFields(rec.metadata, (sf, swt, _sraw, sp) => {
            if (sf === 28 && swt === 2 && sp) {
              return retryInfoLacksIdentity(sp) ? 'drop' : normalizeKeptRetryField(28, sp)
            }
            return 'keep'
          })
          if (!filteredStep) {
            if (protoWireAllBytes(rec.metadata, 28).some(retryInfoLacksIdentity)) {
              updateStep.run(null, rid)
            }
          } else if (filteredStep.changed) {
            updateStep.run(filteredStep.bytes, rid)
          }
        }
      }
    }
    conn.exec('COMMIT')
  } finally {
    conn.close()
  }
}

function nonNegInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value)
  if (typeof value === 'string') {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return 0
}

function encodeTimestampProtoMs(tsMs: number): Uint8Array {
  const safeMs = Number.isFinite(tsMs) && tsMs > 0 ? Math.trunc(tsMs) : 1_000
  const secs = Math.max(1, Math.floor(safeMs / 1_000))
  const nanos = Math.max(0, (safeMs % 1_000) * 1_000_000)
  return nanos > 0
    ? concatProtoBytes([encodeProtoVarintField(1, secs), encodeProtoVarintField(2, nanos)])
    : encodeProtoVarintField(1, secs)
}

type ParsedTranscriptStep = {
  isUser: boolean
  isCompletedModel: boolean
  isRunning: boolean
  tsProto: Uint8Array
  contentText: string
  modelName: string
  hasTokens: boolean
  inputTokens: number
  visibleOutputTokens: number
  thinkingTokens: number
  billedOutput: number
  cacheReadTokens: number
  cacheWriteTokens: number
  msgId: string
  respId: string
}

type RawTranscriptEntry = {
  ord: number
  stepIndex: number | null
  rec: Record<string, unknown>
  parsed: ParsedTranscriptStep
  rawTs: string
  tsMs: number
}

async function readSingleTranscriptEntries(file: string): Promise<RawTranscriptEntry[]> {
  let raw = ''
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
  const entries: RawTranscriptEntry[] = []
  let ord = 0
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
    const rec = object(parsed)
    const rawIdx = rec.step_index
    const stepIndex = typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : null
    const rawTs = (string(rec.created_at) || string(rec.timestamp)).trim()
    const tsMs = rawTs ? Date.parse(rawTs) : Number.NaN
    entries.push({ ord: ord++, stepIndex, rec, parsed: parseTranscriptStepRecord(rec, 1_000), rawTs, tsMs })
  }
  return entries
}

function timestampsCompatible(a: RawTranscriptEntry, b: RawTranscriptEntry): boolean {
  if (!a.rawTs || !b.rawTs) return true
  if (Number.isFinite(a.tsMs) && Number.isFinite(b.tsMs)) return a.tsMs === b.tsMs
  return a.rawTs === b.rawTs
}

function tokensCompatibleForSameTurn(sa: ParsedTranscriptStep, sb: ParsedTranscriptStep, allowComplementary = false): boolean {
  if (!sa.hasTokens || !sb.hasTokens) return true
  const dimCompatible = (x: number, y: number): boolean => x === 0 || y === 0 || x === y
  if (
    !dimCompatible(sa.inputTokens, sb.inputTokens) ||
    !dimCompatible(sa.cacheReadTokens, sb.cacheReadTokens) ||
    !dimCompatible(sa.cacheWriteTokens, sb.cacheWriteTokens)
  ) {
    return false
  }
  let outputAlignedPositive = false
  if (sa.thinkingTokens > 0 && sb.thinkingTokens > 0) {
    if (sa.thinkingTokens !== sb.thinkingTokens || !dimCompatible(sa.visibleOutputTokens, sb.visibleOutputTokens)) {
      return false
    }
    outputAlignedPositive = true
  } else if (sa.thinkingTokens === 0 && sb.thinkingTokens === 0) {
    if (!dimCompatible(sa.billedOutput, sb.billedOutput)) return false
    outputAlignedPositive = sa.billedOutput > 0 && sa.billedOutput === sb.billedOutput
  } else {
    const p0 = sa.thinkingTokens === 0 ? sa : sb
    const p1 = sa.thinkingTokens === 0 ? sb : sa
    if (p0.billedOutput > 0 && p1.visibleOutputTokens > 0 && p0.billedOutput !== p1.billedOutput && p0.billedOutput !== p1.visibleOutputTokens) {
      return false
    }
    outputAlignedPositive = p0.billedOutput > 0 && (p0.billedOutput === p1.billedOutput || p0.billedOutput === p1.visibleOutputTokens)
  }
  if (allowComplementary) return true
  return (
    (sa.inputTokens > 0 && sa.inputTokens === sb.inputTokens) ||
    outputAlignedPositive ||
    (sa.cacheReadTokens > 0 && sa.cacheReadTokens === sb.cacheReadTokens) ||
    (sa.cacheWriteTokens > 0 && sa.cacheWriteTokens === sb.cacheWriteTokens)
  )
}

function sameTranscriptTurnHeuristic(a: RawTranscriptEntry, b: RawTranscriptEntry): boolean {
  if (a.stepIndex !== null && b.stepIndex !== null) return a.stepIndex === b.stepIndex
  const sa = a.parsed
  const sb = b.parsed
  if (sa.respId && sb.respId && sa.respId !== sb.respId) return false
  if (sa.msgId && sb.msgId && sa.msgId !== sb.msgId) return false
  if ((sa.respId && sb.respId === '' && sa.msgId && sb.msgId) || (sb.respId && sa.respId === '' && sb.msgId && sa.msgId)) {
    return false
  }
  if (sa.isUser !== sb.isUser || sa.isCompletedModel !== sb.isCompletedModel) return false
  if (sa.modelName && sb.modelName && sa.modelName !== sb.modelName) return false
  if (!timestampsCompatible(a, b)) return false
  const explicitSameTimestamp = Boolean(a.rawTs && b.rawTs)
  if (a.ord === b.ord) {
    if (sa.isCompletedModel && sa.hasTokens && sb.hasTokens) {
      return tokensCompatibleForSameTurn(sa, sb, true)
    }
    return true
  }
  if (sa.isCompletedModel && sa.hasTokens && sb.hasTokens) {
    return tokensCompatibleForSameTurn(sa, sb, explicitSameTimestamp)
  }
  if (sa.isUser && sa.contentText && sb.contentText) {
    return sa.contentText === sb.contentText
  }
  return false
}

function mergeTranscriptRecordPair(
  compRec: Record<string, unknown>,
  fullRec: Record<string, unknown>,
  resolvedIdx: number | null
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...compRec,
    ...fullRec,
    ...(resolvedIdx !== null ? { step_index: resolvedIdx } : {})
  }
  const compUsage = typeof compRec.usage === 'object' && compRec.usage !== null && !Array.isArray(compRec.usage)
    ? object(compRec.usage)
    : null
  const fullUsage = typeof fullRec.usage === 'object' && fullRec.usage !== null && !Array.isArray(fullRec.usage)
    ? object(fullRec.usage)
    : null
  const mergedUsage: Record<string, unknown> | null = compUsage || fullUsage
    ? { ...(compUsage ?? {}), ...(fullUsage ?? {}) }
    : null

  const applyPairGroup = (keys: readonly string[]) => {
    let anyTop = false
    let anyUsage = false
    let best = 0
    for (const key of keys) {
      if (compRec[key] !== undefined || fullRec[key] !== undefined) anyTop = true
      if (compUsage?.[key] !== undefined || fullUsage?.[key] !== undefined) anyUsage = true
      best = Math.max(
        best,
        nonNegInt(compRec[key]),
        nonNegInt(fullRec[key]),
        nonNegInt(compUsage?.[key]),
        nonNegInt(fullUsage?.[key])
      )
    }
    if (anyTop || best > 0) {
      for (const key of keys) {
        if (compRec[key] !== undefined || fullRec[key] !== undefined || key === keys[0]) {
          merged[key] = best
        }
      }
    }
    if (mergedUsage && anyUsage) {
      for (const key of keys) {
        if (compUsage?.[key] !== undefined || fullUsage?.[key] !== undefined) {
          mergedUsage[key] = best
        }
      }
    }
  }

  applyPairGroup(['input_tokens'])
  applyPairGroup(['output_tokens'])
  applyPairGroup(['thinking_tokens', 'reasoning_tokens'])
  applyPairGroup(['cache_read_tokens'])
  applyPairGroup(['cache_write_tokens', 'cache_creation_tokens'])

  const compHasRespOut =
    (compRec.response_output_tokens !== undefined && compRec.response_output_tokens !== null) ||
    (compUsage?.response_output_tokens !== undefined && compUsage.response_output_tokens !== null)
  const fullHasRespOut =
    (fullRec.response_output_tokens !== undefined && fullRec.response_output_tokens !== null) ||
    (fullUsage?.response_output_tokens !== undefined && fullUsage.response_output_tokens !== null)
  const hasRespOut = compHasRespOut || fullHasRespOut
  if (hasRespOut) {
    const bestRespOut = Math.max(
      nonNegInt(compRec.response_output_tokens),
      nonNegInt(compUsage?.response_output_tokens),
      nonNegInt(fullRec.response_output_tokens),
      nonNegInt(fullUsage?.response_output_tokens)
    )
    const compOut = Math.max(nonNegInt(compRec.output_tokens), nonNegInt(compUsage?.output_tokens))
    const fullOut = Math.max(nonNegInt(fullRec.output_tokens), nonNegInt(fullUsage?.output_tokens))
    const bestOut = nonNegInt(merged.output_tokens)
    const bestThink = Math.max(nonNegInt(merged.thinking_tokens), nonNegInt(merged.reasoning_tokens))
    const compSuppliedBestOutWithoutResp = compOut === bestOut && !compHasRespOut
    const fullSuppliedBestOutWithoutResp = fullOut === bestOut && !fullHasRespOut
    if (bestRespOut === 0 && bestOut > bestThink && (compSuppliedBestOutWithoutResp || fullSuppliedBestOutWithoutResp)) {
      delete merged.response_output_tokens
      if (mergedUsage) delete mergedUsage.response_output_tokens
    } else {
      merged.response_output_tokens = bestRespOut
      if (mergedUsage && (compUsage?.response_output_tokens !== undefined || fullUsage?.response_output_tokens !== undefined)) {
        mergedUsage.response_output_tokens = bestRespOut
      }
    }
  }
  if (mergedUsage) merged.usage = mergedUsage
  for (const strKey of [
    'model',
    'response_model',
    'friendly_model',
    'message_id',
    'response_id',
    'created_at',
    'timestamp',
    'content',
    'text',
    'type',
    'source',
    'status'
  ] as const) {
    if (!string(merged[strKey]).trim() && string(compRec[strKey]).trim()) {
      merged[strKey] = compRec[strKey]
    }
  }
  return merged
}

function normalizedTsBucketKey(entry: RawTranscriptEntry): string {
  if (!entry.rawTs) return ''
  return Number.isFinite(entry.tsMs) ? `ms:${entry.tsMs}` : `raw:${entry.rawTs}`
}

function uniqueStrings(items: readonly string[]): string[] {
  return [...new Set(items)]
}

function entryIdMask(entry: RawTranscriptEntry): number {
  return (entry.stepIndex !== null ? 1 : 0) | (entry.parsed.respId ? 2 : 0) | (entry.parsed.msgId ? 4 : 0)
}

function fullOutputThinkingTags(sb: ParsedTranscriptStep): string[] {
  if (sb.thinkingTokens === 0) {
    return uniqueStrings([
      `ot:${sb.billedOutput}:0`,
      'ot:ANY:0',
      'ot:NO_VIS:ANY_THINK',
      ...(sb.billedOutput === 0 ? ['ot:0:ANY_THINK'] : [])
    ])
  }
  return uniqueStrings([
    `ot:${sb.visibleOutputTokens}:${sb.thinkingTokens}`,
    ...(sb.visibleOutputTokens > 0 ? [`ot:0:${sb.thinkingTokens}`] : []),
    `ot:ANY_VIS:${sb.thinkingTokens}`,
    ...(sb.visibleOutputTokens === 0 ? ['ot:NO_VIS:HAS_THINK'] : []),
    'ot:ANY:0',
    `ot:${sb.billedOutput}:0`,
    ...(sb.visibleOutputTokens > 0 && sb.visibleOutputTokens !== sb.billedOutput ? [`ot:${sb.visibleOutputTokens}:0`] : [])
  ])
}

function compactOutputThinkingQueries(sa: ParsedTranscriptStep): Array<{ tag: string; positive: boolean }> {
  if (sa.thinkingTokens === 0) {
    if (sa.billedOutput === 0) {
      return [{ tag: 'ot:ANY:0', positive: false }]
    }
    return [
      { tag: `ot:${sa.billedOutput}:0`, positive: true },
      { tag: 'ot:0:0', positive: false },
      { tag: 'ot:NO_VIS:HAS_THINK', positive: false }
    ]
  }
  if (sa.visibleOutputTokens === 0) {
    return [
      { tag: `ot:ANY_VIS:${sa.thinkingTokens}`, positive: true },
      { tag: 'ot:NO_VIS:ANY_THINK', positive: false }
    ]
  }
  const out: Array<{ tag: string; positive: boolean }> = [
    { tag: `ot:${sa.visibleOutputTokens}:${sa.thinkingTokens}`, positive: true },
    { tag: `ot:0:${sa.thinkingTokens}`, positive: true },
    { tag: `ot:${sa.billedOutput}:0`, positive: true }
  ]
  if (sa.visibleOutputTokens !== sa.billedOutput) {
    out.push({ tag: `ot:${sa.visibleOutputTokens}:0`, positive: true })
  }
  out.push({ tag: 'ot:0:0', positive: false })
  return out
}

async function readTranscriptStepRecordsSplit(
  transcriptFile: string,
  transcriptFullFile: string
): Promise<{ indexed: Map<number, Record<string, unknown>>; unindexed: Array<Record<string, unknown>> }> {
  const [compactEntries, fullEntries] = await Promise.all([
    readSingleTranscriptEntries(transcriptFile),
    readSingleTranscriptEntries(transcriptFullFile)
  ])
  const usedFull = new Set<number>()
  const matchedFullForComp = new Map<number, number>()
  const bucketsOfFull: Array<Array<Set<number>>> = Array.from({ length: fullEntries.length }, () => [])

  const addBucket = (map: Map<string, Set<number>>, key: string, idx: number): void => {
    let set = map.get(key)
    if (!set) {
      set = new Set<number>()
      map.set(key, set)
    }
    if (!set.has(idx)) {
      set.add(idx)
      bucketsOfFull[idx]!.push(set)
    }
  }

  const peekBucket = (map: Map<string, Set<number>>, key: string): number => {
    const set = map.get(key)
    if (!set || set.size === 0) return -1
    const first = set.values().next()
    return first.done ? -1 : first.value
  }

  const markUsed = (idx: number): void => {
    usedFull.add(idx)
    const sets = bucketsOfFull[idx]!
    for (const s of sets) s.delete(idx)
    sets.length = 0
  }

  const fullByStep = new Map<string, Set<number>>()
  const fullByRespId = new Map<string, Set<number>>()
  const fullByMsgId = new Map<string, Set<number>>()
  const fullByOrd = new Map<number, number>()
  for (let i = 0; i < fullEntries.length; i++) {
    const f = fullEntries[i]!
    fullByOrd.set(f.ord, i)
    if (f.stepIndex !== null) {
      addBucket(fullByStep, String(f.stepIndex), i)
    }
    if (f.parsed.respId) {
      addBucket(fullByRespId, `any|${f.parsed.respId}`, i)
      if (f.stepIndex === null) {
        addBucket(fullByRespId, `nullStep|${f.parsed.respId}`, i)
      }
    }
    if (f.parsed.msgId) {
      const sSlots = f.stepIndex === null ? ['any', 'null'] : ['any']
      const rSlots = !f.parsed.respId ? ['any', 'empty'] : ['any']
      for (const ss of sSlots) {
        for (const rs of rSlots) {
          addBucket(fullByMsgId, `s:${ss}|r:${rs}|${f.parsed.msgId}`, i)
        }
      }
    }
  }

  // Pass 1: Strictly O(n) exact matching on explicit step_index, response_id, or message_id with zero probe cap or rescanning.
  for (let ci = 0; ci < compactEntries.length; ci++) {
    const comp = compactEntries[ci]!
    let fi = -1
    if (comp.stepIndex !== null) {
      fi = peekBucket(fullByStep, String(comp.stepIndex))
    }
    if (fi === -1 && comp.parsed.respId) {
      fi = peekBucket(fullByRespId, `${comp.stepIndex === null ? 'any' : 'nullStep'}|${comp.parsed.respId}`)
    }
    if (fi === -1 && comp.parsed.msgId) {
      const sSlot = comp.stepIndex === null ? 'any' : 'null'
      const rSlot = !comp.parsed.respId ? 'any' : 'empty'
      fi = peekBucket(fullByMsgId, `s:${sSlot}|r:${rSlot}|${comp.parsed.msgId}`)
    }
    if (fi !== -1) {
      markUsed(fi)
      matchedFullForComp.set(ci, fi)
    }
  }

  // Pass 2: Strictly O(n) exact-equivalence-set matching (every candidate Set contains only unused, 100% compatible entries).
  const fullHeuristic = new Map<string, Set<number>>()
  for (let i = 0; i < fullEntries.length; i++) {
    if (usedFull.has(i)) continue
    const f = fullEntries[i]!
    const sb = f.parsed
    const idMask = entryIdMask(f)
    const mSlots = uniqueStrings([`m:${sb.modelName}`, 'm:ANY'])
    const tKey = normalizedTsBucketKey(f)
    const tSlots = uniqueStrings([`t:${tKey}`, 't:ANY'])
    if (sb.isCompletedModel && sb.hasTokens) {
      const d0Slots = uniqueStrings([String(sb.inputTokens), 'ANY'])
      const otSlots = fullOutputThinkingTags(sb)
      const d3Slots = uniqueStrings([String(sb.cacheReadTokens), 'ANY'])
      const d4Slots = uniqueStrings([String(sb.cacheWriteTokens), 'ANY'])
      for (const ms of mSlots) {
        for (const ts of tSlots) {
          for (const d0 of d0Slots) {
            for (const ot of otSlots) {
              for (const d3 of d3Slots) {
                for (const d4 of d4Slots) {
                  addBucket(fullHeuristic, `cm|${idMask}|${ms}|${ts}|${d0}|${ot}|${d3}|${d4}`, i)
                }
              }
            }
          }
        }
      }
    } else if (sb.isUser && sb.contentText) {
      for (const ms of mSlots) {
        for (const ts of tSlots) {
          addBucket(fullHeuristic, `cu|${idMask}|${ms}|${ts}|${sb.contentText}`, i)
        }
      }
    }
  }

  const pickBestFromKeys = (keys: readonly string[]): number => {
    let best = -1
    for (const k of keys) {
      const cand = peekBucket(fullHeuristic, k)
      if (cand !== -1 && (best === -1 || cand < best)) {
        best = cand
      }
    }
    return best
  }

  for (let ci = 0; ci < compactEntries.length; ci++) {
    if (matchedFullForComp.has(ci)) continue
    const comp = compactEntries[ci]!
    let fi = -1
    const sameOrdIdx = fullByOrd.get(comp.ord)
    if (sameOrdIdx !== undefined && !usedFull.has(sameOrdIdx) && sameTranscriptTurnHeuristic(comp, fullEntries[sameOrdIdx]!)) {
      fi = sameOrdIdx
    }
    const sa = comp.parsed
    const cMask = entryIdMask(comp)
    const compatIdMasks: number[] = []
    for (let fm = 0; fm < 8; fm++) {
      if ((fm & cMask) === 0) compatIdMasks.push(fm)
    }
    const mChoices = sa.modelName ? [`m:${sa.modelName}`, 'm:'] : ['m:ANY']
    const tKey = normalizedTsBucketKey(comp)
    const exactTsSlots = tKey ? [`t:${tKey}`] : []
    const fallbackTsSlots = tKey ? ['t:'] : ['t:ANY']

    if (fi === -1 && sa.isCompletedModel && sa.hasTokens) {
      const d0Q = sa.inputTokens > 0
        ? [{ val: String(sa.inputTokens), pos: true }, { val: '0', pos: false }]
        : [{ val: 'ANY', pos: false }]
      const otQ = compactOutputThinkingQueries(sa)
      const d3Q = sa.cacheReadTokens > 0
        ? [{ val: String(sa.cacheReadTokens), pos: true }, { val: '0', pos: false }]
        : [{ val: 'ANY', pos: false }]
      const d4Q = sa.cacheWriteTokens > 0
        ? [{ val: String(sa.cacheWriteTokens), pos: true }, { val: '0', pos: false }]
        : [{ val: 'ANY', pos: false }]

      const positiveTokTuples: string[] = []
      const complementaryTokTuples: string[] = []
      for (const d0 of d0Q) {
        for (const ot of otQ) {
          for (const d3 of d3Q) {
            for (const d4 of d4Q) {
              const sig = `${d0.val}|${ot.tag}|${d3.val}|${d4.val}`
              if (d0.pos || ot.positive || d3.pos || d4.pos) {
                positiveTokTuples.push(sig)
              } else {
                complementaryTokTuples.push(sig)
              }
            }
          }
        }
      }

      if (exactTsSlots.length > 0) {
        const tier1Keys: string[] = []
        for (const fm of compatIdMasks) {
          for (const ms of mChoices) {
            for (const ts of exactTsSlots) {
              for (const tok of positiveTokTuples) tier1Keys.push(`cm|${fm}|${ms}|${ts}|${tok}`)
              for (const tok of complementaryTokTuples) tier1Keys.push(`cm|${fm}|${ms}|${ts}|${tok}`)
            }
          }
        }
        fi = pickBestFromKeys(tier1Keys)
      }
      if (fi === -1 && positiveTokTuples.length > 0) {
        const tier2Keys: string[] = []
        for (const fm of compatIdMasks) {
          for (const ms of mChoices) {
            for (const ts of fallbackTsSlots) {
              for (const tok of positiveTokTuples) tier2Keys.push(`cm|${fm}|${ms}|${ts}|${tok}`)
            }
          }
        }
        fi = pickBestFromKeys(tier2Keys)
      }
    }
    if (fi === -1 && sa.isUser && sa.contentText) {
      if (exactTsSlots.length > 0) {
        const uTier1: string[] = []
        for (const fm of compatIdMasks) {
          for (const ms of mChoices) {
            for (const ts of exactTsSlots) uTier1.push(`cu|${fm}|${ms}|${ts}|${sa.contentText}`)
          }
        }
        fi = pickBestFromKeys(uTier1)
      }
      if (fi === -1) {
        const uTier2: string[] = []
        for (const fm of compatIdMasks) {
          for (const ms of mChoices) {
            for (const ts of fallbackTsSlots) uTier2.push(`cu|${fm}|${ms}|${ts}|${sa.contentText}`)
          }
        }
        fi = pickBestFromKeys(uTier2)
      }
    }
    if (fi !== -1) {
      markUsed(fi)
      matchedFullForComp.set(ci, fi)
    }
  }

  const combined: Array<{ stepIndex: number | null; rec: Record<string, unknown> }> = []
  for (let ci = 0; ci < compactEntries.length; ci++) {
    const comp = compactEntries[ci]!
    const fi = matchedFullForComp.get(ci)
    if (fi !== undefined) {
      const full = fullEntries[fi]!
      const resolvedIdx = full.stepIndex ?? comp.stepIndex
      combined.push({
        stepIndex: resolvedIdx,
        rec: mergeTranscriptRecordPair(comp.rec, full.rec, resolvedIdx)
      })
    } else {
      combined.push({ stepIndex: comp.stepIndex, rec: comp.rec })
    }
  }
  for (let i = 0; i < fullEntries.length; i++) {
    if (!usedFull.has(i)) {
      const full = fullEntries[i]!
      combined.push({ stepIndex: full.stepIndex, rec: full.rec })
    }
  }

  const indexed = new Map<number, Record<string, unknown>>()
  const unindexed: Array<Record<string, unknown>> = []
  for (const item of combined) {
    if (item.stepIndex !== null) {
      indexed.set(item.stepIndex, item.rec)
    } else {
      unindexed.push(item.rec)
    }
  }
  return { indexed, unindexed }
}

async function readTranscriptStepRecords(
  transcriptFile: string,
  transcriptFullFile: string,
  minSyntheticIdx = 0
): Promise<Map<number, Record<string, unknown>>> {
  const { indexed, unindexed } = await readTranscriptStepRecordsSplit(transcriptFile, transcriptFullFile)
  const merged = new Map<number, Record<string, unknown>>(indexed)
  let maxIndexed = minSyntheticIdx - 1
  for (const idx of indexed.keys()) {
    if (idx > maxIndexed) maxIndexed = idx
  }
  let nextSyntheticIdx = maxIndexed + 1
  for (const rec of unindexed) {
    merged.set(nextSyntheticIdx++, rec)
  }
  return merged
}

// Match AGY transcript JSONL semantics verified in Cockpit (scanner.rs:1050-1062) and CC Switch (session_usage_agy.rs:335-346):
// raw output_tokens includes thinking_tokens whenever rawOut >= thinkingTokens unless response_output_tokens is explicitly given.
function parseTranscriptStepRecord(rec: Record<string, unknown>, fallbackMtimeMs: number): ParsedTranscriptStep {
  const statusText = string(rec.status).toUpperCase()
  const sourceText = string(rec.source).toUpperCase()
  const typeText = string(rec.type).toUpperCase()
  const rawTs = string(rec.created_at) || string(rec.timestamp)
  const parsedTs = rawTs ? Date.parse(rawTs) : Number.NaN
  const tsMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : (fallbackMtimeMs > 0 ? fallbackMtimeMs : Date.now())
  const tsProto = encodeTimestampProtoMs(tsMs)

  const usageObj = typeof rec.usage === 'object' && rec.usage !== null && !Array.isArray(rec.usage) ? object(rec.usage) : null
  const inputTokens = Math.max(nonNegInt(rec.input_tokens), nonNegInt(usageObj?.input_tokens))
  const rawOut = Math.max(nonNegInt(rec.output_tokens), nonNegInt(usageObj?.output_tokens))
  const thinkingTokens = Math.max(
    nonNegInt(rec.thinking_tokens),
    nonNegInt(rec.reasoning_tokens),
    nonNegInt(usageObj?.thinking_tokens),
    nonNegInt(usageObj?.reasoning_tokens)
  )
  const hasExplicitRespOut =
    (rec.response_output_tokens !== undefined && rec.response_output_tokens !== null) ||
    (usageObj?.response_output_tokens !== undefined && usageObj.response_output_tokens !== null)
  const visibleOutputTokens = hasExplicitRespOut
    ? Math.max(nonNegInt(rec.response_output_tokens), nonNegInt(usageObj?.response_output_tokens))
    : (thinkingTokens > 0 && rawOut >= thinkingTokens ? rawOut - thinkingTokens : rawOut)
  const billedOutput = visibleOutputTokens + thinkingTokens
  const cacheReadTokens = Math.max(nonNegInt(rec.cache_read_tokens), nonNegInt(usageObj?.cache_read_tokens))
  const cacheWriteTokens = Math.max(
    nonNegInt(rec.cache_write_tokens),
    nonNegInt(rec.cache_creation_tokens),
    nonNegInt(usageObj?.cache_write_tokens),
    nonNegInt(usageObj?.cache_creation_tokens)
  )
  const hasTokens = (inputTokens + billedOutput + cacheReadTokens + cacheWriteTokens) > 0
  const contentText = string(rec.content) || string(rec.text)
  const modelName = (string(rec.model) || string(rec.response_model) || string(rec.friendly_model)).trim()
  const msgId = string(rec.message_id ?? usageObj?.message_id).trim()
  const respId = string(rec.response_id ?? usageObj?.response_id).trim()
  const isUser = sourceText === 'USER' || typeText === 'USER_INPUT' || typeText === 'USER_MESSAGE'
  const isRunning = statusText === 'RUNNING' || statusText === 'PENDING'
  const isCompletedModel = !isUser && !isRunning && (typeText === 'PLANNER_RESPONSE' || hasTokens)

  return {
    isUser,
    isCompletedModel,
    isRunning,
    tsProto,
    contentText,
    modelName,
    hasTokens,
    inputTokens,
    visibleOutputTokens,
    thinkingTokens,
    billedOutput,
    cacheReadTokens,
    cacheWriteTokens,
    msgId,
    respId
  }
}

function buildStepUsageField(step: ParsedTranscriptStep): Uint8Array {
  const usageParts: Uint8Array[] = [
    encodeProtoVarintField(2, step.inputTokens),
    encodeProtoVarintField(3, step.billedOutput),
    encodeProtoVarintField(4, step.cacheWriteTokens),
    encodeProtoVarintField(5, step.cacheReadTokens),
    encodeProtoVarintField(9, step.thinkingTokens),
    encodeProtoVarintField(10, step.visibleOutputTokens),
    ...(step.msgId ? [encodeProtoStringField(7, step.msgId)] : []),
    ...(step.respId ? [encodeProtoStringField(11, step.respId)] : [])
  ]
  return encodeProtoBytesField(9, concatProtoBytes(usageParts))
}

function buildGenMetadataModelBlob(modelName: string, stepIdx: number): Uint8Array {
  const chatModel = concatProtoBytes([
    encodeProtoStringField(19, modelName),
    encodeProtoStringField(21, modelName)
  ])
  return concatProtoBytes([
    encodeProtoBytesField(1, chatModel),
    encodeProtoVarintField(2, stepIdx)
  ])
}

// Synthesize a standalone SQLite trajectory DB from transcript JSONL when a session has logs but no valid .db,
// so Cockpit, CC Switch (native_models), and ccusage all read exact usage and per-step ModelInfo via transactional SQLite.
async function synthesizeDbFromTranscripts(
  sessionId: string,
  transcriptFile: string,
  transcriptFullFile: string,
  tempDb: string,
  fallbackMtimeMs: number
): Promise<boolean> {
  const stepRecords = await readTranscriptStepRecords(transcriptFile, transcriptFullFile)
  if (stepRecords.size === 0) return false

  await mkdir(path.dirname(tempDb), { recursive: true })
  const conn = openSqlite(tempDb, { timeoutMs: 2000 })
  try {
    conn.exec('PRAGMA journal_mode = DELETE')
    conn.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL,
        status INTEGER NOT NULL,
        step_payload BLOB,
        metadata BLOB
      );
      CREATE TABLE gen_metadata (
        idx INTEGER PRIMARY KEY,
        data BLOB,
        size INTEGER NOT NULL
      );
    `)
    conn.exec('BEGIN IMMEDIATE')
    const insertStep = conn.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
    const insertGen = conn.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')

    const ordered = [...stepRecords.entries()].sort((a, b) => a[0] - b[0])
    let inserted = 0
    let nextGenIdx = 1
    for (const [idx, rec] of ordered) {
      const step = parseTranscriptStepRecord(rec, fallbackMtimeMs)
      if (step.isUser) {
        const payload = concatProtoBytes([
          encodeProtoBytesField(5, encodeProtoBytesField(1, step.tsProto)),
          encodeProtoBytesField(19, encodeProtoStringField(1, step.contentText))
        ])
        insertStep.run(idx, 14, 3, payload, encodeProtoBytesField(1, step.tsProto))
        inserted++
        continue
      }

      if (step.isCompletedModel) {
        const metaParts: Uint8Array[] = [encodeProtoBytesField(1, step.tsProto)]
        if (step.hasTokens) {
          metaParts.push(buildStepUsageField(step))
        }
        if (step.modelName) {
          // Field 24 (ModelInfo.model on field 12) supplies per-step model to ccusage; field 20 + gen_metadata supplies Cockpit & CC Switch.
          metaParts.push(encodeProtoBytesField(24, encodeProtoStringField(12, step.modelName)))
          const genIdx = Math.max(nextGenIdx, idx + 1)
          nextGenIdx = genIdx + 1
          const genRef = concatProtoBytes([
            encodeProtoVarintField(3, genIdx),
            encodeProtoStringField(4, sessionId)
          ])
          metaParts.push(encodeProtoBytesField(20, genRef))
          const genBlob = buildGenMetadataModelBlob(step.modelName, idx)
          insertGen.run(genIdx, genBlob, genBlob.length)
        }
        const payload = step.contentText ? encodeProtoBytesField(20, encodeProtoStringField(1, step.contentText)) : Buffer.alloc(0)
        insertStep.run(idx, 15, 3, payload, concatProtoBytes(metaParts))
        inserted++
        continue
      }

      insertStep.run(idx, 1, step.isRunning ? 2 : 3, Buffer.alloc(0), encodeProtoBytesField(1, step.tsProto))
      inserted++
    }
    conn.exec('COMMIT')
    return inserted > 0
  } catch (error) {
    try { conn.exec('ROLLBACK') } catch { /* Closed right below. */ }
    conn.close()
    await rm(tempDb, { force: true }).catch(() => {})
    throw error
  } finally {
    try { conn.close() } catch { /* Already closed. */ }
  }
}

function stepMetaHasCanonicalSingleTimestamp(meta: Uint8Array): boolean {
  const allTs = protoWireAllBytes(meta, 1)
  return allTs.length === 1 && protoPositiveTokenVarint(allTs[0]!, 1)
}

function rewriteStepMetadataForAllReaders(options: {
  prevMeta: Uint8Array | null
  tsFallbackProto: Uint8Array
  usagePayload: Uint8Array | null
  modelName: string
  genRefPayload: Uint8Array | null
}): Uint8Array {
  const { prevMeta, tsFallbackProto, usagePayload, modelName, genRefPayload } = options
  const needRewriteTs = !prevMeta || prevMeta.length === 0 || !stepMetaHasCanonicalSingleTimestamp(prevMeta)
  let chosenTs = tsFallbackProto
  if (needRewriteTs && prevMeta && prevMeta.length > 0) {
    const lastTs = protoWireLastBytes(prevMeta, 1)
    const firstTs = protoWireFirstBytes(prevMeta, 1)
    if (lastTs && protoPositiveTokenVarint(lastTs, 1)) chosenTs = lastTs
    else if (firstTs && protoPositiveTokenVarint(firstTs, 1)) chosenTs = firstTs
  }
  let cleanedPrev: Uint8Array | null = null
  if (prevMeta && prevMeta.length > 0) {
    if (usagePayload || needRewriteTs) {
      // Strip existing field 9 (when replacing/canonicalizing usage) and invalid/duplicate field 1 timestamps so FIRST and LAST readers agree.
      const stripped = filterProtoWireFields(prevMeta, (f, wt) => {
        if (usagePayload && f === 9 && wt === 2) return 'drop'
        if (needRewriteTs && f === 1 && wt === 2) return 'drop'
        return 'keep'
      })
      cleanedPrev = stripped ? stripped.bytes : null
    } else {
      cleanedPrev = prevMeta
    }
  }

  const parts: Uint8Array[] = []
  if (needRewriteTs) {
    parts.push(encodeProtoBytesField(1, chosenTs))
  }
  if (cleanedPrev && cleanedPrev.length > 0) {
    parts.push(cleanedPrev)
  }
  if (usagePayload) {
    parts.push(encodeProtoBytesField(9, usagePayload))
  }
  if (modelName && (!cleanedPrev || !protoWireFirstBytes(cleanedPrev, 24))) {
    parts.push(encodeProtoBytesField(24, encodeProtoStringField(12, modelName)))
  }
  if (genRefPayload && (!cleanedPrev || !protoWireFirstBytes(cleanedPrev, 20))) {
    parts.push(encodeProtoBytesField(20, genRefPayload))
  }
  return concatProtoBytes(parts)
}

function mergeModelUsageSubmessages(usages: readonly Uint8Array[]): Uint8Array {
  const tokenFields = new Map<number, number>()
  const stringFields = new Map<number, string>()
  const preservedRawSlices: Uint8Array[] = []
  const knownVarints = new Set([2, 3, 4, 5, 9, 10])
  const knownStrings = new Set([1, 7, 11, 12])

  for (const buf of usages) {
    let offset = 0
    while (offset < buf.length) {
      const start = offset
      const tag = readProtoVarintAt(buf, offset)
      if (!tag) break
      const wt = Number(tag.value & 7n)
      const fb = tag.value >> 3n
      if (fb <= 0n || fb > 0xffff_ffffn) break
      const fn = Number(fb)
      if (wt === 0) {
        const val = readProtoVarintAt(buf, tag.next)
        if (!val) break
        offset = val.next
        if (knownVarints.has(fn)) {
          const num = val.value <= 0x7fff_ffff_ffff_ffffn ? Number(val.value) : 0
          tokenFields.set(fn, num)
        } else {
          preservedRawSlices.push(buf.subarray(start, offset))
        }
      } else if (wt === 1) {
        if (tag.next + 8 > buf.length) break
        offset = tag.next + 8
        preservedRawSlices.push(buf.subarray(start, offset))
      } else if (wt === 2) {
        const len = readProtoVarintAt(buf, tag.next)
        if (!len || len.value > BigInt(buf.length - len.next)) break
        offset = len.next + Number(len.value)
        if (knownStrings.has(fn)) {
          const str = Buffer.from(buf.subarray(len.next, offset)).toString('utf8')
          stringFields.set(fn, str)
        } else {
          preservedRawSlices.push(buf.subarray(start, offset))
        }
      } else if (wt === 5) {
        if (tag.next + 4 > buf.length) break
        offset = tag.next + 4
        preservedRawSlices.push(buf.subarray(start, offset))
      } else {
        break
      }
    }
  }

  const outParts: Uint8Array[] = []
  for (const fn of [1, 7, 11, 12]) {
    const s = stringFields.get(fn)
    if (s) outParts.push(encodeProtoStringField(fn, s))
  }
  for (const fn of [2, 3, 4, 5, 9, 10]) {
    const v = tokenFields.get(fn)
    if (v !== undefined) outParts.push(encodeProtoVarintField(fn, v))
  }
  for (const raw of preservedRawSlices) outParts.push(raw)
  return concatProtoBytes(outParts)
}

function stripGenMetadataPrimaryUsage(genBlob: Uint8Array): Uint8Array | null {
  let modified = false
  const rewritten = filterProtoWireFields(genBlob, (f, wt, _raw, payload) => {
    if (f === 1 && wt === 2 && payload) {
      const strippedChat = filterProtoWireFields(payload, (cf, cwt) => (cf === 4 && cwt === 2 ? 'drop' : 'keep'))
      if (strippedChat?.changed) {
        modified = true
        return encodeProtoBytesField(1, strippedChat.bytes)
      }
    }
    return 'keep'
  })
  return modified && rewritten ? rewritten.bytes : null
}

function decodeUsageTokenCounters(usage: Uint8Array): {
  input: number
  billedOut: number
  cacheWrite: number
  cacheRead: number
  thinking: number
  visibleOut: number
} {
  const input = protoLastNumber(usage, 2) ?? 0
  const rawBilledOut = protoLastNumber(usage, 3) ?? 0
  const cacheWrite = protoLastNumber(usage, 4) ?? 0
  const cacheRead = protoLastNumber(usage, 5) ?? 0
  const thinking = protoLastNumber(usage, 9) ?? 0
  const rawVisibleOut = protoLastNumber(usage, 10)
  const billedOut = Math.max(rawBilledOut, (rawVisibleOut ?? 0) + thinking)
  const visibleOut = rawVisibleOut !== undefined && rawVisibleOut > 0
    ? rawVisibleOut
    : Math.max(0, billedOut - thinking)
  return { input, billedOut, cacheWrite, cacheRead, thinking, visibleOut }
}

function encodeUsageCountersPayload(counters: {
  input: number
  billedOut: number
  cacheWrite: number
  cacheRead: number
  thinking: number
  visibleOut: number
}): Uint8Array {
  return concatProtoBytes([
    encodeProtoVarintField(2, counters.input),
    encodeProtoVarintField(3, counters.billedOut),
    encodeProtoVarintField(4, counters.cacheWrite),
    encodeProtoVarintField(5, counters.cacheRead),
    encodeProtoVarintField(9, counters.thinking),
    encodeProtoVarintField(10, counters.visibleOut)
  ])
}

function decodeUsageTokenSignature(usage: Uint8Array): string {
  const c = decodeUsageTokenCounters(usage)
  return `${c.input}:${c.billedOut}:${c.thinking}:${c.cacheRead}:${c.cacheWrite}`
}

// Ensure every completed model step in the staged .db copy exposes consistent usage, timestamp, and per-step ModelInfo
// across Cockpit, CC Switch (which reads only steps.metadata field 9 + field 1 timestamp), and ccusage (which reads FIRST field 9):
// 1) Canonicalize multi-occurrence field 9 / field 1 and promote linked gen_metadata ModelUsage into steps.metadata;
// 2) Backfill missing model step usage from transcript JSONL without duplicating DB usage or writing model tokens onto non-model steps.
async function normalizeAndEnrichStagedDb(
  sessionId: string,
  transcriptFile: string,
  transcriptFullFile: string,
  tempDb: string,
  hasTranscripts: boolean,
  fallbackMtimeMs: number,
  sanitizeSharedUsage = false
): Promise<void> {
  if (!(await pathExists(tempDb))) return
  const splitTranscripts = hasTranscripts
    ? await readTranscriptStepRecordsSplit(transcriptFile, transcriptFullFile)
    : { indexed: new Map<number, Record<string, unknown>>(), unindexed: [] as Array<Record<string, unknown>> }

  const conn = openSqlite(tempDb, { timeoutMs: 2000 })
  try {
    const tables = transcriptTables(conn)
    if (!tables.has('steps')) return
    const stepColNames = new Set(conn.prepare('PRAGMA table_info(steps)').all().map((col) => string(object(col).name)))
    if (!['idx', 'step_type', 'status', 'step_payload'].every((col) => stepColNames.has(col))) return
    const hadMetadataCol = stepColNames.has('metadata')

    const existingSteps = new Map<number, Uint8Array | null>()
    const existingStepTypes = new Map<number, number>()
    const stepsWithCanonicalPositiveUsage = new Set<number>()
    const stepsNeedingUsageCanonicalization = new Map<number, Uint8Array>()
    const stepsNeedingZeroUsageCanonicalization = new Map<number, Uint8Array>()
    const stepEffectiveUsageBytes = new Map<number, Uint8Array>()
    const stepsNeedingTimestampOnly = new Set<number>()
    const existingUsageIds = new Set<string>()
    const existingDbUsageSignatures: Array<{ sig: string; model: string; claimed: boolean }> = []
    let maxDbStepIdx = -1
    let hasUnlinkedAnonGenUsage = false

    const collectUsageIds = (usage: Uint8Array): boolean => {
      let found = false
      for (const f of [7, 11, 12] as const) {
        const id = trimRustWhitespace(protoLastStrictUtf8Text(usage, f))
        if (id) {
          existingUsageIds.add(id)
          found = true
        }
      }
      return found
    }

    const stepQuery = hadMetadataCol ? 'SELECT idx, step_type, metadata FROM steps' : 'SELECT idx, step_type FROM steps'
    for (const row of conn.prepare(stepQuery).all()) {
      const rec = object(row)
      const idx = typeof rec.idx === 'number' ? rec.idx : (typeof rec.idx === 'bigint' ? Number(rec.idx) : -1)
      if (!Number.isInteger(idx) || idx < 0) continue
      if (idx > maxDbStepIdx) maxDbStepIdx = idx
      const stepType = typeof rec.step_type === 'number' ? rec.step_type : (typeof rec.step_type === 'bigint' ? Number(rec.step_type) : 0)
      existingStepTypes.set(idx, stepType)
      const meta = rec.metadata instanceof Uint8Array ? rec.metadata : null
      existingSteps.set(idx, meta)
      if (meta && stepType === 15) {
        const allField9 = protoWireAllBytes(meta, 9)
        const mergedField9 = allField9.length > 1 ? mergeModelUsageSubmessages(allField9) : allField9[0]
        if (mergedField9 && modelUsageHasPositiveTokens(mergedField9)) {
          collectUsageIds(mergedField9)
          stepEffectiveUsageBytes.set(idx, mergedField9)
          const modelInfoBytes = protoWireLastBytes(meta, 24)
          const stepModel = modelInfoBytes ? trimRustWhitespace(protoLastStrictUtf8Text(modelInfoBytes, 12)) : ''
          existingDbUsageSignatures.push({
            sig: decodeUsageTokenSignature(mergedField9),
            model: stepModel,
            claimed: false
          })
          if (allField9.length === 1) {
            stepsWithCanonicalPositiveUsage.add(idx)
            if (!stepMetaHasCanonicalSingleTimestamp(meta)) {
              stepsNeedingTimestampOnly.add(idx)
            }
          } else {
            stepsNeedingUsageCanonicalization.set(idx, mergedField9)
          }
        } else if (allField9.length > 1 && mergedField9 && allField9.some(modelUsageHasPositiveTokens)) {
          // A trailing field 9 explicitly zeroed an earlier positive field 9; rewrite if not superseded by step backfill.
          stepsNeedingZeroUsageCanonicalization.set(idx, mergedField9)
        }
      }
    }

    let nextGenIdx = 1
    let genHasIdxData = false
    let genHasSize = false
    const singleLinkedGenByStep = new Map<number, { gIdx: number; usageBytes: Uint8Array; modelName: string; tsProto: Uint8Array | null }>()
    const multiStepGenRows: Array<{
      gIdx: number
      rawBlob: Uint8Array
      linkedIndices: number[]
      usageBytes: Uint8Array
      hadUsageId: boolean
      modelName: string
      tsProto: Uint8Array | null
    }> = []
    const multiStepGenByStep = new Map<number, (typeof multiStepGenRows)[number]>()

    if (tables.has('gen_metadata')) {
      const genCols = new Set(conn.prepare('PRAGMA table_info(gen_metadata)').all().map((col) => string(object(col).name)))
      genHasIdxData = genCols.has('idx') && genCols.has('data')
      genHasSize = genCols.has('size')
      if (genHasIdxData) {
        for (const row of conn.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all()) {
          const rec = object(row)
          const gIdx = typeof rec.idx === 'number' ? rec.idx : (typeof rec.idx === 'bigint' ? Number(rec.idx) : 0)
          if (Number.isInteger(gIdx) && gIdx >= nextGenIdx) nextGenIdx = gIdx + 1
          if (!(rec.data instanceof Uint8Array)) continue
          const linkedIndices = extractGenMetadataStepIndices(rec.data)
          const chatModel = protoWireFirstBytes(rec.data, 1)
          if (!chatModel) continue
          const genModelName = trimRustWhitespace(
            protoLastStrictUtf8Text(chatModel, 19) || protoLastStrictUtf8Text(chatModel, 21)
          )
          const rawGenTs = protoWireFirstBytes(chatModel, 3)
          const genTsProto = rawGenTs && protoPositiveTokenVarint(rawGenTs, 1) ? rawGenTs : null
          const primaryUsages = protoWireAllBytes(chatModel, 4)
          const mergedGenUsage = primaryUsages.length > 1 ? mergeModelUsageSubmessages(primaryUsages) : primaryUsages[0]
          const positiveUsage = mergedGenUsage && modelUsageHasPositiveTokens(mergedGenUsage) ? mergedGenUsage : undefined
          if (!positiveUsage) continue
          const hadId = collectUsageIds(positiveUsage)
          if (linkedIndices.length === 1) {
            const linkedStep = linkedIndices[0]!
            singleLinkedGenByStep.set(linkedStep, {
              gIdx,
              usageBytes: positiveUsage,
              modelName: genModelName,
              tsProto: genTsProto
            })
            if (!stepsWithCanonicalPositiveUsage.has(linkedStep) && !stepsNeedingUsageCanonicalization.has(linkedStep)) {
              existingDbUsageSignatures.push({
                sig: decodeUsageTokenSignature(positiveUsage),
                model: genModelName,
                claimed: false
              })
            }
          } else if (linkedIndices.length > 1) {
            const entry = {
              gIdx,
              rawBlob: rec.data,
              linkedIndices,
              usageBytes: positiveUsage,
              hadUsageId: hadId,
              modelName: genModelName,
              tsProto: genTsProto
            }
            multiStepGenRows.push(entry)
            for (const sIdx of linkedIndices) multiStepGenByStep.set(sIdx, entry)
          } else if (!hadId) {
            hasUnlinkedAnonGenUsage = true
          }
        }
      }
    }

    const parsedIndexed = new Map<number, ParsedTranscriptStep>()
    let maxTranscriptIdx = maxDbStepIdx
    for (const [idx, rec] of [...splitTranscripts.indexed.entries()].sort((a, b) => a[0] - b[0])) {
      parsedIndexed.set(idx, parseTranscriptStepRecord(rec, fallbackMtimeMs))
      if (idx > maxTranscriptIdx) maxTranscriptIdx = idx
    }
    const parsedUnindexed = splitTranscripts.unindexed.map((rec) => parseTranscriptStepRecord(rec, fallbackMtimeMs))
    let nextFreshStepIdx = maxTranscriptIdx + 1

    const canAttachModelUsageToExistingStep = (idx: number): boolean =>
      !existingSteps.has(idx) || existingStepTypes.get(idx) === 15

    const matchesUnclaimedExistingDbUsage = (step: ParsedTranscriptStep): boolean => {
      const sig = `${step.inputTokens}:${step.billedOutput}:${step.thinkingTokens}:${step.cacheReadTokens}:${step.cacheWriteTokens}`
      const found = existingDbUsageSignatures.find((entry) =>
        !entry.claimed &&
        entry.sig === sig &&
        (!entry.model || !step.modelName || entry.model === step.modelName)
      )
      if (!found) return false
      found.claimed = true
      return true
    }

    type PlannedWrite = {
      idx: number
      exists: boolean
      contentText: string
      tsProto: Uint8Array
      usagePayload: Uint8Array | null
      modelName: string
      existingGenIdx: number | null
    }
    const plannedWrites: PlannedWrite[] = []
    const genBlobsToRewrite = new Map<number, Uint8Array>()
    const defaultTsProto = encodeTimestampProtoMs(fallbackMtimeMs > 0 ? fallbackMtimeMs : Date.now())

    // 1a) Collapse multi-occurrence field 9 usage in steps.metadata to a single field-merged canonical field 9:
    for (const [idx, canonicalUsage] of stepsNeedingUsageCanonicalization) {
      const trStep = parsedIndexed.get(idx)
      const genEntry = singleLinkedGenByStep.get(idx)
      plannedWrites.push({
        idx,
        exists: true,
        contentText: trStep?.contentText ?? '',
        tsProto: genEntry?.tsProto ?? trStep?.tsProto ?? defaultTsProto,
        usagePayload: canonicalUsage,
        modelName: genEntry?.modelName || trStep?.modelName || '',
        existingGenIdx: genEntry?.gIdx ?? null
      })
      stepsWithCanonicalPositiveUsage.add(idx)
    }

    // 1b) Ensure steps that already have canonical positive field 9 usage also carry a single valid field 1 timestamp:
    for (const idx of stepsNeedingTimestampOnly) {
      const trStep = parsedIndexed.get(idx)
      const genEntry = singleLinkedGenByStep.get(idx)
      plannedWrites.push({
        idx,
        exists: true,
        contentText: trStep?.contentText ?? '',
        tsProto: genEntry?.tsProto ?? trStep?.tsProto ?? defaultTsProto,
        usagePayload: null,
        modelName: genEntry?.modelName || trStep?.modelName || '',
        existingGenIdx: genEntry?.gIdx ?? null
      })
    }

    // 2) Promote single-step linked gen_metadata usage into steps.metadata when steps.metadata lacks positive usage:
    for (const [idx, genEntry] of singleLinkedGenByStep) {
      if (stepsWithCanonicalPositiveUsage.has(idx)) continue
      if (existingSteps.has(idx) && !canAttachModelUsageToExistingStep(idx)) continue
      const trStep = parsedIndexed.get(idx)
      plannedWrites.push({
        idx,
        exists: existingSteps.has(idx),
        contentText: trStep?.contentText ?? '',
        tsProto: genEntry.tsProto ?? trStep?.tsProto ?? defaultTsProto,
        usagePayload: genEntry.usageBytes,
        modelName: genEntry.modelName || trStep?.modelName || '',
        existingGenIdx: genEntry.gIdx
      })
      stepsWithCanonicalPositiveUsage.add(idx)
      stepEffectiveUsageBytes.set(idx, genEntry.usageBytes)
    }

    // 3a) Backfill remaining missing completed model steps from indexed transcript JSONL records (including multi-step gen_metadata rows):
    for (const [idx, step] of parsedIndexed) {
      if (!step.isCompletedModel || !step.hasTokens) continue
      if (stepsWithCanonicalPositiveUsage.has(idx)) continue
      const multiGen = multiStepGenByStep.get(idx)
      if (multiGen && sanitizeSharedUsage && multiGen.hadUsageId) {
        // Defer all linked steps to 2b so a single ID-bearing usage payload is promoted intact onto one step
        // and deduplicates 1:1 with sourceDb's gen_metadata in ccusage without minting an ID-less remainder step.
        continue
      }
      if (!multiGen && ((step.msgId && existingUsageIds.has(step.msgId)) || (step.respId && existingUsageIds.has(step.respId)))) {
        continue
      }
      if (!multiGen && hasUnlinkedAnonGenUsage && !step.msgId && !step.respId) continue
      let targetIdx = idx
      let targetExists = existingSteps.has(idx)
      if (targetExists && !canAttachModelUsageToExistingStep(idx)) {
        if (matchesUnclaimedExistingDbUsage(step)) continue
        targetIdx = nextFreshStepIdx++
        targetExists = false
      }
      const stepForUsage = multiGen && sanitizeSharedUsage && !multiGen.hadUsageId
        ? { ...step, msgId: '', respId: '' }
        : step
      const rawUsageField = buildStepUsageField(stepForUsage)
      const usagePayload = protoWireFirstBytes(rawUsageField, 9) ?? Buffer.alloc(0)
      const effectiveModel = step.modelName || multiGen?.modelName || ''
      plannedWrites.push({
        idx: targetIdx,
        exists: targetExists,
        contentText: step.contentText,
        tsProto: step.tsProto,
        usagePayload,
        modelName: effectiveModel,
        existingGenIdx: multiGen ? multiGen.gIdx : null
      })
      stepsWithCanonicalPositiveUsage.add(targetIdx)
      stepEffectiveUsageBytes.set(targetIdx, usagePayload)
      existingDbUsageSignatures.push({
        sig: `${step.inputTokens}:${step.billedOutput}:${step.thinkingTokens}:${step.cacheReadTokens}:${step.cacheWriteTokens}`,
        model: effectiveModel,
        claimed: false
      })
    }

    // 2b) Reconcile every multi-step gen_metadata row so total tokens are never under-counted when only a subset of linked steps had JSONL:
    for (const multiGen of multiStepGenRows) {
      const eligibleSteps = multiGen.linkedIndices.filter((sIdx) => canAttachModelUsageToExistingStep(sIdx))
      if (eligibleSteps.length === 0) continue

      const anyStepCovered = eligibleSteps.some((sIdx) => stepsWithCanonicalPositiveUsage.has(sIdx))
      if (!anyStepCovered) {
        const candidateStep = eligibleSteps.at(-1)!
        const trStep = parsedIndexed.get(candidateStep)
        plannedWrites.push({
          idx: candidateStep,
          exists: existingSteps.has(candidateStep),
          contentText: trStep?.contentText ?? '',
          tsProto: multiGen.tsProto ?? trStep?.tsProto ?? defaultTsProto,
          usagePayload: multiGen.usageBytes,
          modelName: multiGen.modelName || trStep?.modelName || '',
          existingGenIdx: multiGen.gIdx
        })
        stepsWithCanonicalPositiveUsage.add(candidateStep)
        stepEffectiveUsageBytes.set(candidateStep, multiGen.usageBytes)
        existingDbUsageSignatures.push({
          sig: decodeUsageTokenSignature(multiGen.usageBytes),
          model: multiGen.modelName,
          claimed: false
        })
        const strippedBlob = stripGenMetadataPrimaryUsage(multiGen.rawBlob)
        if (strippedBlob) genBlobsToRewrite.set(multiGen.gIdx, strippedBlob)
        continue
      }

      if (sanitizeSharedUsage && multiGen.hadUsageId) {
        // When sourceDb already had step-level usage on one of the linked steps alongside an ID-bearing gen_metadata row,
        // never synthesize an ID-less remainder step (which ccusage would add on top of sourceDb's response_id total).
        const multiGenIds: string[] = []
        for (const f of [7, 11, 12] as const) {
          const id = trimRustWhitespace(protoLastStrictUtf8Text(multiGen.usageBytes, f))
          if (id) multiGenIds.push(id)
        }
        const coveredStepHasMultiId = eligibleSteps.some((sIdx) => {
          const u = stepEffectiveUsageBytes.get(sIdx)
          if (!u) return false
          return ([7, 11, 12] as const).some((f) => {
            const id = trimRustWhitespace(protoLastStrictUtf8Text(u, f))
            return Boolean(id && multiGenIds.includes(id))
          })
        })
        if (coveredStepHasMultiId) {
          const strippedBlob = stripGenMetadataPrimaryUsage(multiGen.rawBlob)
          if (strippedBlob) genBlobsToRewrite.set(multiGen.gIdx, strippedBlob)
        } else {
          const uncoveredStep = [...eligibleSteps].reverse().find((sIdx) => !stepsWithCanonicalPositiveUsage.has(sIdx))
          if (uncoveredStep !== undefined) {
            const trStep = parsedIndexed.get(uncoveredStep)
            plannedWrites.push({
              idx: uncoveredStep,
              exists: existingSteps.has(uncoveredStep),
              contentText: trStep?.contentText ?? '',
              tsProto: multiGen.tsProto ?? trStep?.tsProto ?? defaultTsProto,
              usagePayload: multiGen.usageBytes,
              modelName: multiGen.modelName || trStep?.modelName || '',
              existingGenIdx: multiGen.gIdx
            })
            stepsWithCanonicalPositiveUsage.add(uncoveredStep)
            stepEffectiveUsageBytes.set(uncoveredStep, multiGen.usageBytes)
            const strippedBlob = stripGenMetadataPrimaryUsage(multiGen.rawBlob)
            if (strippedBlob) genBlobsToRewrite.set(multiGen.gIdx, strippedBlob)
          }
        }
        continue
      }

      const tot = decodeUsageTokenCounters(multiGen.usageBytes)
      let covIn = 0
      let covBilled = 0
      let covCacheW = 0
      let covCacheR = 0
      let covThink = 0
      let covVis = 0
      for (const sIdx of eligibleSteps) {
        const u = stepEffectiveUsageBytes.get(sIdx)
        if (!u) continue
        const c = decodeUsageTokenCounters(u)
        covIn += c.input
        covBilled += c.billedOut
        covCacheW += c.cacheWrite
        covCacheR += c.cacheRead
        covThink += c.thinking
        covVis += c.visibleOut
      }
      const remThink = Math.max(0, tot.thinking - covThink)
      const remVis = Math.max(0, tot.visibleOut - covVis)
      const remBilled = Math.max(Math.max(0, tot.billedOut - covBilled), remVis + remThink)
      const remIn = Math.max(0, tot.input - covIn)
      const remCacheW = Math.max(0, tot.cacheWrite - covCacheW)
      const remCacheR = Math.max(0, tot.cacheRead - covCacheR)
      if (remIn + remBilled + remCacheW + remCacheR + remThink + remVis > 0) {
        const uncoveredStep = [...eligibleSteps].reverse().find((sIdx) => !stepsWithCanonicalPositiveUsage.has(sIdx))
        if (uncoveredStep !== undefined) {
          const remPayload = encodeUsageCountersPayload({
            input: remIn,
            billedOut: remBilled,
            cacheWrite: remCacheW,
            cacheRead: remCacheR,
            thinking: remThink,
            visibleOut: remVis
          })
          const trStep = parsedIndexed.get(uncoveredStep)
          plannedWrites.push({
            idx: uncoveredStep,
            exists: existingSteps.has(uncoveredStep),
            contentText: trStep?.contentText ?? '',
            tsProto: multiGen.tsProto ?? trStep?.tsProto ?? defaultTsProto,
            usagePayload: remPayload,
            modelName: multiGen.modelName || trStep?.modelName || '',
            existingGenIdx: multiGen.gIdx
          })
          stepsWithCanonicalPositiveUsage.add(uncoveredStep)
          stepEffectiveUsageBytes.set(uncoveredStep, remPayload)
        } else {
          const lastEligible = eligibleSteps.at(-1)!
          const prevBytes = stepEffectiveUsageBytes.get(lastEligible)
          const prevCounters = prevBytes ? decodeUsageTokenCounters(prevBytes) : { input: 0, billedOut: 0, cacheWrite: 0, cacheRead: 0, thinking: 0, visibleOut: 0 }
          const combinedPayload = encodeUsageCountersPayload({
            input: prevCounters.input + remIn,
            billedOut: prevCounters.billedOut + remBilled,
            cacheWrite: prevCounters.cacheWrite + remCacheW,
            cacheRead: prevCounters.cacheRead + remCacheR,
            thinking: prevCounters.thinking + remThink,
            visibleOut: prevCounters.visibleOut + remVis
          })
          const existingWrite = plannedWrites.find((w) => w.idx === lastEligible)
          if (existingWrite) {
            existingWrite.usagePayload = combinedPayload
          } else {
            const trStep = parsedIndexed.get(lastEligible)
            plannedWrites.push({
              idx: lastEligible,
              exists: existingSteps.has(lastEligible),
              contentText: trStep?.contentText ?? '',
              tsProto: multiGen.tsProto ?? trStep?.tsProto ?? defaultTsProto,
              usagePayload: combinedPayload,
              modelName: multiGen.modelName || trStep?.modelName || '',
              existingGenIdx: multiGen.gIdx
            })
          }
          stepEffectiveUsageBytes.set(lastEligible, combinedPayload)
        }
      }
      const strippedBlob = stripGenMetadataPrimaryUsage(multiGen.rawBlob)
      if (strippedBlob) genBlobsToRewrite.set(multiGen.gIdx, strippedBlob)
    }

    // 1c) Rewrite any step where trailing field 9 explicitly zeroed an earlier positive field 9 and nothing backfilled it:
    for (const [idx, zeroedUsage] of stepsNeedingZeroUsageCanonicalization) {
      if (stepsWithCanonicalPositiveUsage.has(idx)) continue
      const trStep = parsedIndexed.get(idx)
      const genEntry = singleLinkedGenByStep.get(idx)
      plannedWrites.push({
        idx,
        exists: true,
        contentText: trStep?.contentText ?? '',
        tsProto: genEntry?.tsProto ?? trStep?.tsProto ?? defaultTsProto,
        usagePayload: zeroedUsage,
        modelName: genEntry?.modelName || trStep?.modelName || '',
        existingGenIdx: genEntry?.gIdx ?? null
      })
    }

    // 3b) Backfill unindexed transcript JSONL model records only when not already represented in DB steps:
    for (const step of parsedUnindexed) {
      if (!step.isCompletedModel || !step.hasTokens) continue
      if ((step.msgId && existingUsageIds.has(step.msgId)) || (step.respId && existingUsageIds.has(step.respId))) continue
      if (hasUnlinkedAnonGenUsage && !step.msgId && !step.respId) continue
      if (matchesUnclaimedExistingDbUsage(step)) continue
      const targetIdx = nextFreshStepIdx++
      const rawUsageField = buildStepUsageField(step)
      const usagePayload = protoWireFirstBytes(rawUsageField, 9) ?? Buffer.alloc(0)
      plannedWrites.push({
        idx: targetIdx,
        exists: false,
        contentText: step.contentText,
        tsProto: step.tsProto,
        usagePayload,
        modelName: step.modelName,
        existingGenIdx: null
      })
      stepsWithCanonicalPositiveUsage.add(targetIdx)
    }

    if (plannedWrites.length === 0 && genBlobsToRewrite.size === 0) return

    conn.exec('BEGIN IMMEDIATE')
    if (!hadMetadataCol) {
      conn.exec('ALTER TABLE steps ADD COLUMN metadata BLOB')
    }
    if (!tables.has('gen_metadata')) {
      conn.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL)')
      genHasIdxData = true
      genHasSize = true
    }
    if (genBlobsToRewrite.size > 0 && genHasIdxData) {
      const updateGen = genHasSize
        ? conn.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = ?')
        : conn.prepare('UPDATE gen_metadata SET data = ? WHERE idx = ?')
      for (const [gIdx, nextBlob] of genBlobsToRewrite) {
        if (genHasSize) updateGen.run(nextBlob, nextBlob.length, gIdx)
        else updateGen.run(nextBlob, gIdx)
      }
    }
    const updateStepMeta = conn.prepare('UPDATE steps SET metadata = ? WHERE idx = ?')
    const insertStep = conn.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
    const insertGen = genHasIdxData
      ? (genHasSize
          ? conn.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
          : conn.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)'))
      : null

    for (const write of plannedWrites) {
      const prevMeta = existingSteps.get(write.idx) ?? null
      let genRefPayload: Uint8Array | null = null
      if (write.modelName && (!prevMeta || !protoWireFirstBytes(prevMeta, 20))) {
        if (write.existingGenIdx !== null) {
          genRefPayload = concatProtoBytes([
            encodeProtoVarintField(3, write.existingGenIdx),
            encodeProtoStringField(4, sessionId)
          ])
        } else if (insertGen) {
          const genIdx = Math.max(nextGenIdx, write.idx + 1)
          nextGenIdx = genIdx + 1
          genRefPayload = concatProtoBytes([
            encodeProtoVarintField(3, genIdx),
            encodeProtoStringField(4, sessionId)
          ])
          const genBlob = buildGenMetadataModelBlob(write.modelName, write.idx)
          if (genHasSize) insertGen.run(genIdx, genBlob, genBlob.length)
          else insertGen.run(genIdx, genBlob)
        }
      }
      const mergedMeta = rewriteStepMetadataForAllReaders({
        prevMeta,
        tsFallbackProto: write.tsProto,
        usagePayload: write.usagePayload,
        modelName: write.modelName,
        genRefPayload
      })
      if (write.exists) {
        updateStepMeta.run(mergedMeta, write.idx)
      } else {
        const payload = write.contentText ? encodeProtoBytesField(20, encodeProtoStringField(1, write.contentText)) : Buffer.alloc(0)
        insertStep.run(write.idx, 15, 3, payload, mergedMeta)
      }
    }
    conn.exec('COMMIT')
  } finally {
    conn.close()
  }
}

type InspectedDb = {
  stepCount: number
  firstPrompt: string
  firstUserAtMs: number | null
  cwd: string
}

type InspectDbResult =
  | { state: 'ok'; value: InspectedDb }
  | { state: 'invalid' }
  | { state: 'error'; error: unknown }

async function inspectDbFile(dbFile: string, metaSourceDbFile = dbFile): Promise<InspectDbResult> {
  const presence = await checkFilePresence(dbFile)
  if (presence.state === 'missing') return { state: 'invalid' }
  if (presence.state === 'error') return { state: 'error', error: presence.error }
  if (!(await fileFingerprint(dbFile)).sig) return { state: 'invalid' }
  let metaCwd = ''
  try {
    metaCwd = string(object(json(await readFile(metaSourceDbFile.replace(/\.db$/, '.meta'), 'utf8'))).cwd)
  } catch { /* Optional sidecar written by managed-acp. */ }

  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(dbFile, { readOnly: true, queryOnly: true, timeoutMs: 2000 })
    const tables = transcriptTables(db)
    if (!tables.has('steps')) return { state: 'invalid' }
    const countRow = db.prepare('SELECT COUNT(*) AS count FROM steps').get()
    const stepCount = Number(object(countRow).count ?? 0)
    let firstPrompt = ''
    let firstUserAtMs: number | null = null
    if (stepCount > 0) {
      const rows = db.prepare('SELECT step_payload FROM steps ORDER BY idx LIMIT 20').iterate()
      for (const row of rows) {
        if (!(row.step_payload instanceof Uint8Array)) continue
        const user = protoWireLastBytes(row.step_payload, 19)
        if (!user) continue
        const text = protoLastText(user, 1) || protoWireAllBytes(user, 3).map((item) => protoLastText(item, 1)).join('') || protoLastText(user, 2)
        if (!text.trim()) continue
        firstPrompt = text.trim()
        const metadata = protoWireLastBytes(row.step_payload, 5)
        const stamp = metadata ? protoWireLastBytes(metadata, 1) : undefined
        if (stamp) firstUserAtMs = (protoLastNumber(stamp, 1) ?? 0) * 1000 + (protoLastNumber(stamp, 2) ?? 0) / 1_000_000
        break
      }
    }
    let blobCwd = metaCwd
    if (!blobCwd && tables.has('trajectory_metadata_blob')) {
      const row = db.prepare("SELECT data FROM trajectory_metadata_blob ORDER BY id = 'main' DESC LIMIT 1").get()
      if (row?.data instanceof Uint8Array) blobCwd = metadataCwd(row.data)
    }
    return { state: 'ok', value: { stepCount, firstPrompt, firstUserAtMs, cwd: blobCwd } }
  } catch (error) {
    return { state: 'error', error }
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

function hashRawSummaryDbRow(rawRow: Record<string, unknown>): string {
  const entries = Object.keys(rawRow)
    .sort()
    .map((key) => [key, normalizeRawSqliteValue(rawRow[key])] as const)
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

function hasAllSummaryTriggers(db: sqlite.DatabaseSync): boolean {
  const rows = db
    .prepare(`SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name = 'conversation_summaries'`)
    .all()
  const present = new Set(rows.map((row) => string(object(row).name)))
  return SUMMARY_TRIGGER_NAMES.every((name) => present.has(name))
}

function summaryOwnersHasArmedColumn(db: sqlite.DatabaseSync): boolean {
  const cols = db.prepare(`PRAGMA table_info(${quoteIdent(SUMMARY_OWNERS_TABLE)})`).all()
  return cols.some((col) => string(object(col).name) === 'triggers_armed')
}

function ensureSummarySchema(db: sqlite.DatabaseSync): void {
  db.exec(SUMMARY_SCHEMA_SQL)
  if (!summaryOwnersHasArmedColumn(db)) {
    db.exec(`ALTER TABLE ${quoteIdent(SUMMARY_OWNERS_TABLE)} ADD COLUMN \`triggers_armed\` integer NOT NULL DEFAULT 0`)
  }
}

function readSummaryRawState(
  summaryDbFile: string,
  sessionId: string
): {
  state: 'ok'
  raw: Record<string, unknown>
  parsed: SummaryRow | null
  owner: { writeToken: string; rowHash: string } | null
} | { state: 'missing' } | { state: 'error'; error: unknown } {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(summaryDbFile, { readOnly: true, queryOnly: true, timeoutMs: 2000 })
    const tables = transcriptTables(db)
    if (!tables.has('conversation_summaries')) return { state: 'missing' }
    const row = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
    if (!row) return { state: 'missing' }
    let owner: { writeToken: string; rowHash: string } | null = null
    if (tables.has(SUMMARY_OWNERS_TABLE) && hasAllSummaryTriggers(db) && summaryOwnersHasArmedColumn(db)) {
      const ownerRow = db
        .prepare(`SELECT write_token, row_hash, triggers_armed FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)} WHERE conversation_id = ?`)
        .get(sessionId)
      if (ownerRow) {
        const rec = object(ownerRow)
        const writeToken = string(rec.write_token)
        const rowHash = string(rec.row_hash)
        const armed = Number(rec.triggers_armed ?? 0) === 1
        if (writeToken && rowHash && armed) owner = { writeToken, rowHash }
      }
    }
    const parsed = SummaryRow.safeParse(row)
    return { state: 'ok', raw: object(row), parsed: parsed.success ? parsed.data : null, owner }
  } catch (error) {
    // Callers check checkFilePresence first; any open/read error on an existing file stays 'error' so pending tokens are preserved.
    return { state: 'error', error }
  } finally {
    db?.close()
  }
}

type SourceSummaryRead =
  | { state: 'ok'; row: SummaryRow | null; presentCols: ReadonlySet<string> }
  | { state: 'error'; error: unknown }

async function readSourceSummaryRow(summaryDbFile: string, sessionId: string): Promise<SourceSummaryRead> {
  const presence = await checkFilePresence(summaryDbFile)
  if (presence.state === 'missing') return { state: 'ok', row: null, presentCols: new Set() }
  if (presence.state === 'error') return { state: 'error', error: presence.error }
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(summaryDbFile, { readOnly: true, queryOnly: true, timeoutMs: 2000 })
    if (!transcriptTables(db).has('conversation_summaries')) return { state: 'ok', row: null, presentCols: new Set() }
    const row = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
    if (!row) return { state: 'ok', row: null, presentCols: new Set() }
    const rawObj = object(row)
    const presentCols = new Set(
      Object.keys(rawObj).filter((key) => key === 'raw_summary' || (rawObj[key] !== null && rawObj[key] !== undefined))
    )
    const parsed = SummaryRow.safeParse(row)
    return { state: 'ok', row: parsed.success ? parsed.data : null, presentCols }
  } catch (error) {
    return { state: 'error', error }
  } finally {
    db?.close()
  }
}

async function readOwnedNativeSummaryRow(
  summaryDbFile: string,
  sessionId: string,
  ownedTokens: ReadonlySet<string>
): Promise<{ state: 'ok'; row: SummaryRow | null } | { state: 'unowned' } | { state: 'error'; error: unknown }> {
  const presence = await checkFilePresence(summaryDbFile)
  if (presence.state === 'missing') return { state: 'ok', row: null }
  if (presence.state === 'error') return { state: 'error', error: presence.error }
  const state = readSummaryRawState(summaryDbFile, sessionId)
  if (state.state === 'missing') return { state: 'ok', row: null }
  if (state.state === 'error') return { state: 'error', error: state.error }
  const storedHash = hashRawSummaryDbRow(state.raw)
  if (state.owner && ownedTokens.has(state.owner.writeToken) && state.owner.rowHash === storedHash) {
    return { state: 'ok', row: state.parsed }
  }
  return { state: 'unowned' }
}

// Sibling Antigravity directories scanned by Cockpit, CC Switch, or ccusage (including ~/.config/antigravity in ccusage paths.rs).
// Deduplicate by resolved physical directory (realpath) so symlinks/junctions aliasing ~/.gemini/antigravity or sourceDir never self-conflict.
async function foreignSiblingRootHasSession(
  geminiHome: string,
  sourceDir: string | undefined,
  sessionId: string,
  ownerInfo: OwnerInfo
): Promise<boolean> {
  const userHomeDir = process.env.GEMINI_HOME ? path.dirname(path.resolve(geminiHome)) : os.homedir()
  const candidateRoots = [
    path.join(geminiHome, 'antigravity-cli'),
    path.join(geminiHome, 'antigravity-ide'),
    path.join(geminiHome, 'antigravity-backup'),
    ...(!ownerInfo.sharedManaged ? [path.join(geminiHome, 'antigravity-acp')] : []),
    path.join(userHomeDir, '.config', 'antigravity')
  ]
  const nativeDir = nativeAntigravityDataDir(geminiHome)
  const [nativeReal, sourceReal] = await Promise.all([
    realpath(nativeDir).catch(() => nativeDir),
    sourceDir ? realpath(sourceDir).catch(() => sourceDir) : Promise.resolve('')
  ])
  const nativeCanon = canonicalPath(nativeReal)
  const sourceCanon = sourceReal ? canonicalPath(sourceReal) : ''
  const seenRoots = new Set<string>()
  const checks: Promise<boolean>[] = []

  for (const candidate of candidateRoots) {
    checks.push((async () => {
      let resolvedRoot: string
      try {
        resolvedRoot = await realpath(candidate)
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : ''
        if (code === 'ENOENT' || code === 'ENOTDIR') return false
        resolvedRoot = candidate
      }
      const canon = canonicalPath(resolvedRoot)
      if (canon === nativeCanon || (sourceCanon && canon === sourceCanon) || seenRoots.has(canon)) {
        return false
      }
      seenRoots.add(canon)
      const dbPath = path.join(resolvedRoot, 'conversations', `${sessionId}.db`)
      const [hasDb, hasWal, hasShm, hasBrain, hasAnn] = await Promise.all([
        pathExists(dbPath),
        pathExists(`${dbPath}-wal`),
        pathExists(`${dbPath}-shm`),
        pathExists(path.join(resolvedRoot, 'brain', sessionId)),
        pathExists(path.join(resolvedRoot, 'annotations', `${sessionId}.pbtxt`))
      ])
      return hasDb || hasWal || hasShm || hasBrain || hasAnn
    })())
  }
  const results = await Promise.all(checks)
  return results.some(Boolean)
}

async function isSourceScannedByCcusage(geminiHome: string, sourceDir: string): Promise<boolean> {
  const sourceReal = await realpath(sourceDir).catch(() => null)
  if (!sourceReal) return false
  const sourceCanon = canonicalPath(sourceReal)
  const nativeReal = await realpath(nativeAntigravityDataDir(geminiHome)).catch(() => nativeAntigravityDataDir(geminiHome))
  if (sourceCanon === canonicalPath(nativeReal)) return false
  const userHomeDir = process.env.GEMINI_HOME ? path.dirname(path.resolve(geminiHome)) : os.homedir()
  const ccusageSiblingRoots = [
    path.join(geminiHome, 'antigravity-cli'),
    path.join(geminiHome, 'antigravity-ide'),
    path.join(geminiHome, 'antigravity-backup'),
    path.join(geminiHome, 'antigravity-acp'),
    path.join(userHomeDir, '.config', 'antigravity'),
    ...(process.env.XDG_CONFIG_HOME ? [path.join(process.env.XDG_CONFIG_HOME, 'antigravity')] : [])
  ]
  for (const candidate of ccusageSiblingRoots) {
    const resolved = await realpath(candidate).catch(() => null)
    if (resolved && canonicalPath(resolved) === sourceCanon) return true
  }
  return false
}

async function checkNativeCompanionConflict(
  geminiHome: string,
  sourceDir: string | undefined,
  nativeDir: string,
  sessionId: string,
  ownerInfo: OwnerInfo,
  ownedSummaryTokens: ReadonlySet<string>
): Promise<{ conflict: boolean; error?: unknown }> {
  const dbPath = path.join(nativeDir, 'conversations', `${sessionId}.db`)
  const summaryDbFile = path.join(nativeDir, 'conversation_summaries.db')
  const [hasWal, hasShm, hasBrain, hasAnn, hasSiblingConflict, summaryCheck] = await Promise.all([
    pathExists(`${dbPath}-wal`),
    pathExists(`${dbPath}-shm`),
    pathExists(path.join(nativeDir, 'brain', sessionId)),
    pathExists(path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)),
    foreignSiblingRootHasSession(geminiHome, sourceDir, sessionId, ownerInfo),
    readOwnedNativeSummaryRow(summaryDbFile, sessionId, ownedSummaryTokens)
  ])
  if (hasWal || hasShm || hasBrain || hasAnn || hasSiblingConflict) return { conflict: true }
  if (summaryCheck.state === 'error') return { conflict: false, error: summaryCheck.error }
  if (summaryCheck.state === 'unowned') return { conflict: true }
  return { conflict: false }
}

function isClearedOwnedMirrorDb(dbFile: string, retiredToken: string | undefined): boolean {
  if (!retiredToken) return false
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(dbFile, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
    const userTables = [...transcriptTables(db)].filter((name) => name !== MIRROR_META_TABLE && !name.startsWith('sqlite_'))
    if (userTables.length > 0) return false
    return isOwnedMirrorDbInTransaction(db, new Set([retiredToken]))
  } catch {
    return false
  } finally {
    db?.close()
  }
}

async function nativeHasUnownedSession(
  geminiHome: string,
  sourceDir: string | undefined,
  nativeDir: string,
  sessionId: string,
  ownerInfo: OwnerInfo,
  retiredToken?: string
): Promise<boolean> {
  const dbPath = path.join(nativeDir, 'conversations', `${sessionId}.db`)
  const [hasDb, hasWal, hasShm, hasBrain, hasAnn, hasSiblingConflict, summaryPresence] = await Promise.all([
    pathExists(dbPath),
    pathExists(`${dbPath}-wal`),
    pathExists(`${dbPath}-shm`),
    pathExists(path.join(nativeDir, 'brain', sessionId)),
    pathExists(path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)),
    foreignSiblingRootHasSession(geminiHome, sourceDir, sessionId, ownerInfo),
    checkFilePresence(path.join(nativeDir, 'conversation_summaries.db'))
  ])
  if (hasWal || hasShm || hasBrain || hasAnn || hasSiblingConflict) return true
  if (hasDb && !isClearedOwnedMirrorDb(dbPath, retiredToken)) return true
  if (summaryPresence.state === 'missing') return false
  if (summaryPresence.state === 'error') return true
  const summaryState = readSummaryRawState(path.join(nativeDir, 'conversation_summaries.db'), sessionId)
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
  plannedToken: string,
  priorOwnedTokens: ReadonlySet<string>
): { status: 'written'; token: string } | { status: 'unowned' } | { status: 'failed'; error: unknown } {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(nativeSummaryDbFile, { timeoutMs: 2000 })
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('BEGIN IMMEDIATE')
    try {
      const initialTables = transcriptTables(db)
      const hadTriggersBefore = initialTables.has(SUMMARY_OWNERS_TABLE) && hasAllSummaryTriggers(db) && summaryOwnersHasArmedColumn(db)
      if (!hadTriggersBefore && initialTables.has(SUMMARY_OWNERS_TABLE)) {
        // Trigger protection was interrupted (e.g. table recreated without triggers); invalidate all prior ownership rows before re-arming triggers.
        db.exec(`DELETE FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)}`)
      }
      ensureSummarySchema(db)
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
      } else {
        const ownerRow = hadTriggersBefore
          ? db.prepare(`SELECT write_token, row_hash, triggers_armed FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)} WHERE conversation_id = ?`).get(row.conversation_id)
          : undefined
        const ownerRec = object(ownerRow)
        const storedToken = string(ownerRec.write_token)
        const storedHash = string(ownerRec.row_hash)
        const armed = Number(ownerRec.triggers_armed ?? 0) === 1
        const currentStoredHash = hashRawSummaryDbRow(object(currentRaw))
        if (!hadTriggersBefore || !armed || !storedToken || !priorOwnedTokens.has(storedToken) || storedHash !== currentStoredHash) {
          db.exec('ROLLBACK')
          return { status: 'unowned' }
        }
        db.prepare(`
          UPDATE conversation_summaries SET
            title = ?, preview = ?, step_count = ?, last_modified_time = ?, workspace_uris = ?,
            status = ?, source = ?, project_id = ?, agent_name = ?, parent_conversation_id = ?, nesting_depth = ?,
            battle_id = ?, winning_conversation_id = ?, not_fully_idle = ?, killed = ?,
            last_user_input_time = ?, last_user_input_step_index = ?, app_data_dir = ?, raw_summary = ?, group_id = ?
          WHERE conversation_id = ?
        `).run(...params)
      }

      const storedAfter = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(row.conversation_id)
      if (!storedAfter) {
        db.exec('ROLLBACK')
        return { status: 'failed', error: new Error('Missing summary row after write') }
      }
      const writtenHash = hashRawSummaryDbRow(object(storedAfter))
      db.prepare(`INSERT OR REPLACE INTO ${quoteIdent(SUMMARY_OWNERS_TABLE)} (conversation_id, write_token, row_hash, triggers_armed) VALUES (?, ?, ?, 1)`).run(
        row.conversation_id,
        plannedToken,
        writtenHash
      )
      db.exec('COMMIT')
      return { status: 'written', token: plannedToken }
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
  priorOwnedTokens: ReadonlySet<string>
): 'removed' | 'unowned' | 'failed' {
  let db: sqlite.DatabaseSync | null = null
  try {
    db = openSqlite(nativeSummaryDbFile, { timeoutMs: 2000 })
    const tables = transcriptTables(db)
    if (!tables.has('conversation_summaries')) return 'removed'
    db.exec('BEGIN IMMEDIATE')
    try {
      const currentRaw = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
      if (!currentRaw) {
        if (tables.has(SUMMARY_OWNERS_TABLE)) {
          db.prepare(`DELETE FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)} WHERE conversation_id = ?`).run(sessionId)
        }
        db.exec('COMMIT')
        return 'removed'
      }
      if (!tables.has(SUMMARY_OWNERS_TABLE)) {
        db.exec('ROLLBACK')
        return 'unowned'
      }
      if (!hasAllSummaryTriggers(db) || !summaryOwnersHasArmedColumn(db)) {
        db.exec(`DELETE FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)}`)
        db.exec('COMMIT')
        return 'unowned'
      }
      const ownerRow = db.prepare(`SELECT write_token, row_hash, triggers_armed FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)} WHERE conversation_id = ?`).get(sessionId)
      const ownerRec = object(ownerRow)
      const storedToken = string(ownerRec.write_token)
      const storedHash = string(ownerRec.row_hash)
      const armed = Number(ownerRec.triggers_armed ?? 0) === 1
      const currentStoredHash = hashRawSummaryDbRow(object(currentRaw))
      if (!armed || !storedToken || !priorOwnedTokens.has(storedToken) || storedHash !== currentStoredHash) {
        db.prepare(`DELETE FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)} WHERE conversation_id = ?`).run(sessionId)
        db.exec('COMMIT')
        return 'unowned'
      }
      db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(sessionId)
      db.prepare(`DELETE FROM ${quoteIdent(SUMMARY_OWNERS_TABLE)} WHERE conversation_id = ?`).run(sessionId)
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

const SUBAGENT_TOOL_NAMES = new Set(['invoke_subagent', 'manage_subagents', 'run_workflow'])
const SUBAGENT_EVENT_TYPES = new Set(['subagent', 'subagent_spawned', 'invoke_subagent'])

function collectStructuredChildIds(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const item of value) collectStructuredChildIds(item, out, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  const rec = object(value)
  for (const key of ['conversationId', 'conversation_id', 'subagentSessionId', 'childConversationId', 'child_conversation_id'] as const) {
    const candidate = string(rec[key])
    if (candidate && SAFE_SESSION_ID.test(candidate)) out.add(candidate)
  }
  for (const nested of Object.values(rec)) {
    if (nested && typeof nested === 'object') collectStructuredChildIds(nested, out, depth + 1)
  }
}

function extractSubagentIdsFromTranscriptJsonl(text: string): string[] {
  const found = new Set<string>()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const rec = object(parsed)
    for (const directKey of ['subagentSessionId', 'childConversationId', 'child_conversation_id'] as const) {
      const id = string(rec[directKey])
      if (id && SAFE_SESSION_ID.test(id)) found.add(id)
    }
    const eventType = (string(rec.type) || string(rec.event) || string(rec.kind)).toLowerCase()
    const toolName =
      string(rec.tool) ||
      string(rec.toolName) ||
      string(rec.tool_name) ||
      string(rec.name) ||
      string(object(rec.toolCall).name) ||
      string(object(rec.tool_call).name) ||
      string(object(rec.tool_use).name)
    if (!SUBAGENT_EVENT_TYPES.has(eventType) && !SUBAGENT_TOOL_NAMES.has(toolName)) continue
    for (const payloadKey of ['output', 'result', 'response', 'data', 'payload', 'subagent'] as const) {
      const field = rec[payloadKey]
      if (typeof field === 'string') {
        const trimmed = field.trim()
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            collectStructuredChildIds(JSON.parse(trimmed), found)
          } catch { /* Non-JSON tool text. */ }
        }
      } else if (field && typeof field === 'object') {
        collectStructuredChildIds(field, found)
      }
    }
    if (SUBAGENT_EVENT_TYPES.has(eventType)) {
      collectStructuredChildIds(rec, found)
    }
  }
  return [...found]
}

const EMPTY_PROTO = new Uint8Array()

function extractSubagentIdsFromStepPayload(step: Uint8Array): string[] {
  const agencyPayload = protoBytes(step, 116)
  if (!agencyPayload) return []
  const metadata = protoBytes(step, 5) ?? EMPTY_PROTO
  const call = protoBytes(metadata, 4)
  const toolName = call ? protoText(call, 2) : ''
  if (toolName && !SUBAGENT_TOOL_NAMES.has(toolName)) return []
  const found = new Set<string>()
  for (const anyMsg of protoAllBytes(agencyPayload, 4)) {
    const typeUrl = protoText(anyMsg, 1)
    const shortType = typeUrl.split('/').at(-1) ?? ''
    if (shortType && shortType !== 'antigravity.localharness.ToolResponse') continue
    const body = protoBytes(anyMsg, 2)
    if (!body) continue
    const jsonText = protoText(body, 2).trim()
    if (!jsonText.startsWith('{') && !jsonText.startsWith('[')) continue
    try {
      collectStructuredChildIds(JSON.parse(jsonText), found)
    } catch { /* Ignore non-JSON tool output. */ }
  }
  return [...found]
}

type DiscoveredScanCache = Map<string, { scanSig: string; childIds: string[] }>

async function discoverRelatedSessionIds(
  sourceDir: string,
  rootSessionId: string,
  manifest: SyncManifest,
  scanCache: DiscoveredScanCache,
  archivedDbMap?: ReadonlyMap<string, string>,
  maxRelatedSessions = MAX_RELATED_SESSIONS,
  requiredOwnerRootReal?: string
): Promise<string[]> {
  const discovered = new Set<string>([rootSessionId])
  const expanded = new Set<string>()
  const unsyncedQueue: string[] = [rootSessionId]
  const syncedQueue: string[] = []
  const maxVisited = Math.max(maxRelatedSessions * 16, 16_384)
  const maxUncachedScans = Math.max(maxRelatedSessions * 2, 64)
  let uncachedScans = 0

  const guardDir = async (dirPath: string): Promise<boolean> =>
    !requiredOwnerRootReal || isStrictOwnedPath(requiredOwnerRootReal, dirPath, true)
  const guardFile = async (filePath: string): Promise<boolean> =>
    !requiredOwnerRootReal || isStrictOwnedPath(requiredOwnerRootReal, filePath, false)

  let dirReadFailed = false
  const convDirPath = path.join(sourceDir, 'conversations')
  const brainDirPath = path.join(sourceDir, 'brain')
  const summaryDbPath = path.join(sourceDir, 'conversation_summaries.db')
  const [convAllowed, brainAllowed, sumAllowed] = await Promise.all([
    guardDir(convDirPath),
    guardDir(brainDirPath),
    guardFile(summaryDbPath)
  ])
  const [convEntries, brainEntries, sourceSummaryFp] = await Promise.all([
    convAllowed
      ? readDirIfPresent(convDirPath).catch(() => {
          dirReadFailed = true
          return []
        })
      : Promise.resolve([]),
    brainAllowed
      ? readDirIfPresent(brainDirPath).catch(() => {
          dirReadFailed = true
          return []
        })
      : Promise.resolve([]),
    sumAllowed
      ? dbFingerprint(summaryDbPath).catch(() => {
          dirReadFailed = true
          return { sig: '', mtimeMs: 0 }
        })
      : Promise.resolve({ sig: '', mtimeMs: 0 })
  ])
  const dbOnDisk = new Set<string>()
  for (const entry of convEntries) {
    if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.db')) dbOnDisk.add(entry.name.slice(0, -3))
  }
  const brainOnDisk = new Set<string>()
  for (const entry of brainEntries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) brainOnDisk.add(entry.name)
  }
  const hasArtifactsOnDisk = (id: string): boolean =>
    dbOnDisk.has(id) || brainOnDisk.has(id) || Boolean(archivedDbMap?.has(id))

  let summaryDb: sqlite.DatabaseSync | null = null
  let summaryOpenFailed = false
  if (sourceSummaryFp.sig) {
    try {
      summaryDb = openSqlite(summaryDbPath, { readOnly: true, queryOnly: true, timeoutMs: 2000 })
      if (!transcriptTables(summaryDb).has('conversation_summaries')) {
        summaryDb.close()
        summaryDb = null
      }
    } catch {
      summaryOpenFailed = true
      summaryDb?.close()
      summaryDb = null
    }
  }

  const hasConflictingSummaryParent = (candidateId: string, expectedParent: string): boolean => {
    if (!summaryDb) return false
    try {
      const row = summaryDb.prepare('SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(candidateId)
      if (!row) return false
      const recordedParent = string(object(row).parent_conversation_id)
      return Boolean(recordedParent && recordedParent !== expectedParent)
    } catch {
      return false
    }
  }

  const enqueueBatch = (candidates: readonly string[]) => {
    const ordered = [...candidates].sort((a, b) => Number(Boolean(manifest.sessions[a])) - Number(Boolean(manifest.sessions[b])))
    for (const id of ordered) {
      if (!SAFE_SESSION_ID.test(id) || discovered.has(id) || !hasArtifactsOnDisk(id)) continue
      if (discovered.size >= maxVisited) break
      const isSynced = Boolean(manifest.sessions[id])
      discovered.add(id)
      if (!isSynced) unsyncedQueue.push(id)
      else syncedQueue.push(id)
    }
  }

  try {
    while ((unsyncedQueue.length > 0 || syncedQueue.length > 0) && expanded.size < maxVisited && uncachedScans < maxUncachedScans) {
      const current = unsyncedQueue.shift() ?? syncedQueue.shift()
      if (!current || expanded.has(current)) continue
      expanded.add(current)

      const dbPath = archivedDbMap?.get(current) ?? path.join(sourceDir, 'conversations', `${current}.db`)
      const hasDb = Boolean((archivedDbMap?.has(current) || dbOnDisk.has(current)) && await guardFile(dbPath))
      const sessionBrainDir = path.join(sourceDir, 'brain', current)
      const hasBrain = Boolean(brainOnDisk.has(current) && await guardDir(sessionBrainDir))
      const trPath = path.join(sessionBrainDir, '.system_generated', 'logs', 'transcript.jsonl')
      const trFullPath = path.join(sessionBrainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
      const memPath = path.join(sessionBrainDir, '.system_generated', 'swarm', 'members.json')
      const [curDbFp, curTrFp, curTrFullFp, curMemFp] = await Promise.all([
        hasDb ? dbFingerprint(dbPath) : Promise.resolve({ sig: '', mtimeMs: 0 }),
        hasBrain && await guardFile(trPath) ? fileFingerprint(trPath) : Promise.resolve({ sig: '', mtimeMs: 0 }),
        hasBrain && await guardFile(trFullPath) ? fileFingerprint(trFullPath) : Promise.resolve({ sig: '', mtimeMs: 0 }),
        hasBrain && await guardFile(memPath) ? fileFingerprint(memPath) : Promise.resolve({ sig: '', mtimeMs: 0 })
      ])
      const scanSig = `${curDbFp.sig}|${curTrFp.sig}|${curTrFullFp.sig}|${curMemFp.sig}|${sourceSummaryFp.sig}`
      const existingCurrent = manifest.sessions[current]

      // Cached expansions perform zero disk/SQLite reads, so already-synced prefixes never starve deeper unsynced descendants.
      if (existingCurrent && existingCurrent.childrenScanSig === scanSig && existingCurrent.childIds) {
        enqueueBatch(existingCurrent.childIds)
        continue
      }

      uncachedScans++
      let scanFailed = summaryOpenFailed || dirReadFailed
      const directChildren = new Set<string>()
      const addVerifiedChild = (id: string) => {
        if (!id || id === current || !SAFE_SESSION_ID.test(id)) return
        if (hasConflictingSummaryParent(id, current)) return
        directChildren.add(id)
      }
      if (summaryDb) {
        try {
          const children = summaryDb.prepare('SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?').all(current)
          for (const child of children) {
            const id = string(object(child).conversation_id)
            if (id && id !== current && SAFE_SESSION_ID.test(id)) directChildren.add(id)
          }
        } catch {
          scanFailed = true
        }
      }
      if (hasBrain) {
        if (curMemFp.sig) {
          try {
            const parsed: unknown = JSON.parse(await readFile(memPath, 'utf8'))
            const rawMembers = object(parsed).members
            const entries: Array<{ key?: string; value: unknown }> = Array.isArray(parsed)
              ? parsed.map((value) => ({ value }))
              : Array.isArray(rawMembers)
                ? rawMembers.map((value) => ({ value }))
                : (typeof rawMembers === 'object' && rawMembers !== null)
                  ? Object.entries(object(rawMembers)).map(([key, value]) => ({ key, value }))
                  : []
            for (const entry of entries) {
              if (typeof entry.value !== 'object' || entry.value === null || Array.isArray(entry.value)) continue
              const record = object(entry.value)
              const id = string(record.conversationId) || string(record.conversation_id) || string(record.sessionId) || string(record.id)
              if (id) addVerifiedChild(id)
              if (entry.key) addVerifiedChild(entry.key)
            }
          } catch {
            scanFailed = true
          }
        }
        for (const [logPath, fp] of [[trPath, curTrFp], [trFullPath, curTrFullFp]] as const) {
          if (!fp.sig) continue
          try {
            const text = await readFile(logPath, 'utf8')
            for (const id of extractSubagentIdsFromTranscriptJsonl(text)) {
              addVerifiedChild(id)
            }
          } catch {
            scanFailed = true
          }
        }
      }
      if (hasDb && curDbFp.sig) {
        let stepDb: sqlite.DatabaseSync | null = null
        try {
          stepDb = openSqlite(dbPath, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
          if (transcriptTables(stepDb).has('steps')) {
            const rows = stepDb.prepare('SELECT step_payload FROM steps ORDER BY idx').iterate()
            for (const row of rows) {
              if (!(row.step_payload instanceof Uint8Array)) continue
              for (const id of extractSubagentIdsFromStepPayload(row.step_payload)) {
                addVerifiedChild(id)
              }
            }
          }
        } catch {
          scanFailed = true
        } finally {
          stepDb?.close()
        }
      }

      const childList = [...directChildren]
      if (!scanFailed) {
        scanCache.set(current, { scanSig, childIds: childList })
        if (existingCurrent) {
          existingCurrent.childrenScanSig = scanSig
          existingCurrent.childIds = childList
        }
      } else if (existingCurrent) {
        delete existingCurrent.childrenScanSig
      }
      enqueueBatch(childList)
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

function targetDbPathFor(nativeDir: string, sessionId: string): string {
  return path.join(nativeDir, 'conversations', `${sessionId}.db`)
}

const RETIRED_DB_BAK_RE = /^([\w-]+)\.db\.[0-9a-f-]+\.retired\.bak$/i
const RETIRED_PLAIN_BAK_RE = /^([\w-]+)\.(transcript|transcriptFull|members|annotation)\.[0-9a-f-]+\.retired\.bak$/i

async function markConflictBak(retiredBak: string): Promise<void> {
  const conflictBak = retiredBak.replace(/\.retired\.bak$/, '.conflict.bak')
  if (conflictBak !== retiredBak) {
    await rename(retiredBak, conflictBak).catch(() => {})
  }
}

// Recover any interrupted .retired.bak move left by a crash between rename() and post-move verification:
// Antumi-owned files finish removal; unowned foreign files are atomically restored to their original path (or kept as .conflict.bak on EEXIST).
async function reconcileInterruptedRetireFiles(
  nativeDir: string,
  sessionId: string,
  existing: SyncedSession | undefined,
  retiredToken?: string
): Promise<void> {
  const nativeReal = await realpath(nativeDir).catch(() => null)
  const preservedDir = nativeReal ? await resolveExistingOwnedDir(nativeReal, nativePreservedDir(nativeReal)) : null
  if (!preservedDir) return
  const entries = await readDirIfPresent(preservedDir)
  if (entries.length === 0) return

  const priorDbTokens = new Set<string>(
    [existing?.dbToken, existing?.pendingDbToken, retiredToken].filter((v): v is string => Boolean(v))
  )

  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.retired.bak')) continue
    const dbMatch = RETIRED_DB_BAK_RE.exec(entry.name)
    if (dbMatch && dbMatch[1] === sessionId) {
      const retiredBak = path.join(preservedDir, entry.name)
      const targetDb = targetDbPathFor(nativeDir, sessionId)
      const digest = await readFileDigest(retiredBak)
      if (digest.state === 'error') continue
      let owned = false
      let verifyTransientError = false
      if (!(await targetHasForeignWal(retiredBak))) {
        if (priorDbTokens.size > 0) {
          let verifyDb: sqlite.DatabaseSync | null = null
          try {
            verifyDb = openSqlite(retiredBak, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
            owned = isOwnedMirrorDbInTransaction(verifyDb, priorDbTokens)
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            if (!/not a database|malformed|corrupt/i.test(msg)) {
              verifyTransientError = true
            }
          } finally {
            verifyDb?.close()
          }
        }
        if (!owned && !verifyTransientError && existing && (existing.targetHashes?.db || existing.pendingHashes?.db)) {
          owned = digest.state === 'ok' && isOwnedHash(existing, 'db', digest.hash)
        }
      }
      if (verifyTransientError) continue
      if (owned) {
        await rm(retiredBak, { force: true }).catch(() => {})
      } else {
        const restored = await restoreRetiredExclusively(retiredBak, targetDb)
        if (restored === 'restored') {
          await rm(retiredBak, { force: true }).catch(() => {})
        } else if (restored === 'exists') {
          await markConflictBak(retiredBak)
        }
      }
      continue
    }

    const plainMatch = RETIRED_PLAIN_BAK_RE.exec(entry.name)
    if (plainMatch && plainMatch[1] === sessionId) {
      const kind = plainMatch[2]
      if (kind !== 'transcript' && kind !== 'transcriptFull' && kind !== 'members' && kind !== 'annotation') continue
      const retiredBak = path.join(preservedDir, entry.name)
      const target = legacyPlainArtifactPath(nativeDir, sessionId, kind)
      const digest = await readFileDigest(retiredBak)
      if (digest.state === 'error') continue
      const owned = Boolean(existing && digest.state === 'ok' && isOwnedHash(existing, kind, digest.hash))
      if (owned) {
        await rm(retiredBak, { force: true }).catch(() => {})
        await pruneEmptyLegacyDirs(nativeDir, sessionId, kind)
      } else {
        const restored = await restoreRetiredExclusively(retiredBak, target)
        if (restored === 'restored') {
          await rm(retiredBak, { force: true }).catch(() => {})
        } else if (restored === 'exists') {
          await markConflictBak(retiredBak)
        }
      }
    }
  }
  await rmdir(preservedDir).catch(() => {})
}

// Reconcile interrupted pending tokens and legacy DB hashes against committed disk state.
// Preserves pending state whenever sidecars or transient IO/SQLite errors prevent definitive verification.
async function reconcilePendingSessionState(
  nativeDir: string,
  sessionId: string,
  existing: SyncedSession,
  retiredToken?: string
): Promise<boolean> {
  await reconcileInterruptedRetireFiles(nativeDir, sessionId, existing, retiredToken)
  let mutated = false
  const targetDb = targetDbPathFor(nativeDir, sessionId)

  if (existing.pendingDbToken) {
    if (!await targetHasForeignWal(targetDb)) {
      const presence = await checkFilePresence(targetDb)
      if (presence.state === 'missing') {
        delete existing.pendingDbToken
        mutated = true
      } else if (presence.state === 'present') {
        let db: sqlite.DatabaseSync | null = null
        try {
          db = openSqlite(targetDb, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
          const meta = readMirrorMetaState(db)
          if (meta && meta.writeToken === existing.pendingDbToken && meta.contentHash === meta.liveContentHash) {
            existing.dbToken = existing.pendingDbToken
          }
          delete existing.pendingDbToken
          mutated = true
        } catch {
          // Transient open/read failure: keep pendingDbToken for retry.
        } finally {
          db?.close()
        }
      }
    }
  }

  if (existing.pendingHashes?.db) {
    if (!await targetHasForeignWal(targetDb)) {
      const digest = await readFileDigest(targetDb)
      if (digest.state !== 'error') {
        const targetHashes: ArtifactHashes = { ...existing.targetHashes }
        const pendingHashes: ArtifactHashes = { ...existing.pendingHashes }
        if (digest.state === 'ok' && digest.hash === pendingHashes.db) {
          targetHashes.db = pendingHashes.db
        }
        delete pendingHashes.db
        existing.targetHashes = targetHashes
        existing.pendingHashes = Object.keys(pendingHashes).length > 0 ? pendingHashes : undefined
        mutated = true
      }
    }
  }

  if (existing.pendingSummaryToken) {
    const summaryDbPath = path.join(nativeDir, 'conversation_summaries.db')
    const presence = await checkFilePresence(summaryDbPath)
    if (presence.state === 'missing') {
      delete existing.pendingSummaryToken
      mutated = true
    } else if (presence.state === 'present') {
      const state = readSummaryRawState(summaryDbPath, sessionId)
      if (state.state === 'ok') {
        const storedHash = hashRawSummaryDbRow(state.raw)
        if (
          state.owner &&
          state.owner.writeToken === existing.pendingSummaryToken &&
          state.owner.rowHash === storedHash
        ) {
          existing.summaryToken = existing.pendingSummaryToken
        }
        delete existing.pendingSummaryToken
        mutated = true
      } else if (state.state === 'missing') {
        delete existing.pendingSummaryToken
        mutated = true
      }
    }
  }
  return mutated
}

function legacyPlainArtifactPath(nativeDir: string, sessionId: string, kind: Exclude<ArtifactKind, 'db'>): string {
  switch (kind) {
    case 'transcript':
      return path.join(nativeDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    case 'transcriptFull':
      return path.join(nativeDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
    case 'members':
      return path.join(nativeDir, 'brain', sessionId, '.system_generated', 'swarm', 'members.json')
    case 'annotation':
      return path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)
  }
}

async function pruneEmptyLegacyDirs(nativeDir: string, sessionId: string, kind: Exclude<ArtifactKind, 'db'>): Promise<void> {
  const dirs = kind === 'annotation'
    ? [path.join(nativeDir, 'annotations')]
    : [
        path.join(nativeDir, 'brain', sessionId, '.system_generated', kind === 'members' ? 'swarm' : 'logs'),
        path.join(nativeDir, 'brain', sessionId, '.system_generated'),
        path.join(nativeDir, 'brain', sessionId),
        path.join(nativeDir, 'brain')
      ]
  for (const dir of dirs) {
    await rmdir(dir).catch(() => {})
  }
}

// Move candidate files directly into non-swept .antumi-preserved/*.retired.bak (never .tmp) so a crash or rollback EEXIST
// can never expose an unverified old-mtime file to sweepStaleTempFilesOnce.
async function removeLegacyOwnedPlainFile(
  nativeDir: string,
  sessionId: string,
  kind: Exclude<ArtifactKind, 'db'>,
  existing: SyncedSession
): Promise<'removed' | 'missing' | 'unowned' | 'failed'> {
  const target = legacyPlainArtifactPath(nativeDir, sessionId, kind)
  let preInfo: Awaited<ReturnType<typeof lstat>>
  try {
    preInfo = await lstat(target)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'failed'
  }
  if (!preInfo.isFile()) return 'unowned'
  const preDigest = await readFileDigest(target)
  if (preDigest.state === 'missing') return 'missing'
  if (preDigest.state === 'error') return 'failed'
  if (!isOwnedHash(existing, kind, preDigest.hash)) return 'unowned'

  const nativeReal = await realpath(nativeDir).catch(() => null)
  const preservedDir = nativeReal ? await ensureSafeOwnedDir(nativeReal, nativePreservedDir(nativeReal)) : null
  if (!preservedDir) return 'failed'
  const retiredBak = path.join(preservedDir, `${sessionId}.${kind}.${randomUUID()}.retired.bak`)
  let moved = false
  try {
    await rename(target, retiredBak)
    moved = true
    const postDigest = await readFileDigest(retiredBak)
    if (postDigest.state === 'ok' && isOwnedHash(existing, kind, postDigest.hash)) {
      await rm(retiredBak, { force: true }).catch(() => {})
      moved = false
      await rmdir(preservedDir).catch(() => {})
      await pruneEmptyLegacyDirs(nativeDir, sessionId, kind)
      return 'removed'
    }
    const restored = await restoreRetiredExclusively(retiredBak, target)
    if (restored === 'restored') {
      await rm(retiredBak, { force: true }).catch(() => {})
      moved = false
      await rmdir(preservedDir).catch(() => {})
      await pruneEmptyLegacyDirs(nativeDir, sessionId, kind)
      return 'unowned'
    }
    if (restored === 'exists') {
      await markConflictBak(retiredBak)
      moved = false
      return 'unowned'
    }
    return 'failed'
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    return code === 'ENOENT' ? 'missing' : 'failed'
  } finally {
    if (!moved) {
      await rmdir(preservedDir).catch(() => {})
    }
  }
}

async function cleanupLegacyOwnedPlainArtifacts(
  nativeDir: string,
  sessionId: string,
  existing: SyncedSession
): Promise<{ mutated: boolean; allClean: boolean }> {
  let mutated = false
  let allClean = true
  for (const kind of ['transcript', 'transcriptFull', 'members', 'annotation'] as const) {
    const hasHash = Boolean(existing.targetHashes?.[kind] || existing.pendingHashes?.[kind])
    if (!hasHash) continue
    const outcome = await removeLegacyOwnedPlainFile(nativeDir, sessionId, kind, existing)
    if (outcome === 'failed') {
      allClean = false
      continue
    }
    if (existing.targetHashes?.[kind] !== undefined) {
      delete existing.targetHashes[kind]
      mutated = true
    }
    if (existing.pendingHashes?.[kind] !== undefined) {
      delete existing.pendingHashes[kind]
      mutated = true
    }
  }
  if (existing.targetHashes && Object.keys(existing.targetHashes).length === 0) {
    delete existing.targetHashes
    mutated = true
  }
  if (existing.pendingHashes && Object.keys(existing.pendingHashes).length === 0) {
    delete existing.pendingHashes
    mutated = true
  }
  return { mutated, allClean }
}

// Verify ownership and move target directly into non-swept .antumi-preserved/*.retired.bak (never .tmp):
// - On POSIX, rename() executes while lockDb holds BEGIN EXCLUSIVE and an inode-pinned fd stays open;
// - On Windows, libuv's open() sets FILE_SHARE_DELETE, so safety relies on non-destructive move to .antumi-preserved/*.retired.bak
//   + post-move cryptographic _antumi_mirror_meta / digest verification and in-place preservation when rollback hits EEXIST.
async function removeOwnedMirrorDb(
  nativeDir: string,
  target: string,
  priorDbTokens: ReadonlySet<string>,
  existing: SyncedSession,
  afterMoveBeforeVerify?: (target: string, retiredTemp: string) => Promise<void>
): Promise<{ status: 'removed' } | { status: 'missing' } | { status: 'unowned' } | { status: 'failed' }> {
  if (await targetHasForeignWal(target)) return { status: 'failed' }
  const presence = await checkFilePresence(target)
  if (presence.state === 'missing') return { status: 'missing' }
  if (presence.state === 'error') return { status: 'failed' }

  const preCheck = await canRefreshTargetDb(target, existing, priorDbTokens)
  if (preCheck.error) return { status: 'failed' }
  if (!preCheck.ok) return { status: 'unowned' }

  const preLegacy = await capturePreOpenLegacyOwnership(target, existing)
  const nativeReal = await realpath(nativeDir).catch(() => null)
  if (!nativeReal) return { status: 'failed' }
  const preservedDir = await ensureSafeOwnedDir(nativeReal, nativePreservedDir(nativeReal))
  if (!preservedDir) return { status: 'failed' }
  const retiredBak = path.join(preservedDir, `${path.basename(target)}.${randomUUID()}.retired.bak`)

  let fh: Awaited<ReturnType<typeof open>> | null = null
  let lockDb: sqlite.DatabaseSync | null = null
  let moved = false
  try {
    fh = await open(target, process.platform === 'win32' ? 'r+' : 'r')
    const statOpen = await fh.stat()
    if (!statOpen.isFile()) return { status: 'unowned' }

    lockDb = openSqlite(target, { timeoutMs: 0 })
    lockDb.exec('BEGIN EXCLUSIVE')
    if (await targetHasForeignWal(target)) {
      lockDb.exec('ROLLBACK')
      return { status: 'failed' }
    }
    if (process.platform !== 'win32') {
      const statLocked = await lstat(target)
      if (!statLocked.isFile() || statLocked.dev !== statOpen.dev || statLocked.ino !== statOpen.ino) {
        lockDb.exec('ROLLBACK')
        return { status: 'unowned' }
      }
    }
    const tokenOwned = isOwnedMirrorDbInTransaction(lockDb, priorDbTokens)
    const legacyOwned = !tokenOwned && preLegacy.owned && await matchesStatStampWithoutFd(target, preLegacy.stamp)
    if (!tokenOwned && !legacyOwned) {
      lockDb.exec('ROLLBACK')
      return { status: 'unowned' }
    }

    if (process.platform !== 'win32') {
      await rename(target, retiredBak)
      moved = true
      await afterMoveBeforeVerify?.(target, retiredBak)
      const statMoved = await lstat(retiredBak)
      let posixOwned = statMoved.dev === statOpen.dev && statMoved.ino === statOpen.ino
      if (posixOwned && afterMoveBeforeVerify) {
        let verifyPosix: sqlite.DatabaseSync | null = null
        try {
          verifyPosix = openSqlite(retiredBak, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
          posixOwned = isOwnedMirrorDbInTransaction(verifyPosix, priorDbTokens)
        } catch {
          posixOwned = false
        } finally {
          verifyPosix?.close()
        }
      }
      if (!posixOwned) {
        lockDb.exec('ROLLBACK')
        lockDb.close()
        lockDb = null
        await fh.close()
        fh = null
        const restored = await restoreRetiredExclusively(retiredBak, target)
        if (restored === 'restored') {
          await rm(retiredBak, { force: true }).catch(() => {})
          moved = false
          await rmdir(preservedDir).catch(() => {})
          return { status: 'unowned' }
        }
        if (restored === 'exists') {
          await markConflictBak(retiredBak)
          moved = false
          return { status: 'unowned' }
        }
        return { status: 'failed' }
      }
      lockDb.exec('ROLLBACK')
      lockDb.close()
      lockDb = null
      await fh.close()
      fh = null
      await rm(retiredBak, { force: true }).catch(() => {})
      moved = false
      await rmdir(preservedDir).catch(() => {})
      return { status: 'removed' }
    }

    lockDb.exec('ROLLBACK')
    lockDb.close()
    lockDb = null
    await rename(target, retiredBak)
    moved = true
    await fh.close()
    fh = null
    await afterMoveBeforeVerify?.(target, retiredBak)

    let stillOwned = !(await targetHasForeignWal(retiredBak))
    if (stillOwned) {
      if (tokenOwned) {
        let verifyDb: sqlite.DatabaseSync | null = null
        try {
          verifyDb = openSqlite(retiredBak, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
          stillOwned = isOwnedMirrorDbInTransaction(verifyDb, priorDbTokens)
        } catch {
          stillOwned = false
        } finally {
          verifyDb?.close()
        }
      } else {
        const digest = await readFileDigest(retiredBak)
        stillOwned = digest.state === 'ok' && isOwnedHash(existing, 'db', digest.hash)
      }
    }
    if (!stillOwned) {
      const restored = await restoreRetiredExclusively(retiredBak, target)
      if (restored === 'restored') {
        await rm(retiredBak, { force: true }).catch(() => {})
        moved = false
        await rmdir(preservedDir).catch(() => {})
        return { status: 'unowned' }
      }
      if (restored === 'exists') {
        await markConflictBak(retiredBak)
        moved = false
        return { status: 'unowned' }
      }
      return { status: 'failed' }
    }
    await rm(retiredBak, { force: true }).catch(() => {})
    moved = false
    await rmdir(preservedDir).catch(() => {})
    return { status: 'removed' }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    return code === 'ENOENT' ? { status: 'missing' } : { status: 'failed' }
  } finally {
    if (lockDb) {
      try { lockDb.exec('ROLLBACK') } catch { /* Already rolled back. */ }
      lockDb.close()
    }
    if (fh) {
      await fh.close().catch(() => {})
    }
    if (!moved) {
      await rmdir(preservedDir).catch(() => {})
    }
  }
}

async function executeSessionRemoval(
  geminiHome: string,
  nativeDir: string,
  manifest: SyncManifest,
  sessionId: string,
  existing: SyncedSession,
  afterMoveBeforeVerify?: (target: string, retiredTemp: string) => Promise<void>,
  options: { recordTombstone?: boolean; tombstoneOwner?: string } = {}
): Promise<boolean> {
  await reconcilePendingSessionState(nativeDir, sessionId, existing, manifest.retiredDbTokens?.[sessionId])
  existing.removing = true
  await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)

  const targetDb = targetDbPathFor(nativeDir, sessionId)
  const targetHashes: ArtifactHashes = { ...existing.targetHashes }
  const pendingHashes: ArtifactHashes = { ...existing.pendingHashes }
  let dbToken = existing.dbToken
  let pendingDbToken = existing.pendingDbToken
  let allClean = true

  // Never overwrite an unresolved pendingDbToken or pendingHashes.db when reconciliation could not read targetDb.
  if (pendingDbToken || pendingHashes.db) {
    allClean = false
  } else if (dbToken || targetHashes.db || manifest.retiredDbTokens?.[sessionId]) {
    const priorDbTokens = new Set<string>(
      [dbToken, manifest.retiredDbTokens?.[sessionId]].filter((value): value is string => Boolean(value))
    )
    const dbOutcome = await removeOwnedMirrorDb(
      nativeDir,
      targetDb,
      priorDbTokens,
      { ...existing, targetHashes, pendingHashes },
      afterMoveBeforeVerify
    )
    if (dbOutcome.status === 'failed') {
      allClean = false
    } else {
      if (manifest.retiredDbTokens?.[sessionId]) {
        delete manifest.retiredDbTokens[sessionId]
      }
      dbToken = undefined
      pendingDbToken = undefined
      delete targetHashes.db
      delete pendingHashes.db
    }
  }

  const legacySnapshot: SyncedSession = { ...existing, targetHashes, pendingHashes }
  const legacyPlainCleanup = await cleanupLegacyOwnedPlainArtifacts(nativeDir, sessionId, legacySnapshot)
  if (!legacyPlainCleanup.allClean) {
    allClean = false
    for (const kind of ['transcript', 'transcriptFull', 'members', 'annotation'] as const) {
      if (legacySnapshot.targetHashes?.[kind] === undefined) delete targetHashes[kind]
      if (legacySnapshot.pendingHashes?.[kind] === undefined) delete pendingHashes[kind]
    }
  } else {
    for (const kind of ['transcript', 'transcriptFull', 'members', 'annotation'] as const) {
      delete targetHashes[kind]
      delete pendingHashes[kind]
    }
  }

  const summaryDbPath = path.join(nativeDir, 'conversation_summaries.db')
  const priorSummaryTokens = new Set<string>(
    [existing.summaryToken, existing.pendingSummaryToken].filter((value): value is string => Boolean(value))
  )
  if (existing.pendingSummaryToken) {
    allClean = false
  } else if (priorSummaryTokens.size > 0) {
    const presence = await checkFilePresence(summaryDbPath)
    if (presence.state === 'missing') {
      delete existing.summaryToken
      delete existing.pendingSummaryToken
    } else if (presence.state === 'error') {
      allClean = false
    } else {
      const summaryOutcome = removeOwnedSummaryRow(summaryDbPath, sessionId, priorSummaryTokens)
      if (summaryOutcome === 'failed') {
        allClean = false
      } else {
        delete existing.summaryToken
        delete existing.pendingSummaryToken
      }
    }
  }

  if (allClean) {
    delete manifest.sessions[sessionId]
    if (options.recordTombstone !== false) {
      const tombKey = removedSessionKey(options.tombstoneOwner ?? existing.owner, sessionId)
      manifest.removedSessions = pruneRemovedSessions({ ...manifest.removedSessions, [tombKey]: Date.now() })
    }
    manifest.retiredDbTokens = pruneRetiredDbTokens(manifest.retiredDbTokens, manifest.removedSessions)
  } else {
    manifest.sessions[sessionId] = {
      ...existing,
      targetHashes,
      ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
      ...(dbToken ? { dbToken } : {}),
      ...(pendingDbToken ? { pendingDbToken } : {}),
      removing: true,
      updatedAt: Date.now()
    }
  }
  await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  return allClean
}

export type SyncHooks = {
  stageArtifact?: (kind: ArtifactKind, source: string, temporary: string) => Promise<void>
  beforeSummaryPublish?: (sessionId: string) => Promise<void>
  afterSummaryPublish?: (sessionId: string) => Promise<void>
  maxRelatedSessions?: number
}

type SyncOutcome = {
  published: boolean
  complete: boolean
}

async function canRefreshTargetDb(
  targetDb: string,
  existing: SyncedSession | undefined,
  extraTokens?: ReadonlySet<string>
): Promise<{ ok: boolean; error?: unknown }> {
  if (await targetHasForeignWal(targetDb)) return { ok: false }
  const presence = await checkFilePresence(targetDb)
  if (presence.state === 'missing') return { ok: true }
  if (presence.state === 'error') return { ok: false, error: presence.error }

  const priorTokens = new Set<string>([
    ...(existing ? [existing.dbToken, existing.pendingDbToken].filter((value): value is string => Boolean(value)) : []),
    ...(extraTokens ?? [])
  ])
  if (priorTokens.size > 0) {
    let db: sqlite.DatabaseSync | null = null
    try {
      db = openSqlite(targetDb, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
      if (isOwnedMirrorDbInTransaction(db, priorTokens)) return { ok: true }
    } catch (error) {
      return { ok: false, error }
    } finally {
      db?.close()
    }
  }
  if (!existing || (!existing.targetHashes?.db && !existing.pendingHashes?.db)) return { ok: false }
  const digest = await readFileDigest(targetDb)
  if (digest.state === 'error') return { ok: false, error: digest.error }
  return { ok: digest.state === 'ok' && isOwnedHash(existing, 'db', digest.hash) }
}

async function isStrictOwnedPath(rootReal: string, target: string, expectDir = false): Promise<boolean> {
  const info = await lstat(target).catch(() => null)
  if (!info || info.isSymbolicLink()) return false
  if (expectDir ? !info.isDirectory() : !info.isFile()) return false
  const rootCanon = canonicalPath(rootReal)
  // Walk every ancestor between target and rootReal, rejecting any intermediate symlink or junction
  // even when its destination remains inside rootReal.
  let anc = path.dirname(path.resolve(target))
  let reachedRoot = false
  for (let depth = 0; depth < 64; depth++) {
    const ancInfo = await lstat(anc).catch(() => null)
    if (!ancInfo || ancInfo.isSymbolicLink() || !ancInfo.isDirectory()) return false
    const ancReal = await realpath(anc).catch(() => null)
    if (!ancReal) return false
    if (canonicalPath(ancReal) === rootCanon) {
      reachedRoot = true
      break
    }
    const parent = path.dirname(anc)
    if (parent === anc) break
    anc = parent
  }
  if (!reachedRoot) return false
  const resolved = await realpath(target).catch(() => null)
  if (!resolved) return false
  const childCanon = canonicalPath(resolved)
  if (rootCanon === childCanon) return false
  const rel = path.relative(rootCanon, childCanon)
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

async function syncSingleSession(options: {
  geminiHome: string
  sourceDir: string
  sourceDbOverride?: string
  requiredOwnerRootReal?: string
  nativeDir: string
  manifest: SyncManifest
  sessionId: string
  ownerInfo: OwnerInfo
  backend: AntigravityBackend
  fallbackCwd: string
  fromArchive?: boolean
  preserveTombstones?: boolean
  scanEntry?: { scanSig: string; childIds: string[] }
  hooks?: SyncHooks
}): Promise<SyncOutcome> {
  const { geminiHome, sourceDir, sourceDbOverride, requiredOwnerRootReal, nativeDir, manifest, sessionId, ownerInfo, backend, fallbackCwd, fromArchive = false, preserveTombstones = false, scanEntry, hooks } = options
  if (!SAFE_SESSION_ID.test(sessionId)) return { published: false, complete: true }
  if ((fromArchive || preserveTombstones) && isRemovedSessionActive(manifest, sessionId, ownerInfo)) {
    return { published: false, complete: true }
  }

  const existing = manifest.sessions[sessionId]
  if (existing && !sameOwner(existing, ownerInfo)) return { published: false, complete: false }
  if (existing) {
    const promoted = await reconcilePendingSessionState(nativeDir, sessionId, existing, manifest.retiredDbTokens?.[sessionId])
    const legacyPlain = await cleanupLegacyOwnedPlainArtifacts(nativeDir, sessionId, existing)
    if (promoted || legacyPlain.mutated) await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
  } else {
    await reconcileInterruptedRetireFiles(nativeDir, sessionId, undefined, manifest.retiredDbTokens?.[sessionId])
  }
  if (existing?.removing) {
    const cleaned = await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing, undefined, { recordTombstone: false })
    if (!cleaned) return { published: false, complete: false }
    if ((fromArchive || preserveTombstones) && isRemovedSessionActive(manifest, sessionId, ownerInfo)) return { published: false, complete: true }
  }
  const activeExisting = manifest.sessions[sessionId]
  const retiredToken = manifest.retiredDbTokens?.[sessionId]
  if (!activeExisting && await nativeHasUnownedSession(geminiHome, sourceDir, nativeDir, sessionId, ownerInfo, retiredToken)) {
    return { published: false, complete: false }
  }
  if (activeExisting && await foreignSiblingRootHasSession(geminiHome, sourceDir, sessionId, ownerInfo)) {
    await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, activeExisting, undefined, { recordTombstone: false })
    return { published: false, complete: false }
  }

  const srcDb = sourceDbOverride ?? path.join(sourceDir, 'conversations', `${sessionId}.db`)
  const srcTranscript = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  const srcTranscriptFull = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
  const srcMembers = path.join(sourceDir, 'brain', sessionId, '.system_generated', 'swarm', 'members.json')
  const srcAnnotation = path.join(sourceDir, 'annotations', `${sessionId}.pbtxt`)
  const sourceSummaryDb = path.join(sourceDir, 'conversation_summaries.db')

  const sanitizeSharedUsage = (backend === 'managed-acp' && ownerInfo.sharedManaged) || await isSourceScannedByCcusage(geminiHome, sourceDir)
  const sanSuffix = sanitizeSharedUsage ? '|san' : ''
  const targetDb = targetDbPathFor(nativeDir, sessionId)
  const nativeSummaryDbPath = path.join(nativeDir, 'conversation_summaries.db')
  const guardSourceFile = async <T>(filePath: string, enforceOwnerRoot: boolean, readFn: (p: string) => Promise<T>, emptyValue: T): Promise<T> => {
    if (enforceOwnerRoot && requiredOwnerRootReal) {
      if (!await isStrictOwnedPath(requiredOwnerRootReal, filePath, false)) return emptyValue
    }
    return readFn(filePath)
  }
  const enforceDbOwnerRoot = Boolean(requiredOwnerRootReal && (backend === 'agy-cli' || !ownerInfo.sharedManaged))
  const emptyFp = { sig: '', mtimeMs: 0 }
  const [rawDbFp, curTranscriptFp, curTranscriptFullFp, membersFp, annotationFp, sourceSummaryFp] = await Promise.all([
    guardSourceFile(srcDb, enforceDbOwnerRoot, dbFingerprint, emptyFp),
    guardSourceFile(srcTranscript, Boolean(requiredOwnerRootReal), fileFingerprint, emptyFp),
    guardSourceFile(srcTranscriptFull, Boolean(requiredOwnerRootReal), fileFingerprint, emptyFp),
    guardSourceFile(srcMembers, Boolean(requiredOwnerRootReal), fileFingerprint, emptyFp),
    guardSourceFile(srcAnnotation, Boolean(requiredOwnerRootReal), fileFingerprint, emptyFp),
    guardSourceFile(sourceSummaryDb, Boolean(requiredOwnerRootReal), dbFingerprint, emptyFp)
  ])

  let effTranscriptSourceDir = (curTranscriptFp.sig || curTranscriptFullFp.sig) ? sourceDir : activeExisting?.transcriptSourceDir
  let effSrcTranscript = srcTranscript
  let effSrcTranscriptFull = srcTranscriptFull
  let transcriptFp = curTranscriptFp
  let transcriptFullFp = curTranscriptFullFp
  if (
    ownerInfo.sharedManaged &&
    activeExisting?.transcriptSourceDir &&
    canonicalPath(activeExisting.transcriptSourceDir) !== canonicalPath(sourceDir)
  ) {
    const altTr = path.join(activeExisting.transcriptSourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    const altTrFull = path.join(activeExisting.transcriptSourceDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
    const [altTrFp, altTrFullFp] = await Promise.all([fileFingerprint(altTr), fileFingerprint(altTrFull)])
    const curMtime = Math.max(curTranscriptFp.mtimeMs, curTranscriptFullFp.mtimeMs)
    const altMtime = Math.max(altTrFp.mtimeMs, altTrFullFp.mtimeMs)
    if ((altTrFp.sig || altTrFullFp.sig) && altMtime > curMtime) {
      effTranscriptSourceDir = activeExisting.transcriptSourceDir
      effSrcTranscript = altTr
      effSrcTranscriptFull = altTrFull
      transcriptFp = altTrFp
      transcriptFullFp = altTrFullFp
    }
  }

  const isEstablished = Boolean(
    activeExisting &&
    (activeExisting.established !== undefined
      ? activeExisting.established
      : Boolean(activeExisting.summarySig && (activeExisting.dbToken || activeExisting.targetHashes?.db)))
  )

  const hasAnyTranscriptSig = Boolean(transcriptFp.sig || transcriptFullFp.sig)
  const baseExpectedDbSig = rawDbFp.sig
    ? (hasAnyTranscriptSig ? `${rawDbFp.sig}|tr:${transcriptFp.sig}:${transcriptFullFp.sig}` : rawDbFp.sig)
    : (hasAnyTranscriptSig ? `synth:${transcriptFp.sig}:${transcriptFullFp.sig}` : '')
  const fastExpectedDbSig = baseExpectedDbSig ? `${baseExpectedDbSig}${sanSuffix}` : ''

  let summaryMissing = false
  let summaryFastOk = true
  if (activeExisting && (activeExisting.summaryToken || (isEstablished && activeExisting.summarySig))) {
    const sumPresence = await checkFilePresence(nativeSummaryDbPath)
    if (sumPresence.state === 'missing') {
      summaryMissing = true
      summaryFastOk = false
    } else if (sumPresence.state !== 'present') {
      summaryFastOk = false
    } else {
      const sumState = readSummaryRawState(nativeSummaryDbPath, sessionId)
      if (sumState.state === 'missing') {
        summaryMissing = true
        summaryFastOk = false
      } else if (activeExisting.summaryToken) {
        summaryFastOk = Boolean(
          sumState.state === 'ok' &&
          sumState.owner &&
          sumState.owner.writeToken === activeExisting.summaryToken &&
          sumState.owner.rowHash === hashRawSummaryDbRow(sumState.raw)
        )
      } else {
        summaryFastOk = sumState.state === 'ok'
      }
    }
  }

  if (
    activeExisting &&
    isEstablished &&
    !activeExisting.removing &&
    !activeExisting.pendingHashes &&
    !activeExisting.pendingDbToken &&
    !activeExisting.pendingSummaryToken &&
    (activeExisting.dbSig === fastExpectedDbSig || (!sanitizeSharedUsage && !hasAnyTranscriptSig && activeExisting.dbSig === rawDbFp.sig)) &&
    transcriptFp.sig === activeExisting.transcriptSig &&
    transcriptFullFp.sig === activeExisting.transcriptFullSig &&
    membersFp.sig === activeExisting.membersSig &&
    annotationFp.sig === activeExisting.annotationSig &&
    sourceSummaryFp.sig === activeExisting.sourceSummarySig
  ) {
    const dbOk = !(activeExisting.dbToken || activeExisting.targetHashes?.db) || await pathExists(targetDb)
    if (dbOk && summaryFastOk) {
      let metaMutated = false
      if (scanEntry && activeExisting.childrenScanSig !== scanEntry.scanSig) {
        activeExisting.childrenScanSig = scanEntry.scanSig
        activeExisting.childIds = scanEntry.childIds
        metaMutated = true
      }
      if (!fromArchive && !preserveTombstones) {
        const nextKeys = mergedSessionAccountKeys(activeExisting, ownerInfo.accountKey)
        if (!activeExisting.accountKeys || nextKeys.length !== activeExisting.accountKeys.length) {
          activeExisting.accountKeys = nextKeys
          metaMutated = true
        }
        if (!activeExisting.lastAccountKey) {
          activeExisting.lastAccountKey = ownerInfo.accountKey
          metaMutated = true
        }
      }
      if (metaMutated) {
        await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
      }
      return { published: false, complete: true }
    }
  }

  const preInspectResult = rawDbFp.sig ? await inspectDbFile(srcDb, srcDb) : { state: 'invalid' as const }
  const preInspected = preInspectResult.state === 'ok' ? preInspectResult.value : null

  const hasValidDb = Boolean(preInspected && preInspected.stepCount > 0)
  const hasTranscripts = Boolean(transcriptFp.sig || transcriptFullFp.sig)
  if (preInspectResult.state === 'error' && !hasTranscripts) {
    throw preInspectResult.error
  }
  if (!hasValidDb && !hasTranscripts) return { published: false, complete: true }

  if (!fromArchive && !preserveTombstones && manifest.removedSessions) {
    for (const key of [
      removedSessionKey(ownerInfo.tombstoneOwner, sessionId),
      ...(!ownerInfo.sharedManaged ? [
        removedSessionKey(ownerInfo.owner, sessionId),
        ...ownerInfo.alternateOwners.map((alt) => removedSessionKey(alt, sessionId))
      ] : []),
      ...(ownerInfo.accountKey === 'default' ? [sessionId] : [])
    ]) {
      if (manifest.removedSessions[key] !== undefined) {
        delete manifest.removedSessions[key]
      }
    }
  }

  const synthTranscriptMtimeMs = Math.max(transcriptFp.mtimeMs, transcriptFullFp.mtimeMs)
  const rawCombinedDbSig = hasValidDb
    ? (hasTranscripts ? `${rawDbFp.sig}|tr:${transcriptFp.sig}:${transcriptFullFp.sig}` : rawDbFp.sig)
    : (hasTranscripts ? `synth:${transcriptFp.sig}:${transcriptFullFp.sig}` : '')
  const dbFp = rawCombinedDbSig
    ? {
        sig: `${rawCombinedDbSig}${sanSuffix}`,
        mtimeMs: hasValidDb ? Math.max(rawDbFp.mtimeMs, synthTranscriptMtimeMs) : synthTranscriptMtimeMs
      }
    : { sig: '', mtimeMs: 0 }
  const nextAccountKeys = mergedSessionAccountKeys(
    activeExisting,
    (!fromArchive && !preserveTombstones) ? ownerInfo.accountKey : null
  )
  const resolvedLastAccountKey = (fromArchive || preserveTombstones || (ownerInfo.sharedManaged && effTranscriptSourceDir && canonicalPath(effTranscriptSourceDir) !== canonicalPath(sourceDir)))
    ? (activeExisting?.lastAccountKey ?? ownerInfo.accountKey)
    : ownerInfo.accountKey
  const stagingDir = nativeStagingDir(nativeDir)

  const targetHashes: ArtifactHashes = { ...activeExisting?.targetHashes }
  const pendingHashes: ArtifactHashes = { ...activeExisting?.pendingHashes }
  const artifactMtimes: ArtifactMtimes = { ...activeExisting?.artifactMtimes }
  let dbToken = activeExisting?.dbToken
  let pendingDbToken = activeExisting?.pendingDbToken
  let summaryToken = activeExisting?.summaryToken
  let pendingSummaryToken = activeExisting?.pendingSummaryToken
  let summarySig = activeExisting?.summarySig ?? ''
  let recordedSourceSummarySig = activeExisting?.sourceSummarySig ?? ''
  const childrenScanSig = scanEntry?.scanSig ?? activeExisting?.childrenScanSig
  const childIds = scanEntry?.childIds ?? activeExisting?.childIds
  const nextSigs = {
    dbSig: activeExisting?.dbSig ?? '',
    transcriptSig: transcriptFp.sig,
    transcriptFullSig: transcriptFullFp.sig,
    membersSig: membersFp.sig,
    annotationSig: annotationFp.sig
  }

  let stageError: unknown = preInspectResult.state === 'error' ? preInspectResult.error : null
  let hadUnownedTarget = false
  let retractFailed = false
  const hadPriorOwnedSummary = Boolean(
    activeExisting && (activeExisting.summaryToken || activeExisting.pendingSummaryToken)
  )

  // Keep unresolved pendingDbToken / pendingHashes.db untouched when recovery could not inspect targetDb.
  const hasUnresolvedPendingDb = Boolean(activeExisting?.pendingDbToken || activeExisting?.pendingHashes?.db)
  if (hasUnresolvedPendingDb) {
    stageError ??= new Error(`Deferred DB sync for ${sessionId} while prior pending DB state remains unresolved`)
  }

  const extraRetiredTokens = retiredToken ? new Set<string>([retiredToken]) : undefined

  const retractUnestablishedMirrorDb = async () => {
    if (isEstablished || (!dbToken && !targetHashes.db)) return
    const priorTokens = new Set<string>(
      [dbToken, retiredToken].filter((value): value is string => Boolean(value))
    )
    const sessionSnapshot: SyncedSession = {
      owner: ownerInfo.owner,
      backend,
      ...nextSigs,
      summarySig,
      sourceSummarySig: recordedSourceSummarySig,
      targetHashes,
      ...(dbToken ? { dbToken } : {}),
      updatedAt: Date.now()
    }
    const removed = await removeOwnedMirrorDb(nativeDir, targetDb, priorTokens, sessionSnapshot)
    if (removed.status === 'failed') {
      retractFailed = true
      stageError ??= new Error(`Deferred retracting mirrored DB for ${sessionId} after native session conflict`)
    } else {
      if (manifest.retiredDbTokens?.[sessionId]) {
        delete manifest.retiredDbTokens[sessionId]
      }
      dbToken = undefined
      pendingDbToken = undefined
      delete targetHashes.db
      delete pendingHashes.db
      delete artifactMtimes.db
      nextSigs.dbSig = ''
    }
  }

  const retractUnestablishedSummary = async () => {
    if (isEstablished || !summaryToken) return
    const sumPresence = await checkFilePresence(nativeSummaryDbPath)
    if (sumPresence.state === 'missing') {
      summaryToken = undefined
      summarySig = ''
      delete artifactMtimes.summary
      delete artifactMtimes.summaryTitle
      delete artifactMtimes.summaryRow
      return
    }
    if (sumPresence.state === 'error') {
      retractFailed = true
      stageError ??= sumPresence.error
      return
    }
    const removedSum = removeOwnedSummaryRow(nativeSummaryDbPath, sessionId, new Set([summaryToken]))
    if (removedSum === 'failed') {
      retractFailed = true
      stageError ??= new Error(`Deferred retracting mirrored summary for ${sessionId} after native session conflict`)
    } else {
      summaryToken = undefined
      summarySig = ''
      delete artifactMtimes.summary
      delete artifactMtimes.summaryTitle
      delete artifactMtimes.summaryRow
    }
  }

  const retractUnestablishedArtifacts = async () => {
    await retractUnestablishedMirrorDb()
    await retractUnestablishedSummary()
  }

  // Re-verify live on-disk targetDb ownership when !isEstablished so a concurrent native replacement of targetDb
  // (without WAL/brain sidecars) after publishPreparedDb or before establishment is immediately caught without touching native's DB.
  const verifyUnestablishedTargetDbState = async (): Promise<{ state: 'ok' | 'conflict' } | { state: 'error'; error: unknown }> => {
    if (dbToken || targetHashes.db) {
      const presence = await checkFilePresence(targetDb)
      if (presence.state === 'error') return { state: 'error', error: presence.error }
      if (presence.state === 'missing') {
        dbToken = undefined
        delete targetHashes.db
        delete artifactMtimes.db
        nextSigs.dbSig = ''
        return { state: 'conflict' }
      }
      const liveOwnedSnapshot: SyncedSession = {
        owner: ownerInfo.owner,
        backend,
        ...nextSigs,
        summarySig,
        sourceSummarySig: recordedSourceSummarySig,
        targetHashes,
        ...(dbToken ? { dbToken } : {}),
        updatedAt: Date.now()
      }
      const liveCheck = await canRefreshTargetDb(targetDb, liveOwnedSnapshot, extraRetiredTokens)
      if (liveCheck.error) return { state: 'error', error: liveCheck.error }
      if (!liveCheck.ok) {
        dbToken = undefined
        delete targetHashes.db
        delete artifactMtimes.db
        nextSigs.dbSig = ''
        return { state: 'conflict' }
      }
      return { state: 'ok' }
    }
    if (await targetHasForeignWal(targetDb)) return { state: 'conflict' }
    const presence = await checkFilePresence(targetDb)
    if (presence.state === 'error') return { state: 'error', error: presence.error }
    if (presence.state === 'present' && !isClearedOwnedMirrorDb(targetDb, retiredToken)) {
      return { state: 'conflict' }
    }
    return { state: 'ok' }
  }

  const initialSummaryTokens = new Set<string>(
    [summaryToken, pendingSummaryToken].filter((value): value is string => Boolean(value))
  )
  // Until initial publish is established on both sides, ensure native AGY has not created companion artifacts, an unowned summary row, or an unowned targetDb.
  const preCompanion = !isEstablished
    ? await checkNativeCompanionConflict(geminiHome, sourceDir, nativeDir, sessionId, ownerInfo, initialSummaryTokens)
    : { conflict: false as const }
  const preTargetState = !isEstablished && !preCompanion.error && !preCompanion.conflict && !hasUnresolvedPendingDb
    ? await verifyUnestablishedTargetDbState()
    : { state: 'ok' as const }
  if (preCompanion.error || preTargetState.state === 'error') {
    stageError ??= preCompanion.error ?? (preTargetState.state === 'error' ? preTargetState.error : undefined)
  } else if (preCompanion.conflict || preTargetState.state === 'conflict') {
    hadUnownedTarget = true
    if (!isEstablished) {
      await retractUnestablishedArtifacts()
    }
  }

  const tempFilesToClean: string[] = []
  let preparedDb: { sig: string; mtimeMs: number; tempFile: string; plannedToken: string; priorTokens: ReadonlySet<string> } | null = null
  let snapshotInspected: InspectedDb | null = preInspected

  const shouldStageDb = async (): Promise<boolean> => {
    if (!dbFp.sig || hadUnownedTarget || preCompanion.error || preTargetState.state === 'error') return false
    const exists = await pathExists(targetDb)
    if (exists) {
      const prevMtime = artifactMtimes.db ?? 0
      const prevTranscriptMtime = artifactMtimes.transcript ?? 0
      const stripSan = (s: string) => s.endsWith('|san') ? s.slice(0, -4) : s
      const prevRawDbSig = stripSan(activeExisting?.dbSig ?? '').split('|tr:')[0] ?? ''
      const needsSanitizeUpgrade = Boolean(sanitizeSharedUsage && activeExisting && !activeExisting.dbSig.endsWith('|san'))
      const upgradingFromSynth = Boolean(activeExisting?.dbSig.startsWith('synth:') && !dbFp.sig.startsWith('synth:'))
      const losingTranscriptEnrichment = Boolean((fromArchive || preserveTombstones) && !hasTranscripts && activeExisting?.dbSig.includes('|tr:'))
      if (!needsSanitizeUpgrade) {
        if (losingTranscriptEnrichment && dbFp.mtimeMs <= prevMtime) return false
        if (prevRawDbSig && prevRawDbSig === rawDbFp.sig && prevTranscriptMtime > 0) {
          if (!hasTranscripts || synthTranscriptMtimeMs < prevTranscriptMtime) return false
        }
        if (!upgradingFromSynth && prevMtime > 0 && dbFp.mtimeMs < prevMtime) return false
      }
      if (activeExisting?.dbSig === dbFp.sig) return false
    }
    const refreshCheck = await canRefreshTargetDb(targetDb, activeExisting, extraRetiredTokens)
    if (refreshCheck.error) stageError ??= refreshCheck.error
    else if (!refreshCheck.ok) {
      hadUnownedTarget = true
      if (!isEstablished) {
        await retractUnestablishedArtifacts()
      }
    }
    return refreshCheck.ok
  }

  try {
    if (!hasUnresolvedPendingDb && (hasValidDb || hasTranscripts) && await shouldStageDb()) {
      await mkdir(nativeDir, { recursive: true, mode: 0o700 })
      const nativeReal = await realpath(nativeDir).catch(() => null)
      const safeStagingDir = nativeReal ? await ensureSafeOwnedDir(nativeReal, stagingDir) : null
      if (!safeStagingDir) {
        throw new Error(`Refusing to stage Antigravity mirror into unsafe staging directory: ${stagingDir}`)
      }
      const tempDb = path.join(safeStagingDir, `${sessionId}.db.${randomUUID()}.tmp`)
      tempFilesToClean.push(tempDb, `${tempDb}-wal`, `${tempDb}-shm`)
      try {
        let stagedHasData = true
        if (hasValidDb) {
          if (hooks?.stageArtifact) await hooks.stageArtifact('db', srcDb, tempDb)
          else await snapshotSqliteDbToTemp(srcDb, tempDb)
          await normalizeAndEnrichStagedDb(
            sessionId,
            effSrcTranscript,
            effSrcTranscriptFull,
            tempDb,
            hasTranscripts,
            synthTranscriptMtimeMs || rawDbFp.mtimeMs,
            sanitizeSharedUsage
          )
        } else {
          stagedHasData = await synthesizeDbFromTranscripts(sessionId, effSrcTranscript, effSrcTranscriptFull, tempDb, synthTranscriptMtimeMs)
        }
        if (stagedHasData) {
          if (sanitizeSharedUsage) {
            sanitizeSharedManagedStagedDb(tempDb)
          }
          const snapResult = await inspectDbFile(tempDb, hasValidDb ? srcDb : tempDb)
          if (snapResult.state !== 'ok' || snapResult.value.stepCount <= 0) {
            throw snapResult.state === 'error'
              ? snapResult.error
              : new Error(`Staged SQLite snapshot for ${sessionId} failed consistency verification`)
          }
          snapshotInspected = snapResult.value
          const priorTokens = new Set<string>(
            [dbToken, pendingDbToken, retiredToken].filter((value): value is string => Boolean(value))
          )
          const plannedToken = randomUUID()
          stampStagedSqliteTemp(tempDb, plannedToken)
          preparedDb = { sig: dbFp.sig, mtimeMs: dbFp.mtimeMs, tempFile: tempDb, plannedToken, priorTokens }
        }
      } catch (error) {
        await rm(tempDb, { force: true }).catch(() => {})
        stageError ??= error
      }
    }

    if (preparedDb && !isEstablished) {
      const [prePubCompanion, prePubTarget] = await Promise.all([
        checkNativeCompanionConflict(geminiHome, sourceDir, nativeDir, sessionId, ownerInfo, initialSummaryTokens),
        verifyUnestablishedTargetDbState()
      ])
      if (prePubCompanion.error || prePubTarget.state === 'error') {
        stageError ??= prePubCompanion.error ?? (prePubTarget.state === 'error' ? prePubTarget.error : undefined)
        preparedDb = null
      } else if (prePubCompanion.conflict || prePubTarget.state === 'conflict') {
        hadUnownedTarget = true
        preparedDb = null
        await retractUnestablishedArtifacts()
      }
    }

    if (preparedDb) {
      pendingDbToken = preparedDb.plannedToken
      manifest.sessions[sessionId] = {
        owner: ownerInfo.owner,
        lastAccountKey: resolvedLastAccountKey,
        ...(nextAccountKeys.length > 0 ? { accountKeys: nextAccountKeys } : {}),
        ...(effTranscriptSourceDir ? { transcriptSourceDir: effTranscriptSourceDir } : {}),
        backend,
        ...nextSigs,
        summarySig,
        sourceSummarySig: recordedSourceSummarySig,
        ...(childrenScanSig ? { childrenScanSig } : {}),
        ...(childIds ? { childIds } : {}),
        targetHashes,
        ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
        ...(dbToken ? { dbToken } : {}),
        ...(pendingDbToken ? { pendingDbToken } : {}),
        artifactMtimes,
        ...(summaryToken ? { summaryToken } : {}),
        ...(pendingSummaryToken ? { pendingSummaryToken } : {}),
        updatedAt: Date.now()
      }
      await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
    }

    let publishedAny = false
    if (preparedDb) {
      try {
        const outcome = await publishPreparedDb(
          preparedDb.tempFile,
          preparedDb.plannedToken,
          targetDb,
          preparedDb.priorTokens,
          manifest.sessions[sessionId]
        )
        if (outcome.status === 'published') {
          dbToken = outcome.dbToken
          pendingDbToken = undefined
          delete targetHashes.db
          delete pendingHashes.db
          if (manifest.retiredDbTokens?.[sessionId]) {
            delete manifest.retiredDbTokens[sessionId]
          }
          artifactMtimes.db = Math.max(artifactMtimes.db ?? 0, preparedDb.mtimeMs)
          if (synthTranscriptMtimeMs > 0) {
            artifactMtimes.transcript = Math.max(artifactMtimes.transcript ?? 0, synthTranscriptMtimeMs)
          }
          nextSigs.dbSig = preparedDb.sig
          publishedAny = true
        } else {
          hadUnownedTarget = true
          pendingDbToken = undefined
          if (!isEstablished) {
            await retractUnestablishedSummary()
          }
        }
      } catch (error) {
        stageError ??= error
      }
    }

    await hooks?.beforeSummaryPublish?.(sessionId)

    const postDbSummaryTokens = new Set<string>(
      [summaryToken, pendingSummaryToken].filter((value): value is string => Boolean(value))
    )
    if (!hadUnownedTarget && (!hadPriorOwnedSummary || !isEstablished)) {
      if (!isEstablished) {
        const [postDbCompanion, postDbTarget] = await Promise.all([
          checkNativeCompanionConflict(geminiHome, sourceDir, nativeDir, sessionId, ownerInfo, postDbSummaryTokens),
          hasUnresolvedPendingDb ? Promise.resolve({ state: 'ok' as const }) : verifyUnestablishedTargetDbState()
        ])
        if (postDbCompanion.error || postDbTarget.state === 'error') {
          stageError ??= postDbCompanion.error ?? (postDbTarget.state === 'error' ? postDbTarget.error : undefined)
        } else if (postDbCompanion.conflict || postDbTarget.state === 'conflict') {
          hadUnownedTarget = true
          await retractUnestablishedArtifacts()
          publishedAny = false
        }
      } else {
        const [hasForeignBrain, hasForeignAnn, hasSiblingConflict] = await Promise.all([
          pathExists(path.join(nativeDir, 'brain', sessionId)),
          pathExists(path.join(nativeDir, 'annotations', `${sessionId}.pbtxt`)),
          foreignSiblingRootHasSession(geminiHome, sourceDir, sessionId, ownerInfo)
        ])
        if (
          hasForeignBrain ||
          hasForeignAnn ||
          hasSiblingConflict ||
          (!dbToken && !targetHashes.db && await pathExists(targetDb) && !isClearedOwnedMirrorDb(targetDb, retiredToken))
        ) {
          hadUnownedTarget = true
        }
      }
    }

    const sourceSummaryRead = sourceSummaryFp.sig
      ? await readSourceSummaryRow(sourceSummaryDb, sessionId)
      : { state: 'ok' as const, row: null, presentCols: new Set<string>() }
    let sourceSummaryFailed = false
    if (sourceSummaryRead.state === 'error') {
      stageError ??= sourceSummaryRead.error
      sourceSummaryFailed = true
    }
    const sourceRow = sourceSummaryRead.state === 'ok' ? sourceSummaryRead.row : null
    const sourcePresentCols = sourceSummaryRead.state === 'ok' ? sourceSummaryRead.presentCols : new Set<string>()
    const parsedRowMtime = sourceRow?.last_modified_time ? Date.parse(sourceRow.last_modified_time) : Number.NaN
    const rowMtimeMs = sourceRow ? (Number.isFinite(parsedRowMtime) && parsedRowMtime > 0 ? parsedRowMtime : sourceSummaryFp.mtimeMs) : 0
    const annTitle = annotationFp.sig ? await annotationTitle(srcAnnotation) : ''
    const annMtimeMs = annTitle ? annotationFp.mtimeMs : 0

    // Select the fresher title source within this account and compare its mtime independently of structured summary fields and transcript/DB mtimes.
    const rowHasTitle = Boolean(sourceRow?.title)
    const candidateTitle = rowMtimeMs >= annMtimeMs
      ? (sourceRow?.title || annTitle)
      : (annTitle || sourceRow?.title || '')
    const candidateTitleMtimeMs = rowHasTitle && rowMtimeMs >= annMtimeMs
      ? rowMtimeMs
      : (annTitle ? annMtimeMs : rowMtimeMs)
    const hasTitleSource = Boolean(sourceRow || annTitle)

    if (!snapshotInspected && !hadUnownedTarget) {
      if (await pathExists(targetDb)) {
        const insp = await inspectDbFile(targetDb, hasValidDb ? srcDb : targetDb)
        if (insp.state === 'ok') snapshotInspected = insp.value
      } else if (hasValidDb) {
        const insp = await inspectDbFile(srcDb, srcDb)
        if (insp.state === 'ok') snapshotInspected = insp.value
      }
    }

    const latestMtimeMs = Math.max(dbFp.mtimeMs, transcriptFp.mtimeMs, transcriptFullFp.mtimeMs, candidateTitleMtimeMs)
    const combinedSummarySig = `${hasValidDb ? dbFp.sig : 'no-db'}|${transcriptFullFp.sig}|${annotationFp.sig}|${sourceSummaryFp.sig}|${snapshotInspected?.stepCount ?? 0}`
    const prevSummaryMtime = artifactMtimes.summary ?? 0
    const prevTitleSourceMtime = artifactMtimes.summaryTitle ?? 0
    const prevRowSourceMtime = artifactMtimes.summaryRow ?? 0
    const titleAllowed = !ownerInfo.sharedManaged || prevTitleSourceMtime === 0 || (hasTitleSource && candidateTitleMtimeMs >= prevTitleSourceMtime)
    const rowFieldsFresh = Boolean(
      sourceRow &&
      (!ownerInfo.sharedManaged || prevRowSourceMtime === 0 || rowMtimeMs >= prevRowSourceMtime)
    )
    const titleAdvanced = hasTitleSource && candidateTitleMtimeMs > 0 && candidateTitleMtimeMs >= prevTitleSourceMtime
    const rowAdvanced = rowFieldsFresh && rowMtimeMs > 0 && rowMtimeMs >= prevRowSourceMtime
    const activityAdvanced = latestMtimeMs > 0 && (prevSummaryMtime === 0 || latestMtimeMs >= prevSummaryMtime)

    if (hadUnownedTarget) {
      // Skip summary write when target DB encountered a foreign conflict or WAL sidecar so DB and summary never diverge.
    } else if (activeExisting?.pendingSummaryToken) {
      // Never overwrite an unresolved pendingSummaryToken when recovery could not inspect conversation_summaries.db.
      stageError ??= new Error(`Deferred summary sync for ${sessionId} while prior pendingSummaryToken remains unresolved`)
    } else if ((summaryMissing || titleAdvanced || rowAdvanced || activityAdvanced) && (summaryMissing || publishedAny || summarySig !== combinedSummarySig)) {
      await mkdir(nativeDir, { recursive: true })
      const priorSummaryTokens = new Set<string>(
        [summaryToken, pendingSummaryToken].filter((value): value is string => Boolean(value))
      )
      const ownedSummaryRead = priorSummaryTokens.size > 0
        ? await readOwnedNativeSummaryRow(nativeSummaryDbPath, sessionId, priorSummaryTokens)
        : { state: 'ok' as const, row: null }
      if (ownedSummaryRead.state === 'error') {
        stageError ??= ownedSummaryRead.error
      } else if (ownedSummaryRead.state === 'unowned') {
        hadUnownedTarget = true
        summaryToken = undefined
        pendingSummaryToken = undefined
        if (!isEstablished && dbToken) {
          await retractUnestablishedMirrorDb()
          publishedAny = false
        }
      } else {
        const existingOwnedSummary = ownedSummaryRead.row
        const freshSourceRow = rowFieldsFresh ? sourceRow : null
        const resolvedCwd = snapshotInspected?.cwd || fallbackCwd
        const promptTitle = snapshotInspected?.firstPrompt ? titleOf(snapshotInspected.firstPrompt) : ''
        const promptPreview = snapshotInspected?.firstPrompt ? titleOf(snapshotInspected.firstPrompt, 200) : ''
        const resolvedTitle = titleAllowed
          ? (candidateTitle || existingOwnedSummary?.title || promptTitle)
          : (existingOwnedSummary?.title || promptTitle)
        const resolvedPreview = freshSourceRow?.preview || existingOwnedSummary?.preview || promptPreview || resolvedTitle

        const existingModifiedMs = existingOwnedSummary?.last_modified_time ? Date.parse(existingOwnedSummary.last_modified_time) : Number.NaN
        const candidateModifiedIso = freshSourceRow?.last_modified_time || new Date(latestMtimeMs).toISOString()
        const candidateModifiedMs = Date.parse(candidateModifiedIso)
        const monotonicModifiedMs = Math.max(
          Number.isFinite(existingModifiedMs) ? existingModifiedMs : 0,
          Number.isFinite(candidateModifiedMs) ? candidateModifiedMs : 0,
          latestMtimeMs
        )
        const modifiedIso = monotonicModifiedMs > 0 ? new Date(monotonicModifiedMs).toISOString() : candidateModifiedIso
        const userInputIso = freshSourceRow?.last_user_input_time && freshSourceRow.last_user_input_time !== ZERO_TIME
          ? freshSourceRow.last_user_input_time
          : existingOwnedSummary?.last_user_input_time && existingOwnedSummary.last_user_input_time !== ZERO_TIME
            ? existingOwnedSummary.last_user_input_time
            : (snapshotInspected?.firstUserAtMs ? new Date(snapshotInspected.firstUserAtMs).toISOString() : modifiedIso)

        const hasSourceCol = (col: string): boolean => Boolean(freshSourceRow && sourcePresentCols.has(col))
        const summaryRow: SummaryRow = {
          conversation_id: sessionId,
          title: resolvedTitle,
          preview: resolvedPreview,
          step_count: Math.max(existingOwnedSummary?.step_count ?? 0, freshSourceRow?.step_count ?? 0, snapshotInspected?.stepCount ?? 0),
          last_modified_time: modifiedIso,
          workspace_uris: workspaceUrisJson(
            freshSourceRow?.workspace_uris && freshSourceRow.workspace_uris.trim() !== '[]'
              ? freshSourceRow.workspace_uris
              : existingOwnedSummary?.workspace_uris,
            resolvedCwd
          ),
          status: hasSourceCol('status') ? (freshSourceRow!.status || 'CASCADE_RUN_STATUS_IDLE') : (existingOwnedSummary?.status || 'CASCADE_RUN_STATUS_IDLE'),
          source: hasSourceCol('source') ? freshSourceRow!.source : (existingOwnedSummary?.source ?? ''),
          project_id: hasSourceCol('project_id') ? freshSourceRow!.project_id : (existingOwnedSummary?.project_id ?? ''),
          agent_name: hasSourceCol('agent_name') ? freshSourceRow!.agent_name : (existingOwnedSummary?.agent_name ?? ''),
          parent_conversation_id: hasSourceCol('parent_conversation_id') ? freshSourceRow!.parent_conversation_id : (existingOwnedSummary?.parent_conversation_id ?? ''),
          nesting_depth: hasSourceCol('nesting_depth') ? freshSourceRow!.nesting_depth : (existingOwnedSummary?.nesting_depth ?? 0),
          battle_id: hasSourceCol('battle_id') ? freshSourceRow!.battle_id : (existingOwnedSummary?.battle_id ?? ''),
          winning_conversation_id: hasSourceCol('winning_conversation_id') ? freshSourceRow!.winning_conversation_id : (existingOwnedSummary?.winning_conversation_id ?? ''),
          not_fully_idle: 0,
          killed: hasSourceCol('killed') ? Number(Boolean(freshSourceRow!.killed)) : Number(Boolean(existingOwnedSummary?.killed)),
          last_user_input_time: userInputIso,
          last_user_input_step_index: hasSourceCol('last_user_input_step_index')
            ? freshSourceRow!.last_user_input_step_index
            : (existingOwnedSummary?.last_user_input_step_index ?? -1),
          app_data_dir: NATIVE_ANTIGRAVITY_APP_DATA_DIR,
          raw_summary: hasSourceCol('raw_summary') ? freshSourceRow!.raw_summary : (existingOwnedSummary?.raw_summary ?? null),
          group_id: hasSourceCol('group_id') ? freshSourceRow!.group_id : (existingOwnedSummary?.group_id ?? '')
        }

        const plannedSummaryToken = randomUUID()
        pendingSummaryToken = plannedSummaryToken
        manifest.sessions[sessionId] = {
          owner: ownerInfo.owner,
          lastAccountKey: resolvedLastAccountKey,
          ...(nextAccountKeys.length > 0 ? { accountKeys: nextAccountKeys } : {}),
          ...(effTranscriptSourceDir ? { transcriptSourceDir: effTranscriptSourceDir } : {}),
          backend,
          ...nextSigs,
          summarySig,
          sourceSummarySig: recordedSourceSummarySig,
          ...(childrenScanSig ? { childrenScanSig } : {}),
          ...(childIds ? { childIds } : {}),
          targetHashes,
          ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
          ...(dbToken ? { dbToken } : {}),
          ...(pendingDbToken ? { pendingDbToken } : {}),
          artifactMtimes,
          ...(summaryToken ? { summaryToken } : {}),
          pendingSummaryToken,
          updatedAt: Date.now()
        }
        await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)

        const summaryResult = upsertNativeSummary(nativeSummaryDbPath, summaryRow, plannedSummaryToken, priorSummaryTokens)
        if (summaryResult.status === 'written') {
          summaryToken = summaryResult.token
          pendingSummaryToken = undefined
          await hooks?.afterSummaryPublish?.(sessionId)
          let postSummaryConflict = false
          let postSummaryVerifyError = false
          if (!isEstablished) {
            const [postSumCompanion, postSumTarget] = await Promise.all([
              checkNativeCompanionConflict(geminiHome, sourceDir, nativeDir, sessionId, ownerInfo, new Set([summaryResult.token])).then(
                (v) => v,
                (err: unknown) => ({ conflict: false, error: err })
              ),
              hasUnresolvedPendingDb ? Promise.resolve({ state: 'ok' as const }) : verifyUnestablishedTargetDbState()
            ])
            if (postSumCompanion.error || postSumTarget.state === 'error') {
              postSummaryVerifyError = true
              stageError ??= postSumCompanion.error ?? (postSumTarget.state === 'error' ? postSumTarget.error : undefined)
            } else if (postSumCompanion.conflict || postSumTarget.state === 'conflict') {
              postSummaryConflict = true
            }
          }
          if (postSummaryConflict) {
            hadUnownedTarget = true
            await retractUnestablishedArtifacts()
            publishedAny = false
          } else if (!postSummaryVerifyError) {
            if (!sourceSummaryFailed) {
              summarySig = combinedSummarySig
              recordedSourceSummarySig = sourceSummaryFp.sig
            }
            artifactMtimes.summary = Math.max(prevSummaryMtime, latestMtimeMs)
            if (titleAllowed && candidateTitleMtimeMs > 0) {
              artifactMtimes.summaryTitle = Math.max(prevTitleSourceMtime, candidateTitleMtimeMs)
            }
            if (rowFieldsFresh && rowMtimeMs > 0) {
              artifactMtimes.summaryRow = Math.max(prevRowSourceMtime, rowMtimeMs)
            }
            publishedAny = true
          }
        } else if (summaryResult.status === 'unowned') {
          hadUnownedTarget = true
          pendingSummaryToken = undefined
          summaryToken = undefined
          if (!isEstablished && dbToken) {
            await retractUnestablishedMirrorDb()
            publishedAny = false
          }
        } else {
          stageError ??= summaryResult.error
        }
      }
    } else if (!stageError && !sourceSummaryFailed) {
      recordedSourceSummarySig = sourceSummaryFp.sig
    }

    if (hadUnownedTarget && !retractFailed && !dbToken && !pendingDbToken && !summaryToken && !pendingSummaryToken && Object.keys(targetHashes).length === 0 && Object.keys(pendingHashes).length === 0) {
      if (manifest.sessions[sessionId]) {
        delete manifest.sessions[sessionId]
        await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
      }
    } else {
      const hasOwnedState = Boolean(
        activeExisting ||
        publishedAny ||
        retractFailed ||
        dbToken ||
        pendingDbToken ||
        Object.keys(targetHashes).length > 0 ||
        Object.keys(pendingHashes).length > 0 ||
        summaryToken ||
        pendingSummaryToken
      )
      if (hasOwnedState) {
        const nextEstablished = isEstablished || Boolean(
          !hadUnownedTarget &&
          !stageError &&
          !retractFailed &&
          (dbToken || targetHashes.db) &&
          summaryToken
        )
        manifest.sessions[sessionId] = {
          owner: ownerInfo.owner,
          lastAccountKey: resolvedLastAccountKey,
          ...(nextAccountKeys.length > 0 ? { accountKeys: nextAccountKeys } : {}),
          ...(effTranscriptSourceDir ? { transcriptSourceDir: effTranscriptSourceDir } : {}),
          backend,
          ...nextSigs,
          summarySig,
          sourceSummarySig: recordedSourceSummarySig,
          ...(childrenScanSig ? { childrenScanSig } : {}),
          ...(childIds ? { childIds } : {}),
          targetHashes,
          ...(Object.keys(pendingHashes).length > 0 ? { pendingHashes } : {}),
          ...(dbToken ? { dbToken } : {}),
          ...(pendingDbToken ? { pendingDbToken } : {}),
          ...(Object.keys(artifactMtimes).length > 0 ? { artifactMtimes } : {}),
          ...(summaryToken ? { summaryToken } : {}),
          ...(pendingSummaryToken ? { pendingSummaryToken } : {}),
          established: nextEstablished,
          ...(retractFailed ? { removing: true } : {}),
          updatedAt: Date.now()
        }
        await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
      }
    }

    if (stageError) throw stageError
    return {
      published: publishedAny,
      complete: !hadUnownedTarget
    }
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

async function appendCompatSigParts(compatRootReal: string, compatDir: string, prefix: string, sigParts: string[]): Promise<void> {
  const summaryPath = path.join(compatDir, 'conversation_summaries.db')
  if (await isStrictOwnedPath(compatRootReal, summaryPath, false)) {
    const sumFp = await dbFingerprint(summaryPath)
    if (sumFp.sig) {
      sigParts.push(`${prefix}-sum:${sumFp.sig}`)
    }
  }
  const annDir = path.join(compatDir, 'annotations')
  if (await resolveExistingOwnedDir(compatRootReal, annDir)) {
    const annEntries = await readDirIfPresent(annDir)
    for (const ann of annEntries) {
      if (!ann.isFile() || ann.isSymbolicLink() || !ann.name.endsWith('.pbtxt')) continue
      const annFile = path.join(annDir, ann.name)
      if (!await isStrictOwnedPath(compatRootReal, annFile, false)) continue
      const info = await lstat(annFile)
      sigParts.push(`${prefix}-ann:${ann.name}:${info.mtimeMs}:${info.size}`)
    }
  }
  const convDir = path.join(compatDir, 'conversations')
  if (await resolveExistingOwnedDir(compatRootReal, convDir)) {
    const convEntries = await readDirIfPresent(convDir)
    for (const conv of convEntries) {
      if (!conv.isFile() || conv.isSymbolicLink() || !conv.name.endsWith('.db')) continue
      const convFile = path.join(convDir, conv.name)
      if (!await isStrictOwnedPath(compatRootReal, convFile, false)) continue
      const fp = await dbFingerprint(convFile)
      if (fp.sig) sigParts.push(`${prefix}-conv:${conv.name}:${fp.sig}`)
    }
  }
  const brainDir = path.join(compatDir, 'brain')
  if (await resolveExistingOwnedDir(compatRootReal, brainDir)) {
    const brainEntries = await readDirIfPresent(brainDir)
    for (const b of brainEntries) {
      if (!b.isDirectory() || b.isSymbolicLink() || !SAFE_SESSION_ID.test(b.name)) continue
      const sysGen = path.join(brainDir, b.name, '.system_generated')
      if (!await resolveExistingOwnedDir(compatRootReal, sysGen)) continue
      for (const rel of ['logs/transcript.jsonl', 'logs/transcript_full.jsonl', 'swarm/members.json'] as const) {
        const relPath = path.join(sysGen, rel)
        if (!await isStrictOwnedPath(compatRootReal, relPath, false)) continue
        const fp = await fileFingerprint(relPath)
        if (fp.sig) sigParts.push(`${prefix}-brain-file:${b.name}:${rel}:${fp.sig}`)
      }
    }
  }
}

async function discoverArchivedAccountFiles(
  geminiHome: string,
  accountId: string,
  manifest?: SyncManifest
): Promise<{
  archiveDirReal: string | null
  unsafeLayout: boolean
  archivedHome: string | undefined
  compatDir: string | null
  managedCompatDir: string | null
  hasPrivateManagedConvDir: boolean
  dbBySession: Map<string, string>
  managedDbBySession: Map<string, string>
  agySessionIds: Set<string>
  managedSessionIds: Set<string>
  archiveSig: string
}> {
  const emptyResult = (unsafeLayout: boolean) => ({
    archiveDirReal: null,
    unsafeLayout,
    archivedHome: undefined,
    compatDir: null,
    managedCompatDir: null,
    hasPrivateManagedConvDir: false,
    dbBySession: new Map<string, string>(),
    managedDbBySession: new Map<string, string>(),
    agySessionIds: new Set<string>(),
    managedSessionIds: new Set<string>(),
    archiveSig: ''
  })
  if (!SAFE_SESSION_ID.test(accountId)) return emptyResult(false)
  const homeStat = await lstat(geminiHome).catch(() => null)
  if (!homeStat || !homeStat.isDirectory() || homeStat.isSymbolicLink()) return emptyResult(Boolean(homeStat))
  const gemReal = await realpath(geminiHome).catch(() => null)
  if (!gemReal) return emptyResult(false)
  const archiveDir = path.join(gemReal, AGY_CLI_APP_DATA_DIR, 'archived-conversations', accountId)
  const archiveDirReal = await resolveExistingOwnedDir(gemReal, archiveDir)
  if (!archiveDirReal) {
    const rawArchiveStat = await lstat(archiveDir).catch(() => null)
    return emptyResult(Boolean(rawArchiveStat))
  }

  let unsafeLayout = false
  let archivedHome: string | undefined
  const metaPath = path.join(archiveDirReal, '.account-meta.json')
  if (await isStrictOwnedPath(archiveDirReal, metaPath, false)) {
    try {
      const rawMeta = string(object(json(await readFile(metaPath, 'utf8'))).home)
      if (rawMeta) archivedHome = rawMeta
    } catch { /* Optional metadata saved on removal. */ }
  }

  const compatCandidate = path.join(archiveDirReal, '.compat')
  const compatStat = await lstat(compatCandidate).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  let compatDir: string | null = null
  if (!compatStat) {
    compatDir = archiveDirReal
  } else {
    compatDir = await resolveExistingOwnedDir(archiveDirReal, compatCandidate)
    if (!compatDir) unsafeLayout = true
  }

  const managedCandidate = path.join(archiveDirReal, '.compat-managed')
  const managedStat = await lstat(managedCandidate).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  let managedCompatDir: string | null = null
  if (managedStat) {
    managedCompatDir = await resolveExistingOwnedDir(archiveDirReal, managedCandidate)
    if (!managedCompatDir) unsafeLayout = true
  }

  let hasPrivateManagedConvDir = false
  if (managedCompatDir) {
    const managedConvCandidate = path.join(managedCompatDir, 'conversations')
    const managedConvStat = await lstat(managedConvCandidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (managedConvStat) {
      const safeManagedConv = await resolveExistingOwnedDir(managedCompatDir, managedConvCandidate)
      if (safeManagedConv) {
        hasPrivateManagedConvDir = true
      } else {
        // Never traverse a symlinked conversations directory or fall back to shared managed-acp on tampered layout.
        unsafeLayout = true
        managedCompatDir = null
      }
    }
  }

  const dbBySession = new Map<string, string>()
  const managedDbBySession = new Map<string, string>()
  const mtimeBySession = new Map<string, number>()
  const agySessionIds = new Set<string>()
  const managedSessionIds = new Set<string>()
  const sigParts: string[] = []

  const entries = await readDirIfPresent(archiveDirReal)
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.db')) continue
    const sessionId = parseArchivedDbSessionId(entry.name)
    if (!sessionId) continue
    const fullPath = path.join(archiveDirReal, entry.name)
    if (!await isStrictOwnedPath(archiveDirReal, fullPath, false)) continue
    const fp = await dbFingerprint(fullPath)
    sigParts.push(`${entry.name}:${fp.sig}`)
    const mtimeMs = fp.mtimeMs
    const prevMtime = mtimeBySession.get(sessionId) ?? -1
    if (mtimeMs >= prevMtime) {
      dbBySession.set(sessionId, fullPath)
      mtimeBySession.set(sessionId, mtimeMs)
    }
    agySessionIds.add(sessionId)
  }

  if (compatDir) {
    const agyBrainDir = path.join(compatDir, 'brain')
    if (await resolveExistingOwnedDir(archiveDirReal, agyBrainDir)) {
      const agyBrainEntries = await readDirIfPresent(agyBrainDir)
      for (const entry of agyBrainEntries) {
        if (entry.isDirectory() && !entry.isSymbolicLink() && SAFE_SESSION_ID.test(entry.name)) {
          if (!await resolveExistingOwnedDir(archiveDirReal, path.join(agyBrainDir, entry.name))) continue
          agySessionIds.add(entry.name)
          sigParts.push(`agy-brain:${entry.name}`)
        }
      }
    }
    await appendCompatSigParts(archiveDirReal, compatDir, 'agy', sigParts)
  }

  if (managedCompatDir) {
    if (hasPrivateManagedConvDir) {
      sigParts.push('managed-private-conv-dir')
      const managedConvDir = path.join(managedCompatDir, 'conversations')
      const managedConvEntries = await readDirIfPresent(managedConvDir)
      for (const entry of managedConvEntries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.db')) continue
        const rawId = parseArchivedDbSessionId(entry.name)
        if (!rawId) continue
        const fullManagedDb = path.join(managedConvDir, entry.name)
        if (!await isStrictOwnedPath(archiveDirReal, fullManagedDb, false)) continue
        managedDbBySession.set(rawId, fullManagedDb)
        managedSessionIds.add(rawId)
      }
    }
    const managedBrainDir = path.join(managedCompatDir, 'brain')
    if (await resolveExistingOwnedDir(archiveDirReal, managedBrainDir)) {
      const managedBrainEntries = await readDirIfPresent(managedBrainDir)
      for (const entry of managedBrainEntries) {
        if (entry.isDirectory() && !entry.isSymbolicLink() && SAFE_SESSION_ID.test(entry.name)) {
          if (!await resolveExistingOwnedDir(archiveDirReal, path.join(managedBrainDir, entry.name))) continue
          managedSessionIds.add(entry.name)
          sigParts.push(`managed-brain:${entry.name}`)
        }
      }
    }
    await appendCompatSigParts(archiveDirReal, managedCompatDir, 'managed', sigParts)
  }

  if (manifest) {
    const targetIds = new Set([...agySessionIds, ...managedSessionIds])
    const nativeDir = nativeAntigravityDataDir(gemReal)
    const presentSummaryIds = new Set<string>()
    const nativeSummaryPath = path.join(nativeDir, 'conversation_summaries.db')
    if (targetIds.size > 0 && (await pathExists(nativeSummaryPath))) {
      let sumDb: sqlite.DatabaseSync | null = null
      try {
        sumDb = openSqlite(nativeSummaryPath, { readOnly: true, queryOnly: true, timeoutMs: 1000 })
        if (transcriptTables(sumDb).has('conversation_summaries')) {
          for (const row of sumDb.prepare('SELECT conversation_id FROM conversation_summaries').all()) {
            const cid = string(object(row).conversation_id)
            if (cid) presentSummaryIds.add(cid)
          }
        }
      } catch {
        // Leave presentSummaryIds incomplete so archive reconciliation re-verifies rather than skipping.
      } finally {
        sumDb?.close()
      }
    }
    for (const sid of targetIds) {
      const sess = manifest.sessions[sid]
      if (sess && !sess.removing) {
        const est = sess.established !== undefined ? sess.established : Boolean(sess.summarySig && (sess.dbToken || sess.targetHashes?.db))
        const hasOnDiskDb = !(sess.dbToken || sess.targetHashes?.db) || await pathExists(targetDbPathFor(nativeDir, sid))
        const hasOnDiskSummary = !sess.summaryToken || presentSummaryIds.has(sid)
        if (est && hasOnDiskDb && hasOnDiskSummary) {
          sigParts.push(`live-mirror:${sid}:${sess.owner}`)
        }
      }
    }
    if (manifest.removedSessions) {
      const now = Date.now()
      for (const [key, at] of Object.entries(manifest.removedSessions)) {
        if (typeof at !== 'number' || !Number.isFinite(at) || now - at > REMOVED_SESSION_TTL_MS) continue
        const sep = key.lastIndexOf('::')
        const sid = sep !== -1 ? key.slice(sep + 2) : key
        if (targetIds.has(sid)) {
          sigParts.push(`tomb:${key}`)
        }
      }
    }
  }

  const archiveSig = createHash('sha256').update(sigParts.sort().join('|')).digest('hex')
  return {
    archiveDirReal,
    unsafeLayout,
    archivedHome,
    compatDir,
    managedCompatDir,
    hasPrivateManagedConvDir,
    dbBySession,
    managedDbBySession,
    agySessionIds,
    managedSessionIds,
    archiveSig
  }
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

  if (accountRemoved && accountId) {
    await withNativeSyncLock(geminiHome, async () => {
      const manifest = await readManifest(geminiHome)
      const { archiveDirReal, archivedHome, compatDir, managedCompatDir, hasPrivateManagedConvDir, dbBySession, managedDbBySession, agySessionIds, managedSessionIds } =
        await discoverArchivedAccountFiles(geminiHome, accountId, manifest)
      if (!archiveDirReal) return
      const gemReal = await realpath(geminiHome).catch(() => path.resolve(geminiHome))
      if (backend === 'agy-cli') {
        if (!agySessionIds.has(sessionId) && !dbBySession.has(sessionId)) return
        const effCompatDir = compatDir ?? archiveDirReal
        const ownerInfo = await resolveOwnerInfo({ backend, accountId, archivedHome })
        const scanCache: DiscoveredScanCache = new Map()
        const relatedIds = await discoverRelatedSessionIds(effCompatDir, sessionId, manifest, scanCache, dbBySession, hooks?.maxRelatedSessions, archiveDirReal)
        let firstError: unknown = null
        for (const id of relatedIds) {
          try {
            await syncSingleSession({
              geminiHome,
              sourceDir: effCompatDir,
              sourceDbOverride: dbBySession.get(id),
              requiredOwnerRootReal: archiveDirReal,
              nativeDir,
              manifest,
              sessionId: id,
              ownerInfo,
              backend,
              fallbackCwd: id === sessionId ? cwd : '',
              fromArchive: true,
              scanEntry: scanCache.get(id),
              hooks
            })
          } catch (error) {
            firstError ??= error
          }
        }
        if (firstError) throw firstError
      } else if (managedCompatDir && (managedSessionIds.has(sessionId) || managedDbBySession.has(sessionId))) {
        const sharedManagedOwnerInfo = await sharedManagedArchiveOwner(accountId, archivedHome)
        const privateManagedOwnerInfo = privateManagedArchiveOwner(accountId, archivedHome)
        const scanCache: DiscoveredScanCache = new Map()
        const relatedIds = await discoverRelatedSessionIds(managedCompatDir, sessionId, manifest, scanCache, managedDbBySession, hooks?.maxRelatedSessions, archiveDirReal)
        let firstError: unknown = null
        for (const id of relatedIds) {
          try {
            const archivedManagedDb = managedDbBySession.get(id)
            const isPrivateSession = hasPrivateManagedConvDir || Boolean(archivedManagedDb)
            const candidateSharedDb = path.join(gemReal, 'antigravity-acp', 'conversations', `${id}.db`)
            const resolvedOverride = isPrivateSession
              ? archivedManagedDb
              : ((await isStrictOwnedPath(gemReal, candidateSharedDb, false)) ? candidateSharedDb : undefined)
            await syncSingleSession({
              geminiHome,
              sourceDir: managedCompatDir,
              sourceDbOverride: resolvedOverride,
              requiredOwnerRootReal: archiveDirReal,
              nativeDir,
              manifest,
              sessionId: id,
              ownerInfo: isPrivateSession ? privateManagedOwnerInfo : sharedManagedOwnerInfo,
              backend: 'managed-acp',
              fallbackCwd: id === sessionId ? cwd : '',
              fromArchive: true,
              scanEntry: scanCache.get(id),
              hooks
            })
          } catch (error) {
            firstError ??= error
          }
        }
        if (firstError) throw firstError
      }
    })
    return
  }

  const sourceDir = backendDataDir(backend, home)
  if (canonicalPath(sourceDir) === canonicalPath(nativeDir)) return

  let requiredOwnerRootReal: string | undefined
  if (home) {
    const [homeStat, gemReal] = await Promise.all([
      lstat(home).catch(() => null),
      realpath(geminiHome).catch(() => path.resolve(geminiHome))
    ])
    if (!homeStat || !homeStat.isDirectory() || homeStat.isSymbolicLink()) return
    const homeReal = await realpath(home).catch(() => null)
    if (!homeReal) return
    if (canonicalPath(homeReal) !== canonicalPath(gemReal)) {
      if (!await isStrictOwnedPath(homeReal, sourceDir, true)) return
      requiredOwnerRootReal = homeReal
    }
  }

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const ownerInfo = await resolveOwnerInfo({ backend, home, accountId })
    const scanCache: DiscoveredScanCache = new Map()
    const relatedIds = await discoverRelatedSessionIds(sourceDir, sessionId, manifest, scanCache, undefined, hooks?.maxRelatedSessions, requiredOwnerRootReal)
    let firstError: unknown = null
    for (const id of relatedIds) {
      try {
        await syncSingleSession({
          geminiHome,
          sourceDir,
          requiredOwnerRootReal,
          nativeDir,
          manifest,
          sessionId: id,
          ownerInfo,
          backend,
          fallbackCwd: id === sessionId ? cwd : '',
          scanEntry: scanCache.get(id),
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
  let firstError: unknown = null

  const gemRealForArchives = await realpath(geminiHome).catch(() => null)
  const archiveRoot = gemRealForArchives
    ? await resolveExistingOwnedDir(gemRealForArchives, path.join(gemRealForArchives, AGY_CLI_APP_DATA_DIR, 'archived-conversations'))
    : null
  const accountDirs = archiveRoot
    ? await readDirIfPresent(archiveRoot).catch((error: unknown) => {
        firstError ??= error
        return []
      })
    : []
    const presentArchiveIds = new Set(
      accountDirs.filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.')).map((e) => e.name)
    )
    for (const accountEntry of accountDirs) {
      if (!accountEntry.isDirectory() || accountEntry.isSymbolicLink() || accountEntry.name.startsWith('.')) continue
      const accountId = accountEntry.name
      try {
        await withNativeSyncLock(geminiHome, async () => {
          const manifest = await readManifest(geminiHome)
          const { archiveDirReal, unsafeLayout, archivedHome, compatDir, managedCompatDir, hasPrivateManagedConvDir, dbBySession, managedDbBySession, agySessionIds, managedSessionIds, archiveSig } =
            await discoverArchivedAccountFiles(geminiHome, accountId, manifest)
          if (!archiveDirReal) return
          if (agySessionIds.size === 0 && managedSessionIds.size === 0) return
          if (!unsafeLayout && manifest.reconciledArchives?.[accountId] === archiveSig) return

          const gemReal = await realpath(geminiHome).catch(() => path.resolve(geminiHome))
          let accountHadError = false
          let accountIncomplete = unsafeLayout
          if (agySessionIds.size > 0) {
            const effCompatDir = compatDir ?? archiveDirReal
            const ownerInfo = await resolveOwnerInfo({ backend: 'agy-cli', accountId, archivedHome })
            for (const sessionId of agySessionIds) {
              try {
                const outcome = await syncSingleSession({
                  geminiHome,
                  sourceDir: effCompatDir,
                  sourceDbOverride: dbBySession.get(sessionId),
                  requiredOwnerRootReal: archiveDirReal,
                  nativeDir,
                  manifest,
                  sessionId,
                  ownerInfo,
                  backend: 'agy-cli',
                  fallbackCwd: '',
                  fromArchive: true
                })
                if (!outcome.complete) accountIncomplete = true
              } catch (error) {
                accountHadError = true
                firstError ??= error
              }
            }
          }

          if (managedCompatDir && managedSessionIds.size > 0) {
            const sharedManagedOwnerInfo = await sharedManagedArchiveOwner(accountId, archivedHome)
            const privateManagedOwnerInfo = privateManagedArchiveOwner(accountId, archivedHome)
            for (const sessionId of managedSessionIds) {
              try {
                const archivedPrivateDb = managedDbBySession.get(sessionId)
                const isPrivateSession = hasPrivateManagedConvDir || Boolean(archivedPrivateDb)
                const sharedManagedDb = path.join(gemReal, 'antigravity-acp', 'conversations', `${sessionId}.db`)
                const resolvedOverride = isPrivateSession
                  ? archivedPrivateDb
                  : ((await isStrictOwnedPath(gemReal, sharedManagedDb, false)) ? sharedManagedDb : undefined)
                const outcome = await syncSingleSession({
                  geminiHome,
                  sourceDir: managedCompatDir,
                  sourceDbOverride: resolvedOverride,
                  requiredOwnerRootReal: archiveDirReal,
                  nativeDir,
                  manifest,
                  sessionId,
                  ownerInfo: isPrivateSession ? privateManagedOwnerInfo : sharedManagedOwnerInfo,
                  backend: 'managed-acp',
                  fallbackCwd: '',
                  fromArchive: true
                })
                if (!outcome.complete) accountIncomplete = true
              } catch (error) {
                accountHadError = true
                firstError ??= error
              }
            }
          }

          if (!accountHadError && !accountIncomplete) {
            const postSync = await discoverArchivedAccountFiles(geminiHome, accountId, manifest)
            if (!postSync.unsafeLayout && postSync.archiveDirReal) {
              const prunedArchives = Object.fromEntries(
                Object.entries({ ...manifest.reconciledArchives, [accountId]: postSync.archiveSig })
                  .filter(([id]) => presentArchiveIds.has(id))
              )
              manifest.reconciledArchives = prunedArchives
              await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
            }
          }
        })
      } catch (error) {
      firstError ??= error
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const defaultManagedConv = path.join(backendDataDir('managed-acp'), 'conversations')
    const resolvedDefaultManaged = canonicalPath(await realpath(defaultManagedConv).catch(() => defaultManagedConv))

    // 1. Recover any orphan .retired.bak moves even when the manifest session entry was not yet persisted or already removed:
    const nativeReal = await realpath(nativeDir).catch(() => null)
    const safePreservedDir = nativeReal ? await resolveExistingOwnedDir(nativeReal, nativePreservedDir(nativeReal)) : null
    const preservedEntries = safePreservedDir ? await readDirIfPresent(safePreservedDir) : []
    const retiredSessionIds = new Set<string>()
    for (const pEntry of preservedEntries) {
      if (!pEntry.isFile() || pEntry.isSymbolicLink() || !pEntry.name.endsWith('.retired.bak')) continue
      const m = RETIRED_DB_BAK_RE.exec(pEntry.name) ?? RETIRED_PLAIN_BAK_RE.exec(pEntry.name)
      if (m?.[1]) retiredSessionIds.add(m[1])
    }
    for (const sid of retiredSessionIds) {
      await reconcileInterruptedRetireFiles(nativeDir, sid, manifest.sessions[sid], manifest.retiredDbTokens?.[sid])
    }

    // 2. Reconcile removing sessions, late cross-root collisions (including archived sub-sessions), and interrupted unestablished mirrors:
    let manifestMutated = false
    for (const [sessionId, existing] of Object.entries(manifest.sessions)) {
      try {
        if (await reconcilePendingSessionState(nativeDir, sessionId, existing, manifest.retiredDbTokens?.[sessionId])) {
          manifestMutated = true
        }
        if (existing.removing) {
          await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing, undefined, { recordTombstone: false })
          continue
        }
        const isSharedManagedOwner = Boolean(
          existing.backend === 'managed-acp' &&
          existing.owner === `managed-acp:${resolvedDefaultManaged}`
        )
        const existingOwnerInfo: OwnerInfo = {
          owner: existing.owner,
          tombstoneOwner: existing.owner,
          accountKey: 'default',
          alternateOwners: [],
          sharedManaged: isSharedManagedOwner
        }
        const existingSourceDir = resolveExistingSourceDir(geminiHome, existing, isSharedManagedOwner)
        if (await foreignSiblingRootHasSession(geminiHome, existingSourceDir, sessionId, existingOwnerInfo)) {
          await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing, undefined, { recordTombstone: false })
          continue
        }
        const established = existing.established !== undefined
          ? existing.established
          : Boolean(existing.summarySig && (existing.dbToken || existing.targetHashes?.db))
        if (!established && !existing.pendingDbToken && !existing.pendingHashes?.db && !existing.pendingSummaryToken) {
          const priorSummaryTokens = new Set<string>([existing.summaryToken].filter((v): v is string => Boolean(v)))
          const comp = await checkNativeCompanionConflict(geminiHome, existingSourceDir, nativeDir, sessionId, existingOwnerInfo, priorSummaryTokens)
          let targetConflict = comp.conflict
          if (!comp.error && !targetConflict) {
            const targetDb = targetDbPathFor(nativeDir, sessionId)
            if (existing.dbToken || existing.targetHashes?.db) {
              const refresh = await canRefreshTargetDb(targetDb, existing)
              if (!refresh.error && !refresh.ok) targetConflict = true
            } else if ((await pathExists(targetDb)) && !isClearedOwnedMirrorDb(targetDb, manifest.retiredDbTokens?.[sessionId])) {
              targetConflict = true
            }
          }
          if (targetConflict) {
            await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing, undefined, { recordTombstone: false })
          }
        }
      } catch (error) {
        firstError ??= error
      }
    }
    if (manifestMutated) {
      await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
    }
  })

  if (firstError) throw firstError
}

export async function removeSyncedAntigravitySession(
  sessionId: string,
  backend: AntigravityBackend,
  home?: string,
  accountId?: string | null,
  hooks?: { afterMoveBeforeVerify?: (target: string, retiredTemp: string) => Promise<void> }
): Promise<void> {
  if (!SAFE_SESSION_ID.test(sessionId)) return
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    const ownerInfo = await resolveOwnerInfo({ backend, home, accountId })
    const existing = manifest.sessions[sessionId]
    if (!existing) {
      // Record tombstone even before an archive sync runs so explicitly cleaned sessions are never published later from archives.
      const sourceDir = home ? backendDataDir(backend, home) : undefined
      if (!await nativeHasUnownedSession(geminiHome, sourceDir, nativeDir, sessionId, ownerInfo, manifest.retiredDbTokens?.[sessionId])) {
        const tombKey = removedSessionKey(ownerInfo.tombstoneOwner, sessionId)
        manifest.removedSessions = pruneRemovedSessions({ ...manifest.removedSessions, [tombKey]: Date.now() })
        await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
      }
      return
    }
    if (!sameOwner(existing, ownerInfo)) return
    const tombKey = removedSessionKey(ownerInfo.tombstoneOwner, sessionId)
    if (ownerInfo.sharedManaged) {
      const remainingKeys = mergedSessionAccountKeys(existing, null).filter((k) => k !== ownerInfo.accountKey)
      if (remainingKeys.length > 0) {
        // Preserve other accounts' live shared mirror while recording this account's own archive tombstone.
        existing.accountKeys = remainingKeys
        if (existing.lastAccountKey === ownerInfo.accountKey) {
          existing.lastAccountKey = remainingKeys.at(-1)
        }
        manifest.removedSessions = pruneRemovedSessions({ ...manifest.removedSessions, [tombKey]: Date.now() })
        await writePrivateJsonAtomic(nativeSyncManifestFile(geminiHome), manifest)
        return
      }
    }
    manifest.removedSessions = pruneRemovedSessions({ ...manifest.removedSessions, [tombKey]: Date.now() })
    const cleaned = await executeSessionRemoval(geminiHome, nativeDir, manifest, sessionId, existing, hooks?.afterMoveBeforeVerify, {
      recordTombstone: true,
      tombstoneOwner: ownerInfo.tombstoneOwner
    })
    if (!cleaned) throw new Error(`Deferred native cleanup for Antigravity session ${sessionId}`)
  })
}

export async function syncAntigravityAccountSessions(home: string): Promise<{ complete: boolean }> {
  const geminiHome = defaultGeminiHome()
  const nativeDir = nativeAntigravityDataDir(geminiHome)
  const homeStat = await lstat(home).catch(() => null)
  if (!homeStat || !homeStat.isDirectory() || homeStat.isSymbolicLink()) return { complete: true }
  const [homeReal, gemReal] = await Promise.all([
    realpath(home).catch(() => null),
    realpath(geminiHome).catch(() => path.resolve(geminiHome))
  ])
  if (!homeReal) return { complete: true }
  const isSeparateAccountHome = canonicalPath(homeReal) !== canonicalPath(gemReal)
  const requiredOwnerRootReal = isSeparateAccountHome ? homeReal : undefined
  let complete = true

  await withNativeSyncLock(geminiHome, async () => {
    const manifest = await readManifest(geminiHome)
    let firstError: unknown = null
    for (const backend of ['agy-cli', 'managed-acp'] as const) {
      const sourceDir = backendDataDir(backend, home)
      if (canonicalPath(sourceDir) === canonicalPath(nativeDir)) continue
      if (isSeparateAccountHome && !await isStrictOwnedPath(homeReal, sourceDir, true)) continue
      const ownerInfo = await resolveOwnerInfo({ backend, home })
      const candidateIds = new Set<string>()
      try {
        if (backend === 'agy-cli' || !ownerInfo.sharedManaged) {
          const convDir = path.join(sourceDir, 'conversations')
          if (!isSeparateAccountHome || await isStrictOwnedPath(homeReal, convDir, true)) {
            const entries = await readDirIfPresent(convDir)
            for (const entry of entries) {
              if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.db')) {
                const id = entry.name.slice(0, -3)
                if (SAFE_SESSION_ID.test(id)) candidateIds.add(id)
              }
            }
          }
        }
        const brainRoot = path.join(sourceDir, 'brain')
        if (!isSeparateAccountHome || await isStrictOwnedPath(homeReal, brainRoot, true)) {
          const brainEntries = await readDirIfPresent(brainRoot)
          for (const entry of brainEntries) {
            if (entry.isDirectory() && !entry.isSymbolicLink() && SAFE_SESSION_ID.test(entry.name)) {
              if (!isSeparateAccountHome || await isStrictOwnedPath(homeReal, path.join(brainRoot, entry.name), true)) {
                candidateIds.add(entry.name)
              }
            }
          }
        }
      } catch (error) {
        complete = false
        firstError ??= error
        continue
      }
      for (const sessionId of candidateIds) {
        try {
          const outcome = await syncSingleSession({
            geminiHome,
            sourceDir,
            requiredOwnerRootReal,
            nativeDir,
            manifest,
            sessionId,
            ownerInfo,
            backend,
            fallbackCwd: '',
            preserveTombstones: true
          })
          if (!outcome.complete) complete = false
        } catch (error) {
          complete = false
          firstError ??= error
        }
      }
    }
    if (firstError) throw firstError
  })

  return { complete }
}
