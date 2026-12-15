import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { z } from 'zod'
import { Rejection } from '../rejection'
import {
  DEFAULT_WIKI_GLOBAL_SETTINGS,
  WIKI_FAILURES_TO_PAUSE,
  WIKI_MAX_REVISIONS_PER_PAGE,
  WIKI_MAX_SOURCES_PER_PAGE,
  WikiAutoMaintain,
  WikiAutomationMode,
  WikiCategory,
  WikiDensity,
  WikiDraft,
  WikiDraftOrigin,
  WikiDraftStatus,
  WikiGlobalSettings,
  WikiLastError,
  WikiModelChoice,
  WikiPageId,
  WikiPageMeta,
  WikiPageRevision,
  WikiPageStatus,
  WikiPendingNote,
  WikiPendingNoteKind,
  WikiProjectSettings,
  WikiPageSection,
  WikiTopicKind,
  WikiWritePolicy,
  formatWikiFreshnessTag,
  inferWikiTopicKind,
  normalizeWikiRelPath,
  parseWikiFrontmatter,
  renderWikiMarkdown,
  wikiScopeSpanOf,
  wikiSectionOf,
  type WikiAutoMaintain as WikiAutoMaintainType,
  type WikiAutoThresholds as WikiAutoThresholdsType,
  type WikiIndexEntry as WikiIndexEntryType,
  type WikiAutomationMode as WikiAutomationModeType,
  type WikiCategory as WikiCategoryType,
  type WikiDensity as WikiDensityType,
  type WikiDraft as WikiDraftType,
  type WikiDraftOrigin as WikiDraftOriginType,
  type WikiGlobalSettings as WikiGlobalSettingsType,
  type WikiLastError as WikiLastErrorType,
  type WikiModelChoice as WikiModelChoiceType,
  type WikiPageId as WikiPageIdType,
  type WikiPageMeta as WikiPageMetaType,
  type WikiPageRevision as WikiPageRevisionType,
  type WikiPendingNote as WikiPendingNoteType,
  type WikiProjectSettings as WikiProjectSettingsType,
  type WikiPageSection as WikiPageSectionType,
  type WikiTopicKind as WikiTopicKindType,
  type WikiWritePolicy as WikiWritePolicyType
} from '@antumi/protocol'

const PAGE_ROW_SELECT = `SELECT repo_key AS repoKey, page_id AS pageId, category,
  section, parent_id AS parentId, scope_paths_json AS scopePathsJson,
  when_to_read AS whenToRead, topic_kind AS topicKind,
  title, summary, sources_json AS sourcesJson, last_verified_commit AS lastVerifiedCommit,
  density, status, char_count AS charCount, read_count AS readCount, last_read_at AS lastReadAt,
  updated_at AS updatedAt`

const WIKI_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS wiki_global_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    settings_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS wiki_projects (
    repo_key TEXT PRIMARY KEY,
    project_path TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    model_json TEXT,
    density TEXT,
    write_policy TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS wiki_pages (
    repo_key TEXT NOT NULL,
    page_id TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    sources_json TEXT NOT NULL,
    last_verified_commit TEXT,
    density TEXT NOT NULL,
    status TEXT NOT NULL,
    char_count INTEGER NOT NULL DEFAULT 0,
    read_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo_key, page_id)
  );
  CREATE TABLE IF NOT EXISTS wiki_page_sources (
    repo_key TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    page_id TEXT NOT NULL,
    PRIMARY KEY (repo_key, rel_path, page_id)
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_page_sources_lookup ON wiki_page_sources (repo_key, rel_path);
  CREATE TABLE IF NOT EXISTS wiki_drafts (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    project_path TEXT NOT NULL,
    target_page_id TEXT NOT NULL,
    action TEXT NOT NULL,
    origin TEXT NOT NULL,
    source_conversation_id TEXT,
    tainted INTEGER NOT NULL DEFAULT 0,
    model_used TEXT,
    density TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    sources_json TEXT NOT NULL,
    base_commit TEXT,
    previous_markdown TEXT,
    proposed_markdown TEXT NOT NULL,
    changed_sections_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_drafts_repo_status ON wiki_drafts (repo_key, status, created_at);
  CREATE TABLE IF NOT EXISTS wiki_file_hits (
    repo_key TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    read_sessions INTEGER NOT NULL DEFAULT 0,
    edit_sessions INTEGER NOT NULL DEFAULT 0,
    score INTEGER NOT NULL DEFAULT 0,
    last_hit_at INTEGER NOT NULL,
    PRIMARY KEY (repo_key, rel_path)
  );
  CREATE TABLE IF NOT EXISTS wiki_telemetry (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    reads INTEGER NOT NULL DEFAULT 0,
    stale_reads INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_telemetry_repo ON wiki_telemetry (repo_key, at);`,
  `ALTER TABLE wiki_projects ADD COLUMN auto_maintain TEXT;`,
  `ALTER TABLE wiki_projects ADD COLUMN last_error_json TEXT;`,
  `ALTER TABLE wiki_pages ADD COLUMN unverified_sources_json TEXT;`,
  `ALTER TABLE wiki_pages ADD COLUMN last_read_at INTEGER;`,
  `ALTER TABLE wiki_projects ADD COLUMN index_read_count INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE wiki_projects ADD COLUMN last_index_read_at INTEGER;`,
  `CREATE TABLE IF NOT EXISTS wiki_stage_notes (
    conversation_id TEXT NOT NULL,
    stage_id TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    note TEXT,
    built_at INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, stage_id)
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_stage_notes_repo ON wiki_stage_notes (repo_key);
  CREATE TABLE IF NOT EXISTS wiki_hint_sent (
    conversation_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    followed INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, page_id)
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_hint_sent_repo ON wiki_hint_sent (repo_key);
  CREATE TABLE IF NOT EXISTS wiki_pending_notes (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_page_id TEXT,
    fact TEXT NOT NULL,
    evidence_files_json TEXT NOT NULL,
    source_conversation_id TEXT,
    tainted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_pending_notes_repo ON wiki_pending_notes (repo_key, created_at);
  CREATE TABLE IF NOT EXISTS wiki_page_revisions (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    page_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    sources_json TEXT NOT NULL,
    last_verified_commit TEXT,
    markdown TEXT NOT NULL,
    origin TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_revisions_lookup ON wiki_page_revisions (repo_key, page_id, created_at DESC);
  ALTER TABLE wiki_projects ADD COLUMN automation_mode TEXT;
  ALTER TABLE wiki_projects ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE wiki_projects ADD COLUMN auto_paused_reason TEXT;
  ALTER TABLE wiki_projects ADD COLUMN auto_runs_day TEXT;
  ALTER TABLE wiki_projects ADD COLUMN auto_runs_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE wiki_telemetry ADD COLUMN file_reads INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE wiki_telemetry ADD COLUMN hints_shown INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE wiki_telemetry ADD COLUMN hints_followed INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE wiki_pages ADD COLUMN section TEXT;
  ALTER TABLE wiki_pages ADD COLUMN parent_id TEXT;
  ALTER TABLE wiki_pages ADD COLUMN scope_paths_json TEXT;
  ALTER TABLE wiki_pages ADD COLUMN when_to_read TEXT;
  ALTER TABLE wiki_pages ADD COLUMN topic_kind TEXT;
  CREATE TABLE IF NOT EXISTS wiki_dismissed (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    target_page_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    summary TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wiki_dismissed_repo ON wiki_dismissed (repo_key, at DESC);`,
  `ALTER TABLE wiki_drafts ADD COLUMN topic_kind TEXT;`
]

const LOG_MAX_BYTES = 200 * 1024
const LOG_KEEP_ENTRIES = 300
const MAP_MAX_PAGES = 50

const PROJECT_ROW_SELECT = `SELECT repo_key AS repoKey, project_path AS projectPath, enabled,
  model_json AS modelJson, density, write_policy AS writePolicy, auto_maintain AS autoMaintain,
  automation_mode AS automationMode, consecutive_failures AS consecutiveFailures,
  auto_paused_reason AS autoPausedReason, auto_runs_day AS autoRunsDay, auto_runs_count AS autoRunsCount,
  last_error_json AS lastErrorJson, updated_at AS updatedAt`

const ProjectRow = z.object({
  repoKey: z.string(),
  projectPath: z.string(),
  enabled: z.number(),
  modelJson: z.string().nullable(),
  density: z.string().nullable(),
  writePolicy: z.string().nullable(),
  autoMaintain: z.string().nullable().optional(),
  automationMode: z.string().nullable().optional(),
  consecutiveFailures: z.number().nullable().optional(),
  autoPausedReason: z.string().nullable().optional(),
  autoRunsDay: z.string().nullable().optional(),
  autoRunsCount: z.number().nullable().optional(),
  lastErrorJson: z.string().nullable().optional(),
  updatedAt: z.number()
})

const PendingNoteRow = z.object({
  id: z.string(),
  repoKey: z.string(),
  kind: z.string(),
  targetPageId: z.string().nullable(),
  fact: z.string(),
  evidenceFilesJson: z.string(),
  sourceConversationId: z.string().nullable(),
  tainted: z.number(),
  createdAt: z.number()
})

const RevisionRow = z.object({
  id: z.string(),
  repoKey: z.string(),
  pageId: z.string(),
  title: z.string(),
  summary: z.string(),
  sourcesJson: z.string(),
  lastVerifiedCommit: z.string().nullable(),
  markdown: z.string(),
  origin: z.string(),
  createdAt: z.number()
})

const PageRow = z.object({
  repoKey: z.string(),
  pageId: z.string(),
  category: z.string(),
  section: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  scopePathsJson: z.string().nullable().optional(),
  whenToRead: z.string().nullable().optional(),
  topicKind: z.string().nullable().optional(),
  title: z.string(),
  summary: z.string(),
  sourcesJson: z.string(),
  lastVerifiedCommit: z.string().nullable(),
  density: z.string(),
  status: z.string(),
  charCount: z.number(),
  readCount: z.number(),
  lastReadAt: z.number().nullable().default(null),
  updatedAt: z.number()
})

const DraftRow = z.object({
  id: z.string(),
  repoKey: z.string(),
  projectPath: z.string(),
  targetPageId: z.string(),
  action: z.string(),
  origin: z.string(),
  sourceConversationId: z.string().nullable(),
  tainted: z.number(),
  modelUsed: z.string().nullable(),
  density: z.string(),
  topicKind: z.string().nullable().optional(),
  title: z.string(),
  summary: z.string(),
  sourcesJson: z.string(),
  baseCommit: z.string().nullable(),
  previousMarkdown: z.string().nullable(),
  proposedMarkdown: z.string(),
  changedSectionsJson: z.string(),
  status: z.string(),
  createdAt: z.number()
})

const HitRow = z.object({
  relPath: z.string(),
  readSessions: z.number(),
  editSessions: z.number(),
  score: z.number(),
  lastHitAt: z.number()
})

function parseJsonSafe<T>(raw: string | null, schema: z.ZodType<T>, fallback: T): T {
  if (!raw) return fallback
  try {
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : fallback
  } catch {
    return fallback
  }
}

function isRetryableFsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? String(error.code) : ''
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

// Windows antivirus / search indexer may hold a transient handle on freshly written files.
async function writeAtomicText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tempPath, content, 'utf8')
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(tempPath, filePath)
      return
    } catch (error) {
      if (!isRetryableFsError(error) || attempt === 4) {
        await unlink(tempPath).catch(() => {})
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)))
    }
  }
}

function clampWikiTitle(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim()
  const base = cleaned || fallback.replace(/[\r\n]+/g, ' ').trim() || 'Untitled'
  return base.length > 120 ? base.slice(0, 120).trimEnd() || base.slice(0, 120) : base
}

function clampWikiSummary(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim()
  const base = cleaned || fallback.replace(/[\r\n]+/g, ' ').trim() || 'Wiki page'
  return base.length > 240 ? base.slice(0, 240).trimEnd() || base.slice(0, 240) : base
}

// Resolves a path through its nearest existing ancestor's realpath so symlinks cannot bypass
// `.git` detection, parent-child nesting checks, or export boundary guards.
export async function resolveRealOrAncestorPath(rawPath: string): Promise<string> {
  const resolved = path.resolve(rawPath)
  const tail: string[] = []
  let probe = resolved
  while (true) {
    try {
      const real = await realpath(probe)
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real
    } catch {
      const parent = path.dirname(probe)
      if (parent === probe) return resolved
      tail.push(path.basename(probe))
      probe = parent
    }
  }
}

async function removeDirWithRetry(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dirPath, { recursive: true, force: true })
      return
    } catch (error) {
      if (!isRetryableFsError(error) || attempt === 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

export function wikiRepoHash(repoKey: string): string {
  return createHash('sha256').update(repoKey).digest('hex').slice(0, 16)
}

export type StoredFileHit = {
  relPath: string
  readSessions: number
  editSessions: number
  score: number
  lastHitAt: number
}

// Dedicated standalone SQLite + Markdown store under ANTUMI_HOME/wikis/ (or user-configured directory).
// Lazily opens wiki.sqlite on first real access so keeping Wiki off touches zero disk or tasks.db.
const REPO_HASH_DIR_RE = /^[0-9a-f]{16}$/

function sameFsPath(a: string, b: string): boolean {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function isNestedFsPath(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function unlinkWithRetry(filePath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await unlink(filePath)
      return
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : ''
      if (code === 'ENOENT') return
      if (!isRetryableFsError(error) || attempt === 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

export class ProjectWikiStore {
  private db: DatabaseSync | null = null
  private closed = false
  private migrating = false

  constructor(
    private rootDir: string,
    private readonly now: () => number = Date.now
  ) {}

  private closeDbHandle(checkpoint = false, strictCheckpoint = false): void {
    const handle = this.db
    if (!handle) return
    if (checkpoint) {
      try {
        const row = handle.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        const busy = typeof row === 'object' && row !== null && 'busy' in row && Number(row.busy) !== 0
        if (strictCheckpoint && busy) {
          throw new Rejection('wiki-storage-busy', 'Wiki 数据库当前正被其他连接读取，无法安全迁移，请稍后重试')
        }
      } catch (error) {
        if (strictCheckpoint) throw error
        // Best-effort checkpoint on normal shutdown; closing still flushes committed pages.
      }
    }
    handle.close()
    this.db = null
  }

  getRootDir(): string {
    return this.rootDir
  }

  hasDatabaseOnDisk(): boolean {
    if (this.db) return true
    return existsSync(path.join(this.rootDir, 'wiki.sqlite'))
  }

  // Safely moves or switches the Wiki root directory at runtime (wiki.sqlite + <repoHash> Markdown folders).
  // Guards against concurrent DB opens via `migrating`, verifies WAL truncation, persists caller config
  // BEFORE removing old files, and never deletes pre-existing directories in targetDir on rollback.
  async switchRootDir(
    nextDir: string,
    migrate: boolean,
    options?: { beforeCleanup?: () => Promise<void> }
  ): Promise<{ migrated: boolean }> {
    if (this.closed) throw new Error('ProjectWikiStore is closed')
    if (this.migrating) {
      throw new Rejection('wiki-storage-migrating', 'Wiki 存储目录正在迁移中，请稍后再试')
    }

    const oldDir = path.resolve(this.rootDir)
    const targetDir = path.resolve(nextDir)
    const realOldDir = await resolveRealOrAncestorPath(oldDir)
    const realTargetDir = await resolveRealOrAncestorPath(targetDir)
    if (sameFsPath(oldDir, targetDir) || sameFsPath(realOldDir, realTargetDir)) {
      return { migrated: false }
    }

    if (
      migrate &&
      (isNestedFsPath(oldDir, targetDir) ||
        isNestedFsPath(targetDir, oldDir) ||
        isNestedFsPath(realOldDir, realTargetDir) ||
        isNestedFsPath(realTargetDir, realOldDir))
    ) {
      throw new Rejection('wiki-storage-nested', '不能迁移到当前存储目录的子目录或父目录中，请选择独立的目录')
    }

    this.migrating = true
    try {
      const oldDbFile = path.join(oldDir, 'wiki.sqlite')
      const hasOldDb = Boolean((await stat(oldDbFile).catch(() => null))?.isFile())
      if (!this.db && migrate && hasOldDb) {
        // Fold any leftover WAL pages from a prior session into wiki.sqlite before copying.
        this.openInternal()
      }
      this.closeDbHandle(true, migrate && hasOldDb)

      await mkdir(targetDir, { recursive: true })
      const oldEntries = await readdir(oldDir, { withFileTypes: true }).catch(() => [])
      const oldRepoDirs = oldEntries.filter((e) => e.isDirectory() && REPO_HASH_DIR_RE.test(e.name)).map((e) => e.name)
      const hasOldData = hasOldDb || oldRepoDirs.length > 0

      if (!migrate || !hasOldData) {
        this.rootDir = targetDir
        try {
          if (this.hasDatabaseOnDisk()) {
            this.openInternal().prepare('DELETE FROM wiki_stage_notes').run()
          }
          await options?.beforeCleanup?.()
        } catch (error) {
          this.closeDbHandle(false)
          this.rootDir = oldDir
          throw error
        }
        return { migrated: false }
      }

      const targetDbFile = path.join(targetDir, 'wiki.sqlite')
      if ((await stat(targetDbFile).catch(() => null))?.isFile()) {
        throw new Rejection(
          'wiki-storage-not-empty',
          '目标目录已存在 Wiki 数据库（wiki.sqlite），请改选空目录，或选择「不迁移直接切换」以加载目标目录中的数据'
        )
      }
      // Check every target <repoHash> directory upfront so rollback can never delete a pre-existing user folder.
      for (const dirName of oldRepoDirs) {
        const dstRepoDir = path.join(targetDir, dirName)
        if (await stat(dstRepoDir).catch(() => null)) {
          throw new Rejection(
            'wiki-storage-not-empty',
            `目标目录已存在同名子目录（${dirName}），请改选空目录，或选择「不迁移直接切换」`
          )
        }
      }

      const copiedPaths: string[] = []
      try {
        if (hasOldDb) {
          await cp(oldDbFile, targetDbFile, { force: false, errorOnExist: true })
          copiedPaths.push(targetDbFile)
        }
        for (const dirName of oldRepoDirs) {
          const srcRepoDir = path.join(oldDir, dirName)
          const dstRepoDir = path.join(targetDir, dirName)
          await cp(srcRepoDir, dstRepoDir, { recursive: true, force: false, errorOnExist: true })
          copiedPaths.push(dstRepoDir)
        }

        // Verify the migrated database opens cleanly at targetDir and purge stale stage note paths.
        this.closeDbHandle(false)
        this.rootDir = targetDir
        if (hasOldDb) {
          const db = this.openInternal()
          db.prepare('SELECT COUNT(*) AS cnt FROM wiki_projects').get()
          db.prepare('DELETE FROM wiki_stage_notes').run()
        }

        // Persist configuration pointing to targetDir BEFORE deleting anything from oldDir.
        await options?.beforeCleanup?.()
      } catch (error) {
        this.closeDbHandle(false)
        this.rootDir = oldDir
        for (const copied of copiedPaths) {
          await removeDirWithRetry(copied).catch((cleanupErr) => {
            console.warn('[antumi-core] wiki migration rollback cleanup failed', {
              copied,
              error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            })
          })
        }
        throw error
      }

      // Remove migrated Wiki artifacts from oldDir only after config is safely persisted.
      for (const fileName of ['wiki.sqlite', 'wiki.sqlite-wal', 'wiki.sqlite-shm']) {
        await unlinkWithRetry(path.join(oldDir, fileName)).catch((cleanupErr) => {
          console.warn('[antumi-core] wiki migration old file cleanup failed', {
            file: path.join(oldDir, fileName),
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          })
        })
      }
      for (const dirName of oldRepoDirs) {
        await removeDirWithRetry(path.join(oldDir, dirName)).catch((cleanupErr) => {
          console.warn('[antumi-core] wiki migration old dir cleanup failed', {
            dir: path.join(oldDir, dirName),
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          })
        })
      }
      // Remove oldDir itself only if it is now completely empty.
      await rmdir(oldDir).catch(() => {})
      return { migrated: true }
    } finally {
      this.migrating = false
    }
  }

  repoDir(repoKey: string): string {
    return path.join(this.rootDir, wikiRepoHash(repoKey))
  }

  pageFilePath(repoKey: string, pageId: WikiPageIdType): string {
    const parsed = WikiPageId.parse(pageId)
    const dir = path.resolve(this.repoDir(repoKey))
    const resolved = path.resolve(dir, `${parsed}.md`)
    const rel = path.relative(dir, resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`unsafe wiki page path: ${pageId}`)
    }
    return resolved
  }

  private open(): DatabaseSync {
    if (this.migrating) {
      throw new Rejection('wiki-storage-migrating', 'Wiki 存储目录正在迁移中，请稍后再试')
    }
    return this.openInternal()
  }

  private openInternal(): DatabaseSync {
    if (this.closed) throw new Error('ProjectWikiStore is closed')
    if (this.db) return this.db
    // Synchronous mkdir only happens once when the user actively enables Wiki.
    const dbFile = path.join(this.rootDir, 'wiki.sqlite')
    mkdirSync(this.rootDir, { recursive: true })
    const db = new DatabaseSync(dbFile)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = WAL')
    const versionRow = db.prepare('PRAGMA user_version').get()
    const current = typeof versionRow === 'object' && versionRow !== null && 'user_version' in versionRow && typeof versionRow.user_version === 'number'
      ? versionRow.user_version
      : 0
    for (let i = current; i < WIKI_MIGRATIONS.length; i++) {
      const sql = WIKI_MIGRATIONS[i]
      if (!sql) continue
      db.exec('BEGIN')
      try {
        db.exec(sql)
        db.exec(`PRAGMA user_version = ${i + 1}`)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        db.close()
        throw error
      }
    }
    this.db = db
    return db
  }

  close(): void {
    this.closed = true
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }

  globalSettings(): WikiGlobalSettingsType {
    const row = this.open().prepare('SELECT settings_json AS settingsJson FROM wiki_global_settings WHERE id = 1').get()
    const raw = typeof row === 'object' && row !== null && 'settingsJson' in row && typeof row.settingsJson === 'string'
      ? row.settingsJson
      : null
    return parseJsonSafe(raw, WikiGlobalSettings, DEFAULT_WIKI_GLOBAL_SETTINGS)
  }

  updateGlobalSettings(
    patch: Omit<Partial<WikiGlobalSettingsType>, 'autoThresholds'> & { autoThresholds?: Partial<WikiAutoThresholdsType> }
  ): WikiGlobalSettingsType {
    const current = this.globalSettings()
    const next = WikiGlobalSettings.parse({
      ...current,
      ...patch,
      autoThresholds: patch.autoThresholds
        ? { ...current.autoThresholds, ...patch.autoThresholds }
        : current.autoThresholds
    })
    this.open().prepare(`INSERT INTO wiki_global_settings (id, settings_json, updated_at)
      VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`).run(JSON.stringify(next), this.now())
    return next
  }

  private dayKey(): string {
    const d = new Date(this.now())
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }

  listProjects(): WikiProjectSettingsType[] {
    const db = this.open()
    const rows = db.prepare(`${PROJECT_ROW_SELECT} FROM wiki_projects ORDER BY updated_at DESC`).all()
    return rows.map((row) => this.hydrateProject(db, ProjectRow.parse(row)))
  }

  getProject(repoKey: string): WikiProjectSettingsType | null {
    const db = this.open()
    const row = db.prepare(`${PROJECT_ROW_SELECT} FROM wiki_projects WHERE repo_key = ?`).get(repoKey)
    return row ? this.hydrateProject(db, ProjectRow.parse(row)) : null
  }

  setProjectError(repoKey: string, error: WikiLastErrorType | null): void {
    const db = this.open()
    db.prepare(`UPDATE wiki_projects SET last_error_json = ? WHERE repo_key = ?`)
      .run(error ? JSON.stringify(error) : null, repoKey)
  }

  recordFailure(repoKey: string, pauseReason?: string): { consecutiveFailures: number; paused: boolean } {
    const db = this.open()
    const row = db.prepare('SELECT consecutive_failures AS count FROM wiki_projects WHERE repo_key = ?').get(repoKey)
    const prev = typeof row === 'object' && row !== null && 'count' in row && typeof row.count === 'number' ? row.count : 0
    const next = prev + 1
    const paused = next >= WIKI_FAILURES_TO_PAUSE
    const reason = paused ? (pauseReason ?? `连续失败 ${next} 次，已自动暂停后台整理`) : null
    db.prepare('UPDATE wiki_projects SET consecutive_failures = ?, auto_paused_reason = COALESCE(?, auto_paused_reason) WHERE repo_key = ?')
      .run(next, reason, repoKey)
    return { consecutiveFailures: next, paused }
  }

  resetFailures(repoKey: string): void {
    this.open().prepare('UPDATE wiki_projects SET consecutive_failures = 0, auto_paused_reason = NULL WHERE repo_key = ?').run(repoKey)
  }

  dailyAutoRuns(repoKey: string): number {
    const row = this.open().prepare('SELECT auto_runs_day AS day, auto_runs_count AS count FROM wiki_projects WHERE repo_key = ?').get(repoKey)
    if (typeof row !== 'object' || row === null || !('day' in row) || !('count' in row)) return 0
    return row.day === this.dayKey() && typeof row.count === 'number' ? row.count : 0
  }

  incrementDailyAutoRun(repoKey: string): number {
    const today = this.dayKey()
    const next = this.dailyAutoRuns(repoKey) + 1
    this.open().prepare('UPDATE wiki_projects SET auto_runs_day = ?, auto_runs_count = ? WHERE repo_key = ?')
      .run(today, next, repoKey)
    return next
  }

  // Counts the times an agent asked for the catalog (wiki_index); the panel's own refreshes are not recorded.
  recordIndexRead(repoKey: string): void {
    this.open().prepare('UPDATE wiki_projects SET index_read_count = index_read_count + 1, last_index_read_at = ? WHERE repo_key = ?')
      .run(this.now(), repoKey)
  }

  indexReadStats(repoKey: string): { indexReadCount: number; lastIndexReadAt: number | null } {
    const row = this.open().prepare('SELECT index_read_count AS indexReadCount, last_index_read_at AS lastIndexReadAt FROM wiki_projects WHERE repo_key = ?').get(repoKey)
    const parsed = z.object({ indexReadCount: z.number().nullable(), lastIndexReadAt: z.number().nullable() }).safeParse(row)
    if (!parsed.success) return { indexReadCount: 0, lastIndexReadAt: null }
    return { indexReadCount: parsed.data.indexReadCount ?? 0, lastIndexReadAt: parsed.data.lastIndexReadAt }
  }

  upsertProject(input: {
    repoKey: string
    projectPath: string
    enabled?: boolean
    model?: WikiModelChoiceType | null
    density?: WikiDensityType | null
    writePolicy?: WikiWritePolicyType | null
    autoMaintain?: WikiAutoMaintainType | null
    automationMode?: WikiAutomationModeType | null
    resumeAuto?: boolean
  }): WikiProjectSettingsType {
    const db = this.open()
    const prev = this.getProject(input.repoKey)
    const enabled = input.enabled ?? prev?.enabled ?? false
    const model = input.model === undefined ? (prev?.model ?? null) : input.model
    const density = input.density === undefined ? (prev?.density ?? null) : input.density
    const writePolicy = input.writePolicy === undefined ? (prev?.writePolicy ?? null) : input.writePolicy
    const autoMaintain = input.autoMaintain === undefined ? (prev?.autoMaintain ?? null) : input.autoMaintain
    // If a legacy client modifies writePolicy/autoMaintain without automationMode, clear automationMode so legacy takes effect.
    const automationMode = input.automationMode !== undefined
      ? input.automationMode
      : (input.writePolicy !== undefined || input.autoMaintain !== undefined ? null : (prev?.automationMode ?? null))
    const updatedAt = this.now()
    db.prepare(`INSERT INTO wiki_projects (repo_key, project_path, enabled, model_json, density, write_policy, auto_maintain, automation_mode, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo_key) DO UPDATE SET
        project_path = excluded.project_path,
        enabled = excluded.enabled,
        model_json = excluded.model_json,
        density = excluded.density,
        write_policy = excluded.write_policy,
        auto_maintain = excluded.auto_maintain,
        automation_mode = excluded.automation_mode,
        updated_at = excluded.updated_at`).run(
      input.repoKey,
      input.projectPath,
      enabled ? 1 : 0,
      model ? JSON.stringify(model) : null,
      density,
      writePolicy,
      autoMaintain,
      automationMode,
      updatedAt
    )
    if (input.resumeAuto) this.resetFailures(input.repoKey)
    const saved = this.getProject(input.repoKey)
    if (!saved) throw new Error('failed to persist wiki project settings')
    return saved
  }

  private hydrateProject(db: DatabaseSync, raw: z.infer<typeof ProjectRow>): WikiProjectSettingsType {
    const counts = db.prepare(`SELECT
      SUM(CASE WHEN status IN ('fresh', 'stale') THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN status = 'fresh' THEN 1 ELSE 0 END) AS fresh,
      SUM(CASE WHEN status = 'stale' THEN 1 ELSE 0 END) AS stale
      FROM wiki_pages WHERE repo_key = ?`).get(raw.repoKey)
    const draftRow = db.prepare(`SELECT COUNT(*) AS pending FROM wiki_drafts WHERE repo_key = ? AND status = 'pending'`).get(raw.repoKey)
    const num = (obj: unknown, key: string): number => {
      const parsed = z.record(z.string(), z.unknown()).safeParse(obj)
      if (!parsed.success) return 0
      const v = parsed.data[key]
      return typeof v === 'number' ? v : 0
    }
    const model = raw.modelJson ? parseJsonSafe(raw.modelJson, WikiModelChoice.nullable(), null) : null
    const density = raw.density ? parseJsonSafe(JSON.stringify(raw.density), WikiDensity.nullable(), null) : null
    const writePolicy = raw.writePolicy ? parseJsonSafe(JSON.stringify(raw.writePolicy), WikiWritePolicy.nullable(), null) : null
    const autoMaintain = raw.autoMaintain ? parseJsonSafe(JSON.stringify(raw.autoMaintain), WikiAutoMaintain.nullable(), null) : null
    const automationMode = raw.automationMode ? parseJsonSafe(JSON.stringify(raw.automationMode), WikiAutomationMode.nullable(), null) : null
    const lastError = raw.lastErrorJson ? parseJsonSafe(raw.lastErrorJson, WikiLastError.nullable(), null) : null
    const autoRunsToday = raw.autoRunsDay === this.dayKey() ? (raw.autoRunsCount ?? 0) : 0
    return WikiProjectSettings.parse({
      repoKey: raw.repoKey,
      projectPath: raw.projectPath,
      enabled: raw.enabled !== 0,
      model,
      density,
      writePolicy,
      autoMaintain,
      automationMode,
      consecutiveFailures: raw.consecutiveFailures ?? 0,
      autoPausedReason: raw.autoPausedReason ?? null,
      autoRunsToday,
      pageCount: num(counts, 'total'),
      freshCount: num(counts, 'fresh'),
      staleCount: num(counts, 'stale'),
      pendingDraftCount: num(draftRow, 'pending'),
      lastError,
      updatedAt: raw.updatedAt
    })
  }

  listPages(repoKey: string): WikiPageMetaType[] {
    const rows = this.open().prepare(`${PAGE_ROW_SELECT} FROM wiki_pages WHERE repo_key = ? ORDER BY category, page_id`).all(repoKey)
    return rows.map((row) => this.parsePageRow(row))
  }

  getPage(repoKey: string, pageId: WikiPageIdType): WikiPageMetaType | null {
    const row = this.open().prepare(`${PAGE_ROW_SELECT} FROM wiki_pages WHERE repo_key = ? AND page_id = ?`).get(repoKey, pageId)
    return row ? this.parsePageRow(row) : null
  }

  private parsePageRow(row: unknown): WikiPageMetaType {
    const raw = PageRow.parse(row)
    const category = WikiCategory.parse(raw.category)
    const section = raw.section ? parseJsonSafe(JSON.stringify(raw.section), WikiPageSection.nullable(), null) : null
    const topicKind = raw.topicKind ? parseJsonSafe(JSON.stringify(raw.topicKind), WikiTopicKind.nullable(), null) : null
    const scopePaths = raw.scopePathsJson ? parseJsonSafe(raw.scopePathsJson, z.array(z.string()), []) : undefined
    return WikiPageMeta.parse({
      repoKey: raw.repoKey,
      pageId: raw.pageId,
      category,
      section: section ?? wikiSectionOf({ pageId: raw.pageId, category }),
      parentId: raw.parentId ?? null,
      ...(scopePaths ? { scopePaths } : {}),
      whenToRead: raw.whenToRead ?? null,
      topicKind,
      title: raw.title,
      summary: raw.summary,
      sources: parseJsonSafe(raw.sourcesJson, z.array(z.string()), []),
      lastVerifiedCommit: raw.lastVerifiedCommit,
      density: WikiDensity.parse(raw.density),
      status: WikiPageStatus.parse(raw.status),
      charCount: raw.charCount,
      readCount: raw.readCount,
      lastReadAt: raw.lastReadAt,
      updatedAt: raw.updatedAt
    })
  }

  reverseIndex(repoKey: string): Map<string, WikiPageIdType> {
    const rows = this.open().prepare('SELECT rel_path AS relPath, page_id AS pageId FROM wiki_page_sources WHERE repo_key = ? ORDER BY page_id').all(repoKey)
    const map = new Map<string, WikiPageIdType>()
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || !('relPath' in row) || !('pageId' in row)) continue
      const rel = typeof row.relPath === 'string' ? row.relPath : null
      const page = typeof row.pageId === 'string' ? WikiPageId.safeParse(row.pageId) : null
      if (rel && page?.success && !map.has(rel)) map.set(rel, page.data)
    }
    return map
  }

  async readPageBody(repoKey: string, pageId: WikiPageIdType): Promise<string | null> {
    const file = this.pageFilePath(repoKey, pageId)
    const raw = await readFile(file, 'utf8').catch(() => null)
    if (raw === null) return null
    return parseWikiFrontmatter(raw).body
  }

  async readPageRaw(repoKey: string, pageId: WikiPageIdType): Promise<string | null> {
    const file = this.pageFilePath(repoKey, pageId)
    return readFile(file, 'utf8').catch(() => null)
  }

  // Persists the Markdown file atomically first, then updates SQLite metadata, reverse index, index.md and log.md.
  async savePage(params: {
    repoKey: string
    pageId: WikiPageIdType
    title: string
    summary: string
    sources: readonly string[]
    lastVerifiedCommit: string | null
    density: WikiDensityType
    status: z.infer<typeof WikiPageStatus>
    body: string
    section?: WikiPageSectionType
    parentId?: string | null
    scopePaths?: readonly string[]
    whenToRead?: string | null
    topicKind?: WikiTopicKindType | null
    logAction?: string
  }): Promise<WikiPageMetaType> {
    const category: WikiCategoryType = params.pageId.startsWith('flows/')
      ? 'flows'
      : params.pageId.startsWith('decisions/')
      ? 'decisions'
      : 'modules'
    const existing = this.getPage(params.repoKey, params.pageId)
    const section = params.section ?? existing?.section ?? wikiSectionOf({ pageId: params.pageId, category })
    const normalizedSources = [...new Set(params.sources.map(normalizeWikiRelPath).filter((item): item is string => item !== null))].slice(0, WIKI_MAX_SOURCES_PER_PAGE)
    // Backfill module hierarchy metadata from linked sources so manually created pages land in the right tree folder.
    let inferredDir: string | null = null
    if (section === 'modules' && normalizedSources.length > 0) {
      const first = normalizedSources[0]!
      const parts = first.split('/')
      if ((parts[0] === 'packages' || parts[0] === 'apps') && parts.length >= 3) {
        inferredDir = parts[2] === 'src' && parts.length >= 5
          ? `${parts[0]}/${parts[1]}/src/${parts[3]}`
          : parts[2] === 'src'
          ? `${parts[0]}/${parts[1]}/src`
          : `${parts[0]}/${parts[1]}`
      } else if (parts[0] === 'src' && parts.length >= 3) {
        inferredDir = `src/${parts[1]}`
      } else if (parts.length > 1) {
        inferredDir = parts[0]!
      } else {
        inferredDir = 'root'
      }
    }
    const inferredParentId = (() => {
      if (!inferredDir || inferredDir === 'root') return null
      const parts = inferredDir.split('/')
      if ((parts[0] === 'packages' || parts[0] === 'apps') && parts.length >= 3) {
        return `${parts[0]}/${parts[1]}`
      }
      return parts.length <= 1 ? null : parts.slice(0, -1).join('/')
    })()
    const parentId = params.parentId !== undefined
      ? params.parentId
      : (existing?.parentId ?? inferredParentId)
    const scopePaths = params.scopePaths !== undefined
      ? [...params.scopePaths]
      : (existing?.scopePaths && existing.scopePaths.length > 0
        ? existing.scopePaths
        : inferredDir ? [inferredDir] : undefined)
    const safeTitle = clampWikiTitle(params.title, params.pageId)
    const safeSummary = clampWikiSummary(params.summary, safeTitle)
    const whenToRead = params.whenToRead !== undefined
      ? (params.whenToRead ? params.whenToRead.trim().slice(0, 200) : null)
      : (existing?.whenToRead ?? null)
    const topicKind = params.topicKind !== undefined
      ? params.topicKind
      : (section === 'topics'
        ? (existing?.topicKind ?? inferWikiTopicKind(`${safeTitle}\n${safeSummary}\n${params.body.slice(0, 400)}`))
        : null)
    const updatedAt = this.now()
    const body = params.body.trim()
    const fullMarkdown = renderWikiMarkdown({
      title: safeTitle,
      summary: safeSummary,
      sources: normalizedSources,
      lastVerifiedCommit: params.lastVerifiedCommit,
      density: params.density,
      updatedAt
    }, body)
    await writeAtomicText(this.pageFilePath(params.repoKey, params.pageId), fullMarkdown)

    const db = this.open()
    db.exec('BEGIN')
    try {
      db.prepare(`INSERT INTO wiki_pages (
          repo_key, page_id, category, section, parent_id, scope_paths_json, when_to_read, topic_kind,
          title, summary, sources_json, last_verified_commit,
          density, status, char_count, read_count, unverified_sources_json, last_read_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?)
        ON CONFLICT(repo_key, page_id) DO UPDATE SET
          category = excluded.category,
          section = excluded.section,
          parent_id = excluded.parent_id,
          scope_paths_json = excluded.scope_paths_json,
          when_to_read = excluded.when_to_read,
          topic_kind = excluded.topic_kind,
          title = excluded.title,
          summary = excluded.summary,
          sources_json = excluded.sources_json,
          last_verified_commit = excluded.last_verified_commit,
          density = excluded.density,
          status = excluded.status,
          char_count = excluded.char_count,
          unverified_sources_json = NULL,
          updated_at = excluded.updated_at`).run(
        params.repoKey,
        params.pageId,
        category,
        section,
        parentId,
        scopePaths ? JSON.stringify(scopePaths) : null,
        whenToRead,
        topicKind,
        safeTitle,
        safeSummary,
        JSON.stringify(normalizedSources),
        params.lastVerifiedCommit,
        params.density,
        params.status,
        body.length,
        updatedAt
      )
      db.prepare('DELETE FROM wiki_page_sources WHERE repo_key = ? AND page_id = ?').run(params.repoKey, params.pageId)
      const insertSource = db.prepare('INSERT OR IGNORE INTO wiki_page_sources (repo_key, rel_path, page_id) VALUES (?, ?, ?)')
      for (const rel of normalizedSources) insertSource.run(params.repoKey, rel, params.pageId)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    await this.rebuildIndexFile(params.repoKey)
    if (params.logAction) {
      await this.appendLog(params.repoKey, params.logAction, `${params.pageId} (${safeTitle})`)
    }
    const saved = this.getPage(params.repoKey, params.pageId)
    if (!saved) throw new Error(`wiki page missing after save: ${params.pageId}`)
    return saved
  }

  updatePageStatus(repoKey: string, pageId: WikiPageIdType, status: z.infer<typeof WikiPageStatus>): void {
    this.open().prepare('UPDATE wiki_pages SET status = ? WHERE repo_key = ? AND page_id = ?').run(status, repoKey, pageId)
  }

  markPageVerified(repoKey: string, pageId: WikiPageIdType, commit: string): void {
    this.open()
      .prepare(`UPDATE wiki_pages SET last_verified_commit = ?, status = 'fresh', unverified_sources_json = NULL, updated_at = ? WHERE repo_key = ? AND page_id = ?`)
      .run(commit, this.now(), repoKey, pageId)
  }

  unverifiedSources(repoKey: string, pageId: WikiPageIdType): string[] {
    const row = this.open()
      .prepare('SELECT unverified_sources_json AS unverifiedJson FROM wiki_pages WHERE repo_key = ? AND page_id = ?')
      .get(repoKey, pageId)
    const raw = typeof row === 'object' && row !== null && 'unverifiedJson' in row && typeof row.unverifiedJson === 'string'
      ? row.unverifiedJson
      : null
    return parseJsonSafe(raw, z.array(z.string()), [])
  }

  setUnverifiedSources(repoKey: string, pageId: WikiPageIdType, sources: readonly string[]): void {
    const normalized = [...new Set(sources.map(normalizeWikiRelPath).filter((item): item is string => item !== null))]
    this.open()
      .prepare('UPDATE wiki_pages SET unverified_sources_json = ? WHERE repo_key = ? AND page_id = ?')
      .run(normalized.length > 0 ? JSON.stringify(normalized) : null, repoKey, pageId)
  }

  async archivePage(repoKey: string, pageId: WikiPageIdType): Promise<void> {
    const db = this.open()
    db.exec('BEGIN')
    try {
      db.prepare('UPDATE wiki_pages SET status = ?, unverified_sources_json = NULL, updated_at = ? WHERE repo_key = ? AND page_id = ?')
        .run('archived', this.now(), repoKey, pageId)
      db.prepare('DELETE FROM wiki_page_sources WHERE repo_key = ? AND page_id = ?').run(repoKey, pageId)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    await this.rebuildIndexFile(repoKey)
  }

  async deletePage(repoKey: string, pageId: WikiPageIdType): Promise<boolean> {
    const existing = this.getPage(repoKey, pageId)
    if (!existing) return false
    const db = this.open()
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM wiki_pages WHERE repo_key = ? AND page_id = ?').run(repoKey, pageId)
      db.prepare('DELETE FROM wiki_page_sources WHERE repo_key = ? AND page_id = ?').run(repoKey, pageId)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    await unlink(this.pageFilePath(repoKey, pageId)).catch(() => {})
    await this.rebuildIndexFile(repoKey)
    return true
  }

  // Appends newly discovered source files to an existing page without touching its curated Markdown body.
  async mergePageSources(
    repoKey: string,
    pageId: WikiPageIdType,
    newSources: readonly string[],
    markStale: boolean
  ): Promise<number> {
    const existing = this.getPage(repoKey, pageId)
    if (!existing) return 0
    const body = await this.readPageBody(repoKey, pageId)
    if (body === null) return 0

    const seen = new Set(existing.sources)
    const additions: string[] = []
    for (const raw of newSources) {
      const rel = normalizeWikiRelPath(raw)
      if (!rel || seen.has(rel)) continue
      if (existing.sources.length + additions.length >= WIKI_MAX_SOURCES_PER_PAGE) break
      seen.add(rel)
      additions.push(rel)
    }
    if (additions.length === 0) return 0

    const mergedSources = [...existing.sources, ...additions]
    const nextUnverified = markStale
      ? [...new Set([...this.unverifiedSources(repoKey, pageId), ...additions])]
      : this.unverifiedSources(repoKey, pageId)
    const nextStatus = markStale && existing.status === 'fresh' ? 'stale' : existing.status
    const updatedAt = this.now()
    const fullMarkdown = renderWikiMarkdown({
      title: existing.title,
      summary: existing.summary,
      sources: mergedSources,
      lastVerifiedCommit: existing.lastVerifiedCommit,
      density: existing.density,
      updatedAt
    }, body)
    await writeAtomicText(this.pageFilePath(repoKey, pageId), fullMarkdown)

    const db = this.open()
    db.exec('BEGIN')
    try {
      db.prepare('UPDATE wiki_pages SET sources_json = ?, status = ?, unverified_sources_json = ?, updated_at = ? WHERE repo_key = ? AND page_id = ?')
        .run(
          JSON.stringify(mergedSources),
          nextStatus,
          nextUnverified.length > 0 ? JSON.stringify(nextUnverified) : null,
          updatedAt,
          repoKey,
          pageId
        )
      const insertSource = db.prepare('INSERT OR IGNORE INTO wiki_page_sources (repo_key, rel_path, page_id) VALUES (?, ?, ?)')
      for (const rel of additions) insertSource.run(repoKey, rel, pageId)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return additions.length
  }

  recordPageRead(
    repoKey: string,
    pageId: WikiPageIdType,
    conversationId: string | null,
    stale: boolean,
    source: 'mcp' | 'file' = 'mcp'
  ): void {
    const db = this.open()
    const ts = this.now()
    const fileDelta = source === 'file' ? 1 : 0
    db.exec('BEGIN')
    try {
      db.prepare('UPDATE wiki_pages SET read_count = read_count + 1, last_read_at = ? WHERE repo_key = ? AND page_id = ?').run(ts, repoKey, pageId)
      if (conversationId) {
        let followedDelta = 0
        const hintUpdate = db.prepare('UPDATE wiki_hint_sent SET followed = 1 WHERE conversation_id = ? AND page_id = ? AND followed = 0')
          .run(conversationId, pageId)
        if (Number(hintUpdate.changes) > 0) followedDelta = 1

        const existing = db.prepare('SELECT id FROM wiki_telemetry WHERE repo_key = ? AND conversation_id = ?').get(repoKey, conversationId)
        if (typeof existing === 'object' && existing !== null && 'id' in existing && typeof existing.id === 'string') {
          db.prepare('UPDATE wiki_telemetry SET reads = reads + 1, file_reads = file_reads + ?, stale_reads = stale_reads + ?, hints_followed = hints_followed + ?, at = ? WHERE id = ?')
            .run(fileDelta, stale ? 1 : 0, followedDelta, ts, existing.id)
        } else {
          db.prepare('INSERT INTO wiki_telemetry (id, repo_key, conversation_id, reads, file_reads, stale_reads, hints_shown, hints_followed, at) VALUES (?, ?, ?, 1, ?, ?, 0, ?, ?)')
            .run(randomUUID(), repoKey, conversationId, fileDelta, stale ? 1 : 0, followedDelta, ts)
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  getStageNote(conversationId: string, stageId: string): { found: true; note: string | null } | { found: false } {
    const row = this.open()
      .prepare('SELECT note FROM wiki_stage_notes WHERE conversation_id = ? AND stage_id = ?')
      .get(conversationId, stageId)
    if (!row || typeof row !== 'object' || !('note' in row)) return { found: false }
    return { found: true, note: typeof row.note === 'string' ? row.note : null }
  }

  saveStageNote(conversationId: string, stageId: string, repoKey: string, note: string | null): void {
    this.open().prepare(`INSERT INTO wiki_stage_notes (conversation_id, stage_id, repo_key, note, built_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, stage_id) DO UPDATE SET
        repo_key = excluded.repo_key,
        note = excluded.note,
        built_at = excluded.built_at`).run(conversationId, stageId, repoKey, note, this.now())
  }

  copyStageNote(from: { conversationId: string; stageId: string }, to: { conversationId: string; stageId: string }): void {
    const row = this.open()
      .prepare('SELECT repo_key AS repoKey, note FROM wiki_stage_notes WHERE conversation_id = ? AND stage_id = ?')
      .get(from.conversationId, from.stageId)
    if (!row || typeof row !== 'object' || !('repoKey' in row) || typeof row.repoKey !== 'string') return
    const note = 'note' in row && typeof row.note === 'string' ? row.note : null
    this.saveStageNote(to.conversationId, to.stageId, row.repoKey, note)
  }

  dropConversationStageNotes(conversationId: string): void {
    this.open().prepare('DELETE FROM wiki_stage_notes WHERE conversation_id = ?').run(conversationId)
  }

  sentHintPageIds(conversationId: string): Set<WikiPageIdType> {
    const rows = this.open().prepare('SELECT page_id AS pageId FROM wiki_hint_sent WHERE conversation_id = ?').all(conversationId)
    const set = new Set<WikiPageIdType>()
    for (const row of rows) {
      if (typeof row === 'object' && row !== null && 'pageId' in row && typeof row.pageId === 'string') {
        const parsed = WikiPageId.safeParse(row.pageId)
        if (parsed.success) set.add(parsed.data)
      }
    }
    return set
  }

  markHintsSent(repoKey: string, conversationId: string, pageIds: readonly WikiPageIdType[]): number {
    if (pageIds.length === 0) return 0
    const db = this.open()
    const ts = this.now()
    let inserted = 0
    db.exec('BEGIN')
    try {
      const insertHint = db.prepare('INSERT OR IGNORE INTO wiki_hint_sent (conversation_id, page_id, repo_key, followed, at) VALUES (?, ?, ?, 0, ?)')
      for (const pageId of pageIds) {
        const res = insertHint.run(conversationId, pageId, repoKey, ts)
        if (Number(res.changes) > 0) inserted++
      }
      if (inserted > 0) {
        const existing = db.prepare('SELECT id FROM wiki_telemetry WHERE repo_key = ? AND conversation_id = ?').get(repoKey, conversationId)
        if (typeof existing === 'object' && existing !== null && 'id' in existing && typeof existing.id === 'string') {
          db.prepare('UPDATE wiki_telemetry SET hints_shown = hints_shown + ?, at = ? WHERE id = ?')
            .run(inserted, ts, existing.id)
        } else {
          db.prepare('INSERT INTO wiki_telemetry (id, repo_key, conversation_id, reads, file_reads, stale_reads, hints_shown, hints_followed, at) VALUES (?, ?, ?, 0, 0, 0, ?, 0, ?)')
            .run(randomUUID(), repoKey, conversationId, inserted, ts)
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return inserted
  }

  copyConversationHints(fromConversationId: string, toConversationId: string): void {
    if (!fromConversationId || !toConversationId || fromConversationId === toConversationId) return
    const db = this.open()
    db.prepare(`INSERT OR IGNORE INTO wiki_hint_sent (conversation_id, repo_key, page_id, at)
      SELECT ?, repo_key, page_id, ? FROM wiki_hint_sent WHERE conversation_id = ?`).run(toConversationId, this.now(), fromConversationId)
  }

  dropConversationHints(conversationId: string): void {
    this.open().prepare('DELETE FROM wiki_hint_sent WHERE conversation_id = ?').run(conversationId)
  }

  addPendingNote(input: Omit<WikiPendingNoteType, 'id' | 'createdAt'>): WikiPendingNoteType {
    const db = this.open()
    const createdAt = this.now()
    const fact = input.fact.trim().slice(0, 2_000)
    const files = [...new Set(input.evidenceFiles.map(normalizeWikiRelPath).filter((item): item is string => item !== null))]
    const existingRow = db.prepare(`SELECT id, evidence_files_json AS evidenceFilesJson, tainted
      FROM wiki_pending_notes
      WHERE repo_key = ? AND kind = ? AND COALESCE(target_page_id, '') = COALESCE(?, '') AND fact = ?
      LIMIT 1`).get(input.repoKey, input.kind, input.targetPageId, fact)

    if (typeof existingRow === 'object' && existingRow !== null && 'id' in existingRow && typeof existingRow.id === 'string') {
      const prevFiles = parseJsonSafe(
        'evidenceFilesJson' in existingRow && typeof existingRow.evidenceFilesJson === 'string' ? existingRow.evidenceFilesJson : null,
        z.array(z.string()),
        []
      )
      const mergedFiles = [...new Set([...prevFiles, ...files])]
      const mergedTainted = (('tainted' in existingRow && Number(existingRow.tainted) !== 0) || input.tainted)
      db.prepare(`UPDATE wiki_pending_notes
        SET evidence_files_json = ?, tainted = ?, created_at = ?
        WHERE id = ?`).run(JSON.stringify(mergedFiles), mergedTainted ? 1 : 0, createdAt, existingRow.id)
      return WikiPendingNote.parse({
        ...input,
        id: existingRow.id,
        fact,
        evidenceFiles: mergedFiles,
        tainted: mergedTainted,
        createdAt
      })
    }

    const id = randomUUID()
    db.exec('BEGIN')
    try {
      db.prepare(`INSERT INTO wiki_pending_notes (
        id, repo_key, kind, target_page_id, fact, evidence_files_json, source_conversation_id, tainted, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id,
        input.repoKey,
        input.kind,
        input.targetPageId,
        fact,
        JSON.stringify(files),
        input.sourceConversationId,
        input.tainted ? 1 : 0,
        createdAt
      )
      // Cap per-repo pending notes to the newest 200 so listPendingNotes(LIMIT 200) never starves new clues.
      db.prepare(`DELETE FROM wiki_pending_notes WHERE repo_key = ? AND id NOT IN (
        SELECT id FROM wiki_pending_notes WHERE repo_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 200
      )`).run(input.repoKey, input.repoKey)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return WikiPendingNote.parse({
      ...input,
      id,
      fact,
      evidenceFiles: files,
      createdAt
    })
  }

  listPendingNotes(repoKey: string): WikiPendingNoteType[] {
    const rows = this.open().prepare(`SELECT id, repo_key AS repoKey, kind, target_page_id AS targetPageId,
      fact, evidence_files_json AS evidenceFilesJson, source_conversation_id AS sourceConversationId,
      tainted, created_at AS createdAt
      FROM wiki_pending_notes WHERE repo_key = ? ORDER BY created_at ASC LIMIT 200`).all(repoKey)
    return rows.map((row) => {
      const raw = PendingNoteRow.parse(row)
      return WikiPendingNote.parse({
        id: raw.id,
        repoKey: raw.repoKey,
        kind: WikiPendingNoteKind.parse(raw.kind),
        targetPageId: raw.targetPageId,
        fact: raw.fact,
        evidenceFiles: parseJsonSafe(raw.evidenceFilesJson, z.array(z.string()), []),
        sourceConversationId: raw.sourceConversationId,
        tainted: raw.tainted !== 0,
        createdAt: raw.createdAt
      })
    })
  }

  clearPendingNotes(repoKey: string, ids: readonly string[]): void {
    if (ids.length === 0) return
    const db = this.open()
    db.exec('BEGIN')
    try {
      const stmt = db.prepare('DELETE FROM wiki_pending_notes WHERE repo_key = ? AND id = ?')
      for (const id of ids) stmt.run(repoKey, id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  dismissPendingNotes(repoKey: string, targetPageId?: WikiPageIdType): number {
    const db = this.open()
    const res = targetPageId
      ? db.prepare('DELETE FROM wiki_pending_notes WHERE repo_key = ? AND target_page_id = ?').run(repoKey, targetPageId)
      : db.prepare('DELETE FROM wiki_pending_notes WHERE repo_key = ?').run(repoKey)
    return Number(res.changes)
  }

  dismissPendingNotesByConversation(repoKey: string, conversationId: string): number {
    const res = this.open().prepare('DELETE FROM wiki_pending_notes WHERE repo_key = ? AND source_conversation_id = ?').run(repoKey, conversationId)
    return Number(res.changes)
  }

  recordDismissedDraft(repoKey: string, targetPageId: WikiPageIdType, summary: string): void {
    const clean = summary.trim().slice(0, 240)
    if (!clean) return
    const fingerprint = createHash('sha256').update(`${targetPageId}|${clean.toLowerCase().replace(/\s+/g, ' ')}`).digest('hex').slice(0, 16)
    const db = this.open()
    db.exec('BEGIN')
    try {
      db.prepare('INSERT INTO wiki_dismissed (id, repo_key, target_page_id, fingerprint, summary, at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), repoKey, targetPageId, fingerprint, clean, this.now())
      db.prepare(`DELETE FROM wiki_dismissed WHERE repo_key = ? AND id NOT IN (
        SELECT id FROM wiki_dismissed WHERE repo_key = ? ORDER BY at DESC LIMIT 50
      )`).run(repoKey, repoKey)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  listDismissedForPage(repoKey: string, targetPageId: WikiPageIdType, limit = 5): Array<{ fingerprint: string; summary: string; at: number }> {
    const rows = this.open()
      .prepare('SELECT fingerprint, summary, at FROM wiki_dismissed WHERE repo_key = ? AND target_page_id = ? ORDER BY at DESC LIMIT ?')
      .all(repoKey, targetPageId, limit)
    return rows.flatMap((row) => {
      const parsed = z.object({ fingerprint: z.string(), summary: z.string(), at: z.number() }).safeParse(row)
      return parsed.success ? [parsed.data] : []
    })
  }

  hasDismissedSummary(repoKey: string, targetPageId: WikiPageIdType, summary: string): boolean {
    const clean = summary.trim().slice(0, 240)
    if (!clean) return false
    const fingerprint = createHash('sha256').update(`${targetPageId}|${clean.toLowerCase().replace(/\s+/g, ' ')}`).digest('hex').slice(0, 16)
    const row = this.open()
      .prepare('SELECT 1 AS hit FROM wiki_dismissed WHERE repo_key = ? AND target_page_id = ? AND fingerprint = ? LIMIT 1')
      .get(repoKey, targetPageId, fingerprint)
    return Boolean(row)
  }

  pruneExpiredPendingNotes(repoKey: string, maxAgeMs = 7 * 24 * 60 * 60_000): number {
    const cutoff = this.now() - maxAgeMs
    const res = this.open().prepare('DELETE FROM wiki_pending_notes WHERE repo_key = ? AND created_at < ?').run(repoKey, cutoff)
    return Number(res.changes)
  }

  savePageRevision(
    repoKey: string,
    page: Pick<WikiPageMetaType, 'pageId' | 'title' | 'summary' | 'sources' | 'lastVerifiedCommit'>,
    markdown: string,
    origin: WikiDraftOriginType
  ): WikiPageRevisionType {
    const db = this.open()
    const id = randomUUID()
    const createdAt = this.now()
    const safeTitle = clampWikiTitle(page.title, page.pageId)
    const safeSummary = clampWikiSummary(page.summary, safeTitle)
    db.exec('BEGIN')
    try {
      db.prepare(`INSERT INTO wiki_page_revisions (
        id, repo_key, page_id, title, summary, sources_json, last_verified_commit, markdown, origin, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id,
        repoKey,
        page.pageId,
        safeTitle,
        safeSummary,
        JSON.stringify(page.sources),
        page.lastVerifiedCommit,
        markdown,
        origin,
        createdAt
      )
      // Keep only the newest WIKI_MAX_REVISIONS_PER_PAGE snapshots per page to bound wiki.sqlite size.
      db.prepare(`DELETE FROM wiki_page_revisions WHERE repo_key = ? AND page_id = ? AND id NOT IN (
        SELECT id FROM wiki_page_revisions WHERE repo_key = ? AND page_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
      )`).run(repoKey, page.pageId, repoKey, page.pageId, WIKI_MAX_REVISIONS_PER_PAGE)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return WikiPageRevision.parse({
      id,
      repoKey,
      pageId: page.pageId,
      title: safeTitle,
      summary: safeSummary,
      sources: [...page.sources],
      lastVerifiedCommit: page.lastVerifiedCommit,
      markdown,
      origin,
      createdAt
    })
  }

  dismissPendingDraftsForPage(repoKey: string, pageId: WikiPageIdType): number {
    const res = this.open()
      .prepare(`UPDATE wiki_drafts SET status = 'rejected' WHERE repo_key = ? AND target_page_id = ? AND status = 'pending'`)
      .run(repoKey, pageId)
    return Number(res.changes)
  }

  listPageRevisions(repoKey: string, pageId: WikiPageIdType): WikiPageRevisionType[] {
    const rows = this.open().prepare(`SELECT id, repo_key AS repoKey, page_id AS pageId, title, summary,
      sources_json AS sourcesJson, last_verified_commit AS lastVerifiedCommit, markdown, origin, created_at AS createdAt
      FROM wiki_page_revisions WHERE repo_key = ? AND page_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(repoKey, pageId, WIKI_MAX_REVISIONS_PER_PAGE)
    return rows.map((row) => this.parseRevisionRow(row))
  }

  getPageRevision(repoKey: string, pageId: WikiPageIdType, revisionId?: string): WikiPageRevisionType | null {
    const row = revisionId
      ? this.open().prepare(`SELECT id, repo_key AS repoKey, page_id AS pageId, title, summary,
          sources_json AS sourcesJson, last_verified_commit AS lastVerifiedCommit, markdown, origin, created_at AS createdAt
          FROM wiki_page_revisions WHERE repo_key = ? AND page_id = ? AND id = ?`).get(repoKey, pageId, revisionId)
      : this.open().prepare(`SELECT id, repo_key AS repoKey, page_id AS pageId, title, summary,
          sources_json AS sourcesJson, last_verified_commit AS lastVerifiedCommit, markdown, origin, created_at AS createdAt
          FROM wiki_page_revisions WHERE repo_key = ? AND page_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(repoKey, pageId)
    return row ? this.parseRevisionRow(row) : null
  }

  deletePageRevision(repoKey: string, pageId: WikiPageIdType, revisionId: string): boolean {
    const res = this.open()
      .prepare('DELETE FROM wiki_page_revisions WHERE repo_key = ? AND page_id = ? AND id = ?')
      .run(repoKey, pageId, revisionId)
    return Number(res.changes) > 0
  }

  clearPageRevisions(repoKey: string, pageId: WikiPageIdType): number {
    const res = this.open()
      .prepare('DELETE FROM wiki_page_revisions WHERE repo_key = ? AND page_id = ?')
      .run(repoKey, pageId)
    return Number(res.changes)
  }

  private parseRevisionRow(row: unknown): WikiPageRevisionType {
    const raw = RevisionRow.parse(row)
    return WikiPageRevision.parse({
      id: raw.id,
      repoKey: raw.repoKey,
      pageId: raw.pageId,
      title: raw.title,
      summary: raw.summary,
      sources: parseJsonSafe(raw.sourcesJson, z.array(z.string()), []),
      lastVerifiedCommit: raw.lastVerifiedCommit,
      markdown: raw.markdown,
      origin: WikiDraftOrigin.parse(raw.origin),
      createdAt: raw.createdAt
    })
  }

  createDraft(input: Omit<WikiDraftType, 'id' | 'status' | 'createdAt'>): WikiDraftType {
    const id = randomUUID()
    const createdAt = this.now()
    const safeTitle = clampWikiTitle(input.title, input.targetPageId)
    const safeSummary = clampWikiSummary(input.summary, safeTitle)
    const sources = [...new Set(input.sources.map(normalizeWikiRelPath).filter((item): item is string => item !== null))]
    this.open().prepare(`INSERT INTO wiki_drafts (
      id, repo_key, project_path, target_page_id, action, origin, source_conversation_id,
      tainted, model_used, density, topic_kind, title, summary, sources_json, base_commit,
      previous_markdown, proposed_markdown, changed_sections_json, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
      id,
      input.repoKey,
      input.projectPath,
      input.targetPageId,
      input.action,
      input.origin,
      input.sourceConversationId,
      input.tainted ? 1 : 0,
      input.modelUsed,
      input.density,
      input.topicKind ?? null,
      safeTitle,
      safeSummary,
      JSON.stringify(sources),
      input.baseCommit,
      input.previousMarkdown,
      input.proposedMarkdown,
      JSON.stringify(input.changedSections),
      createdAt
    )
    const saved = this.getDraft(id)
    if (!saved) throw new Error('failed to persist wiki draft')
    return saved
  }

  updatePendingDraft(
    id: string,
    patch: {
      title: string
      summary: string
      proposedMarkdown: string
      changedSections: readonly string[]
      modelUsed: string | null
      baseCommit: string | null
      tainted?: boolean
      density?: WikiDensityType
      topicKind?: WikiTopicKindType | null
      // Omitted by condense, which never changes which files a page is tied to.
      sources?: readonly string[]
    }
  ): WikiDraftType | null {
    const safeTitle = clampWikiTitle(patch.title, 'Wiki Draft')
    const safeSummary = clampWikiSummary(patch.summary, safeTitle)
    const sources = patch.sources
      ? JSON.stringify([...new Set(patch.sources.map(normalizeWikiRelPath).filter((item): item is string => item !== null))])
      : null
    const topicKind = patch.topicKind === undefined ? null : patch.topicKind
    const density = patch.density ?? null
    const taintedFlag = patch.tainted ? 1 : 0
    const res = this.open().prepare(`UPDATE wiki_drafts
      SET title = ?, summary = ?, proposed_markdown = ?, changed_sections_json = ?, model_used = ?, base_commit = ?,
        tainted = MAX(tainted, ?),
        density = COALESCE(?, density),
        topic_kind = COALESCE(?, topic_kind),
        sources_json = COALESCE(?, sources_json), created_at = ?
      WHERE id = ? AND status = 'pending'`).run(
      safeTitle,
      safeSummary,
      patch.proposedMarkdown,
      JSON.stringify(patch.changedSections),
      patch.modelUsed,
      patch.baseCommit,
      taintedFlag,
      density,
      topicKind,
      sources,
      this.now(),
      id
    )
    if (res.changes === 0) return null
    return this.getDraft(id)
  }

  getDraft(id: string): WikiDraftType | null {
    const row = this.open().prepare(`SELECT id, repo_key AS repoKey, project_path AS projectPath,
      target_page_id AS targetPageId, action, origin, source_conversation_id AS sourceConversationId,
      tainted, model_used AS modelUsed, density, topic_kind AS topicKind, title, summary, sources_json AS sourcesJson,
      base_commit AS baseCommit, previous_markdown AS previousMarkdown, proposed_markdown AS proposedMarkdown,
      changed_sections_json AS changedSectionsJson, status, created_at AS createdAt
      FROM wiki_drafts WHERE id = ?`).get(id)
    return row ? this.parseDraftRow(row) : null
  }

  listDrafts(repoKey?: string, status?: z.infer<typeof WikiDraftStatus>): WikiDraftType[] {
    const clauses: string[] = []
    const params: Array<string> = []
    if (repoKey) { clauses.push('repo_key = ?'); params.push(repoKey) }
    if (status) { clauses.push('status = ?'); params.push(status) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.open().prepare(`SELECT id, repo_key AS repoKey, project_path AS projectPath,
      target_page_id AS targetPageId, action, origin, source_conversation_id AS sourceConversationId,
      tainted, model_used AS modelUsed, density, topic_kind AS topicKind, title, summary, sources_json AS sourcesJson,
      base_commit AS baseCommit, previous_markdown AS previousMarkdown, proposed_markdown AS proposedMarkdown,
      changed_sections_json AS changedSectionsJson, status, created_at AS createdAt
      FROM wiki_drafts ${where} ORDER BY created_at DESC LIMIT 100`).all(...params)
    return rows.map((row) => this.parseDraftRow(row))
  }

  setDraftStatus(id: string, status: z.infer<typeof WikiDraftStatus>): boolean {
    const res = this.open().prepare('UPDATE wiki_drafts SET status = ? WHERE id = ?').run(status, id)
    return Number(res.changes) > 0
  }

  private parseDraftRow(row: unknown): WikiDraftType {
    const raw = DraftRow.parse(row)
    const parsedTopicKind = raw.topicKind ? WikiTopicKind.safeParse(raw.topicKind) : null
    return WikiDraft.parse({
      id: raw.id,
      repoKey: raw.repoKey,
      projectPath: raw.projectPath,
      targetPageId: raw.targetPageId,
      action: raw.action === 'create' ? 'create' : 'update',
      origin: WikiDraftOrigin.parse(raw.origin),
      sourceConversationId: raw.sourceConversationId,
      tainted: raw.tainted !== 0,
      modelUsed: raw.modelUsed,
      density: WikiDensity.parse(raw.density),
      ...(parsedTopicKind?.success ? { topicKind: parsedTopicKind.data } : {}),
      title: raw.title,
      summary: raw.summary,
      sources: parseJsonSafe(raw.sourcesJson, z.array(z.string()), []),
      baseCommit: raw.baseCommit,
      previousMarkdown: raw.previousMarkdown,
      proposedMarkdown: raw.proposedMarkdown,
      changedSections: parseJsonSafe(raw.changedSectionsJson, z.array(z.string()), []),
      status: WikiDraftStatus.parse(raw.status),
      createdAt: raw.createdAt
    })
  }

  recordFileHits(repoKey: string, entries: ReadonlyArray<{ relPath: string; readDelta: number; editDelta: number }>): void {
    if (entries.length === 0) return
    const db = this.open()
    const ts = this.now()
    db.exec('BEGIN')
    try {
      const stmt = db.prepare(`INSERT INTO wiki_file_hits (repo_key, rel_path, read_sessions, edit_sessions, score, last_hit_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_key, rel_path) DO UPDATE SET
          read_sessions = read_sessions + excluded.read_sessions,
          edit_sessions = edit_sessions + excluded.edit_sessions,
          score = score + excluded.score,
          last_hit_at = excluded.last_hit_at`)
      for (const entry of entries) {
        const rel = normalizeWikiRelPath(entry.relPath)
        if (!rel) continue
        const score = entry.readDelta + entry.editDelta * 3
        stmt.run(repoKey, rel, entry.readDelta, entry.editDelta, score, ts)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  listFileHits(repoKey: string, sinceMs = 14 * 24 * 60 * 60_000): StoredFileHit[] {
    const cutoff = this.now() - sinceMs
    const rows = this.open().prepare(`SELECT rel_path AS relPath, read_sessions AS readSessions,
      edit_sessions AS editSessions, score, last_hit_at AS lastHitAt
      FROM wiki_file_hits WHERE repo_key = ? AND last_hit_at >= ? ORDER BY score DESC LIMIT 500`).all(repoKey, cutoff)
    return rows.map((row) => HitRow.parse(row))
  }

  telemetrySummary(repoKey: string): {
    totalReads: number
    fileReads: number
    hintsShown: number
    hintsFollowed: number
    staleReads: number
    sessionsWithReads: number
    pendingDrafts: number
    acceptedDrafts: number
    rejectedDrafts: number
  } {
    const db = this.open()
    const tel = db.prepare(`SELECT
      COALESCE(SUM(reads), 0) AS totalReads,
      COALESCE(SUM(file_reads), 0) AS fileReads,
      COALESCE(SUM(hints_shown), 0) AS hintsShown,
      COALESCE(SUM(hints_followed), 0) AS hintsFollowed,
      COALESCE(SUM(stale_reads), 0) AS staleReads,
      SUM(CASE WHEN reads > 0 THEN 1 ELSE 0 END) AS sessionsWithReads
      FROM wiki_telemetry WHERE repo_key = ?`).get(repoKey)
    const drafts = db.prepare(`SELECT
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
      SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
      FROM wiki_drafts WHERE repo_key = ?`).get(repoKey)
    const num = (obj: unknown, key: string): number => {
      const parsed = z.record(z.string(), z.unknown()).safeParse(obj)
      if (!parsed.success) return 0
      const v = parsed.data[key]
      return typeof v === 'number' ? v : 0
    }
    return {
      totalReads: num(tel, 'totalReads'),
      fileReads: num(tel, 'fileReads'),
      hintsShown: num(tel, 'hintsShown'),
      hintsFollowed: num(tel, 'hintsFollowed'),
      staleReads: num(tel, 'staleReads'),
      sessionsWithReads: num(tel, 'sessionsWithReads'),
      pendingDrafts: num(drafts, 'pending'),
      acceptedDrafts: num(drafts, 'accepted'),
      rejectedDrafts: num(drafts, 'rejected')
    }
  }

  async rebuildIndexFile(repoKey: string): Promise<void> {
    const pages = this.listPages(repoKey)
    const grouped: Record<WikiCategoryType, WikiPageMetaType[]> = { modules: [], flows: [], decisions: [] }
    for (const page of pages) grouped[page.category].push(page)
    const section = (label: string, items: readonly WikiPageMetaType[]) => {
      if (items.length === 0) return `## ${label}\n\n- （暂无）`
      const lines = items.map((item) => `- [\`${item.pageId}\`](./${item.pageId}.md) — **${item.title}** [${item.status}]：${item.summary}`)
      return `## ${label}\n\n${lines.join('\n')}`
    }
    const content = [
      '# Project Wiki Index',
      '',
      '> 本目录由 Antumi 自动维护（0 Token）。查阅时先定位相关页面，动手改代码前以真实源码为准。',
      '',
      section('Modules（核心模块）', grouped.modules),
      '',
      section('Flows（跨模块链路）', grouped.flows),
      '',
      section('Decisions（架构决策 ADR）', grouped.decisions),
      ''
    ].join('\n')
    await writeAtomicText(path.join(this.repoDir(repoKey), 'index.md'), content)
    await this.writeMapFile(repoKey)
  }

  async writeMapFile(repoKey: string, hydratedEntries?: readonly WikiIndexEntryType[]): Promise<void> {
    const pages: readonly (WikiPageMetaType | WikiIndexEntryType)[] = hydratedEntries ?? this.listPages(repoKey)
    // Compact <= 60-line MAP.md grouped by the 4 mutually-exclusive V2 sections (populated pages only).
    const populated = pages
      .filter((page) => page.status !== 'empty' && page.status !== 'archived')
      .slice(0, MAP_MAX_PAGES)
    const bySection: Record<WikiPageSectionType, Array<WikiPageMetaType | WikiIndexEntryType>> = {
      overview: [],
      modules: [],
      topics: [],
      decisions: []
    }
    for (const page of populated) bySection[wikiSectionOf(page)].push(page)
    const formatTopicBadge = (item: WikiPageMetaType): string => {
      const kind = item.topicKind ?? inferWikiTopicKind(`${item.title}\n${item.summary}`)
      if (kind === 'compare') return '[对比] '
      if (kind === 'convention') return '[规范] '
      return '[链路] '
    }
    const formatMapSection = (
      heading: string,
      items: ReadonlyArray<WikiPageMetaType | WikiIndexEntryType>,
      sectionKind: WikiPageSectionType
    ) => {
      if (items.length === 0) return []
      const ordered = sectionKind === 'decisions'
        ? [...items].sort((a, b) => b.updatedAt - a.updatedAt)
        : items
      return [
        `## ${heading}`,
        ...ordered.map((item) => {
          const tag = formatWikiFreshnessTag(item)
          if (sectionKind === 'topics') {
            const span = wikiScopeSpanOf(item.sources)
            const spanTag = span ? ` (${span})` : ''
            return `- ${formatTopicBadge(item)}\`${item.pageId}.md\`${spanTag} — **${item.title}** ${tag}：${item.summary}`
          }
          if (sectionKind === 'decisions') {
            const span = wikiScopeSpanOf(item.sources)
            const spanTag = span ? ` (${span})` : ''
            return `- [ADR] \`${item.pageId}.md\`${spanTag} — **${item.title}** ${tag}：${item.summary}`
          }
          const scopeTag = item.scopePaths?.length ? ` (${item.scopePaths[0]})` : ''
          return `- \`${item.pageId}.md\`${scopeTag} — **${item.title}** ${tag}：${item.summary}`
        }),
        ''
      ]
    }
    const mapLines = [
      '# Project Wiki Map',
      '',
      '> 只读速查导航（仅含已整理页面）。直接 Read 对应 `.md` 文件；`[fresh]` / `[微调]` / `[待补充]` 已有正文均可靠，`[需核对]` 仅在涉及变动或已删文件时核对源码；改代码前以真实源码为准。',
      '',
      ...(populated.length === 0
        ? ['- （尚无已整理页面）', '']
        : [
            ...formatMapSection('1. 项目概览', bySection.overview, 'overview'),
            ...formatMapSection('2. 模块树', bySection.modules, 'modules'),
            ...formatMapSection('3. 跨模块专题（链路 / 对比 / 规范）', bySection.topics, 'topics'),
            ...formatMapSection('4. 关键决策（ADR · 改架构前必看）', bySection.decisions, 'decisions')
          ])
    ].join('\n')
    await writeAtomicText(path.join(this.repoDir(repoKey), 'MAP.md'), mapLines)
  }

  async appendLog(repoKey: string, action: string, detail: string): Promise<void> {
    const logPath = path.join(this.repoDir(repoKey), 'log.md')
    const iso = new Date(this.now()).toISOString().slice(0, 16).replace('T', ' ')
    const entry = `## [${iso}] ${action} | ${detail}\n`
    const existing = await readFile(logPath, 'utf8').catch(() => '# Project Wiki Log\n\n')
    let next = `${existing.trimEnd()}\n\n${entry}`
    if (Buffer.byteLength(next, 'utf8') > LOG_MAX_BYTES) {
      const blocks = next.split(/\n(?=## \[)/)
      const header = blocks[0]?.startsWith('# ') ? blocks[0].trimEnd() : '# Project Wiki Log'
      const entries = (blocks[0]?.startsWith('# ') ? blocks.slice(1) : blocks).slice(-LOG_KEEP_ENTRIES)
      next = `${header}\n\n${entries.join('\n').trimEnd()}\n`
    }
    await writeAtomicText(logPath, next)
  }

  async collectExportFiles(repoKey: string): Promise<Array<{ relativePath: string; content: string }>> {
    const dir = this.repoDir(repoKey)
    const results: Array<{ relativePath: string; content: string }> = []
    for (const fixed of ['MAP.md', 'index.md', 'log.md']) {
      const content = await readFile(path.join(dir, fixed), 'utf8').catch(() => null)
      if (content !== null) results.push({ relativePath: fixed, content })
    }
    for (const page of this.listPages(repoKey)) {
      const content = await this.readPageRaw(repoKey, page.pageId)
      if (content !== null) results.push({ relativePath: `${page.pageId}.md`, content })
    }
    return results
  }

  async exportToDirectory(repoKey: string, destinationDir: string): Promise<Array<{ relativePath: string; content: string }>> {
    const trimmed = destinationDir.trim()
    if (!trimmed || !path.isAbsolute(trimmed)) {
      throw new Rejection('wiki-export-invalid', '导出目标目录必须是有效的绝对路径')
    }
    const root = path.resolve(trimmed)
    if (path.dirname(root) === root) {
      throw new Rejection('wiki-export-root', '不能直接导出到磁盘根目录，请选择子文件夹')
    }
    const files = await this.collectExportFiles(repoKey)
    await mkdir(root, { recursive: true })
    const realRoot = await realpath(root)
    for (const file of files) {
      const target = path.resolve(realRoot, file.relativePath)
      const rel = path.relative(realRoot, target)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      const parentReal = await resolveRealOrAncestorPath(path.dirname(target))
      if (!sameFsPath(parentReal, realRoot) && !isNestedFsPath(realRoot, parentReal)) {
        throw new Rejection('wiki-export-symlink', `导出路径发生符号链接逃逸，已拒绝写入：${file.relativePath}`)
      }
      await writeAtomicText(target, file.content)
    }
    return files
  }

  async clearProject(repoKey: string): Promise<void> {
    const db = this.open()
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM wiki_pages WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_page_sources WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_drafts WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_file_hits WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_telemetry WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_stage_notes WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_hint_sent WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_pending_notes WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_page_revisions WHERE repo_key = ?').run(repoKey)
      db.prepare('DELETE FROM wiki_dismissed WHERE repo_key = ?').run(repoKey)
      db.prepare(`UPDATE wiki_projects SET enabled = 0, last_error_json = NULL,
        consecutive_failures = 0, auto_paused_reason = NULL, auto_runs_day = NULL, auto_runs_count = 0,
        updated_at = ? WHERE repo_key = ?`).run(this.now(), repoKey)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    const dir = this.repoDir(repoKey)
    const info = await stat(dir).catch(() => null)
    if (info?.isDirectory()) await removeDirWithRetry(dir)
  }
}
