import { execFile } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_WIKI_GLOBAL_SETTINGS,
  WIKI_MAX_PAGES_DEFAULT,
  WIKI_MAX_SOURCES_PER_PAGE,
  WIKI_OVERVIEW_PAGE_ID,
  WIKI_PAGE_COOLDOWN_MS,
  WIKI_QUIET_MS,
  buildWikiStartNote,
  classifyWikiFreshness,
  deriveDecisionPageId,
  deriveModulePageId,
  deriveTopicPageId,
  formatWikiFreshnessTag,
  isHelper,
  isLocked,
  isWikiIllustrationSection,
  normalizeWikiRelPath,
  normalizeWikiRepoKey,
  parseWikiSections,
  renderEmptyModuleTemplate,
  resolveTargetWikiPage,
  resolveWikiAutomationMode,
  stripWikiForAgent,
  validateWikiBody,
  wikiTargetCharsFor,
  type ChatItem,
  type Conversation,
  type Discussion,
  type Task,
  type WikiAccess,
  type WikiAutoMaintain,
  type WikiAutoThresholds,
  type WikiAutomationMode,
  type WikiDensity,
  type WikiDraft,
  type WikiGlobalSettings,
  type WikiHintTarget,
  type WikiIndexEntry,
  type WikiIndexResult,
  type WikiJobState,
  type WikiLintIssue,
  type WikiLintReport,
  type WikiModelChoice,
  type WikiPageId,
  type WikiPageMeta,
  type WikiPageRevision,
  type WikiPendingNoteKind,
  type WikiPendingQueueItem,
  type WikiProjectSettings,
  type WikiReadResult,
  type WikiScope,
  type WikiStats,
  type WikiWritePolicy
} from '@antumi/protocol'
import { redact } from '../channel-output'
import { projectGroupPath } from '../git-workspaces'
import { Rejection } from '../rejection'
import {
  WikiFileTracker,
  buildHeatCandidates,
  isCodeSourceFile,
  isIgnoredWikiDirSegment,
  isNonTestCodeSourceFile,
  isTestSourceFile,
  isTrackableSourceFile,
  moduleDirOf
} from './wiki-file-tracker'
import { WikiMaintainer, existingRepoPaths, type WikiModelRunner } from './wiki-maintainer'
import { ProjectWikiStore, resolveRealOrAncestorPath } from './wiki-store'
import { buildModuleTopology, buildZeroTokenOverview, type WikiModuleNode } from './wiki-topology'

const execFileAsync = promisify(execFile)
const MAX_SKELETON_ENTRIES = 5_000
const MAX_SKELETON_MODULES = WIKI_MAX_PAGES_DEFAULT
const SKELETON_SYNC_COOLDOWN_MS = 10 * 60_000

const SKIP_SCAN_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt',
  '.cache', '__pycache__', 'target', 'vendor', '.idea', '.vscode', 'tmp',
  'assets', 'public', 'static', 'docs', 'doc', 'test-results', 'playwright-report',
  'artifacts', 'release', 'outputs', 'fixtures', '__fixtures__', 'work'
])

const BROAD_OVERVIEW_RE = /架构|哪些模块|模块划分|模块结构|目录结构|整体|怎么组织|负责什么|梳理|全貌|流程图|技术栈|overview|architecture|structure/i
const HINT_STOP_WORDS = new Set(['src', 'index', 'main', 'app', 'apps', 'packages', 'package', 'test', 'tests', 'modules', 'flows', 'decisions', 'module', 'file', 'files', 'code', 'utils', 'types', 'common', 'root'])

function extractHintKeywords(text: string): string[] {
  const out = new Set<string>()
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_]{4,}|[\u4e00-\u9fff]{2,6}/g)) {
    const token = match[0]
    if (!token || HINT_STOP_WORDS.has(token)) continue
    out.add(token)
    if (out.size >= 16) break
  }
  return [...out]
}

// Empty skeletons and archived pages carry no content, so they count as absent for agents.
function isPopulatedWikiPage(page: WikiPageMeta): boolean {
  return page.status !== 'empty' && page.status !== 'archived'
}

async function defaultResolveProject(folder: string): Promise<string> {
  const grouped = await projectGroupPath(folder)
  if (grouped) return grouped
  return realpath(folder).catch(() => path.resolve(folder))
}

async function defaultGitHead(projectPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', 'rev-parse', '--short=12', 'HEAD'], {
      cwd: projectPath,
      timeout: 5_000,
      windowsHide: true
    })
    const sha = stdout.trim()
    return sha || null
  } catch {
    return null
  }
}

type GitChangedFilesDetailed =
  | { kind: 'ok'; files: string[] }
  | { kind: 'bad-revision' }
  | { kind: 'error' }

const GIT_BAD_REV_RE = /unknown revision|bad revision|ambiguous argument|invalid object|bad object/i

async function defaultGitChangedFilesDetailed(projectPath: string, sinceCommit: string): Promise<GitChangedFilesDetailed> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', '--no-optional-locks', 'diff', '--name-only', `${sinceCommit}..HEAD`],
      {
        cwd: projectPath,
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      }
    )
    return {
      kind: 'ok',
      files: stdout
        .split(/\r?\n/)
        .map((line) => normalizeWikiRelPath(line))
        .filter((item): item is string => item !== null)
    }
  } catch (error) {
    const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr ?? '') : ''
    const msg = error instanceof Error ? error.message : String(error ?? '')
    if (GIT_BAD_REV_RE.test(`${stderr} ${msg}`)) {
      return { kind: 'bad-revision' }
    }
    return { kind: 'error' }
  }
}

async function defaultGitChangedFiles(projectPath: string, sinceCommit: string): Promise<string[] | null> {
  const res = await defaultGitChangedFilesDetailed(projectPath, sinceCommit)
  return res.kind === 'ok' ? res.files : null
}

export type GitDiffNumstatEntry = { file: string; added: number; deleted: number }

async function defaultGitDiffNumstat(
  projectPath: string,
  sinceCommit: string,
  sources: readonly string[],
  workingTree = false
): Promise<GitDiffNumstatEntry[] | null> {
  if (sources.length === 0) return []
  try {
    const rangeArg = workingTree ? sinceCommit : `${sinceCommit}..HEAD`
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', '--no-optional-locks', 'diff', '--numstat', rangeArg, '--', ...sources.slice(0, WIKI_MAX_SOURCES_PER_PAGE)],
      {
        cwd: projectPath,
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true
      }
    )
    const entries: GitDiffNumstatEntry[] = []
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
      if (!match) continue
      const file = normalizeWikiRelPath(match[3]!)
      if (!file) continue
      const added = match[1] === '-' ? 50 : Number(match[1])
      const deleted = match[2] === '-' ? 50 : Number(match[2])
      entries.push({ file, added, deleted })
    }
    return entries
  } catch {
    return null
  }
}

const STRUCTURAL_DIFF_LINE_RE =
  /(?:^|\s)(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|abstract|declare|\*|\{)|interface\s+\w+|type\s+\w+\s*=|class\s+\w+|enum\s+\w+|pub\s+(?:fn|struct|enum|trait|type|mod)|def\s+\w+|module\.exports|rpcMethods|rpcNotifications)/

// 0-token structural diff detector: inspects +/- lines for added/deleted files or public API/type/class changes.
// Pure internal implementation edits (bug fixes, log tweaks) return false so pages stay calm 'minor-drift'.
export function diffOutputHasStructuralChange(stdout: string): boolean {
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('new file mode ') || line.startsWith('deleted file mode ') || line.startsWith('rename from ')) {
      return true
    }
    if ((!line.startsWith('+') && !line.startsWith('-')) || line.startsWith('+++') || line.startsWith('---')) {
      continue
    }
    const content = line.slice(1).trim()
    if (!content || content.startsWith('//') || content.startsWith('/*') || content.startsWith('*') || content.startsWith('#')) {
      continue
    }
    if (STRUCTURAL_DIFF_LINE_RE.test(content)) return true
  }
  return false
}

async function defaultGitHasStructuralDiff(
  projectPath: string,
  sinceCommit: string,
  sources: readonly string[],
  workingTree = false
): Promise<boolean | null> {
  if (sources.length === 0) return false
  try {
    const rangeArg = workingTree ? sinceCommit : `${sinceCommit}..HEAD`
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', '--no-optional-locks', 'diff', '-U0', '--no-color', rangeArg, '--', ...sources.slice(0, WIKI_MAX_SOURCES_PER_PAGE)],
      {
        cwd: projectPath,
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true
      }
    )
    return diffOutputHasStructuralChange(stdout)
  } catch {
    return null
  }
}

function isInsideRealDir(realRoot: string, realTarget: string): boolean {
  if (process.platform === 'win32') {
    const rootLower = realRoot.toLowerCase()
    const targetLower = realTarget.toLowerCase()
    if (!targetLower.startsWith(rootLower + path.sep) && targetLower !== rootLower) return false
  }
  const rel = path.relative(realRoot, realTarget)
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

// Scans repository code files asynchronously and delegates hierarchy + >40-file prefix clustering to wiki-topology.ts.
async function scanRepositoryTopology(
  projectPath: string,
  maxModules = MAX_SKELETON_MODULES
): Promise<{ modules: WikiModuleNode[]; allFiles: string[] }> {
  const root = path.resolve(projectPath)
  const realRoot = await realpath(root).catch(() => root)
  const collectedFiles: string[] = []
  const visitedDirs = new Set<string>()
  let visitedSources = 0

  const scanDir = async (absDir: string, relDir: string, depthLeft: number) => {
    if (visitedSources >= MAX_SKELETON_ENTRIES) return
    const real = await realpath(absDir).catch(() => absDir)
    if (visitedDirs.has(real)) return
    visitedDirs.add(real)

    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => [])
    // Visit regular files first so top-level/src entry files are always collected before deep subdirectories.
    const subDirs: Array<{ abs: string; rel: string }> = []
    for (const entry of entries) {
      if (visitedSources >= MAX_SKELETON_ENTRIES) break
      if (entry.name.startsWith('.') || SKIP_SCAN_DIRS.has(entry.name) || isIgnoredWikiDirSegment(entry.name)) continue
      const nextAbs = path.join(absDir, entry.name)
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isFile()) {
        if (isTrackableSourceFile(nextRel) && isCodeSourceFile(nextRel)) {
          visitedSources++
          collectedFiles.push(nextRel)
        }
      } else if (entry.isDirectory()) {
        if (depthLeft > 0) subDirs.push({ abs: nextAbs, rel: nextRel })
      } else if (entry.isSymbolicLink() && depthLeft > 0) {
        // Guard against symlinks pointing outside the repository root.
        const realTarget = await realpath(nextAbs).catch(() => null)
        if (!realTarget || !isInsideRealDir(realRoot, realTarget)) continue
        const info = await stat(realTarget).catch(() => null)
        if (info?.isFile() && isTrackableSourceFile(nextRel) && isCodeSourceFile(nextRel)) {
          visitedSources++
          collectedFiles.push(nextRel)
        } else if (info?.isDirectory()) {
          subDirs.push({ abs: nextAbs, rel: nextRel })
        }
      }
    }
    for (const sub of subDirs) {
      if (visitedSources >= MAX_SKELETON_ENTRIES) break
      await scanDir(sub.abs, sub.rel, depthLeft - 1)
    }
  }

  // Depth 6 covers root -> packages -> <pkg> -> src -> <layer> -> <feature> -> files.
  await scanDir(root, '', 6)

  return {
    modules: buildModuleTopology(collectedFiles, maxModules),
    allFiles: collectedFiles
  }
}

export type WikiMessageHint = {
  repoKey: string
  hints: WikiHintTarget[]
  pageIds: WikiPageId[]
}

export type ProjectWikiServiceDeps = {
  changed: (repoKey: string | null) => void
  draftsChanged: (repoKey: string) => void
  jobChanged: (state: WikiJobState) => void
  runModel: WikiModelRunner
  isConversationTainted?: (conversationId: string) => boolean
  isConversationUnconfirmed?: (conversationId: string) => boolean
  conversationFor?: (conversationId: string) => Conversation | null
  conversationSummaryFor?: (conversationId: string) => { title: string; text: string; files: string[] } | null
  discussionSummaryFor?: (discussionId: string) => { title: string; text: string } | null
  resolveProject?: (folder: string) => Promise<string>
  gitHead?: (projectPath: string) => Promise<string | null>
  gitChangedFiles?: (projectPath: string, sinceCommit: string) => Promise<string[] | null>
  gitDiffNumstat?: (projectPath: string, sinceCommit: string, sources: readonly string[], workingTree?: boolean) => Promise<GitDiffNumstatEntry[] | null>
  gitHasStructuralDiff?: (projectPath: string, sinceCommit: string, sources: readonly string[], workingTree?: boolean) => Promise<boolean | null>
  quietDebounceMs?: number
  pageCooldownMs?: number
  defaultStorageDir?: string
  onStorageDirChanged?: (dir: string | null) => Promise<void> | void
  now?: () => number
}

type QuietModuleEntry = {
  moduleDir: string
  files: Set<string>
  origin: 'conversation' | 'heat' | 'git-diff'
  conversationId: string
  conversationTitle: string
  tainted: boolean
  updatedAt: number
  targetPageId?: WikiPageId
}

type QuietRepoBucket = {
  projectPath: string
  modules: Map<string, QuietModuleEntry>
  scheduledAt: number | null
  timer: ReturnType<typeof setTimeout> | null
}

// Pluggable zero-intrusion Project Wiki facade. Keeps 0 DB / 0 Git / 0 prompt overhead when off.
export class ProjectWikiService {
  private enabled = false
  private readonly tracker: WikiFileTracker
  private readonly maintainer: WikiMaintainer
  private readonly resolveProject: (folder: string) => Promise<string>
  private readonly gitHead: (projectPath: string) => Promise<string | null>
  private readonly gitChangedFiles: (projectPath: string, sinceCommit: string) => Promise<string[] | null>
  private readonly hasCustomGitChangedFiles: boolean
  private readonly gitDiffNumstat: (projectPath: string, sinceCommit: string, sources: readonly string[], workingTree?: boolean) => Promise<GitDiffNumstatEntry[] | null>
  private readonly gitHasStructuralDiff: (projectPath: string, sinceCommit: string, sources: readonly string[], workingTree?: boolean) => Promise<boolean | null>
  private readonly quietDebounceMs: number
  private readonly pageCooldownMs: number
  private readonly defaultStorageDir: string
  private readonly now: () => number
  // Caches `git diff --name-only <base>..HEAD` per (repoKey, head, base) so repeated reads cost 0 spawns.
  // Also caches `'bad-revision'` entries so rebased/shallow-pruned commits do not respawn git on every read.
  private readonly diffCache = new Map<string, string[] | 'bad-revision'>()
  private readonly numstatCache = new Map<string, GitDiffNumstatEntry[]>()
  private readonly structuralDiffCache = new Map<string, boolean>()
  private readonly repoKeyCache = new Map<string, { repoKey: string; canonicalPath: string }>()
  private readonly stageNotes = new Map<string, string | null>()
  private readonly lastProposedAt = new Map<string, number>()
  private readonly lastAutoPageAt = new Map<string, number>()
  private readonly quietBuckets = new Map<string, QuietRepoBucket>()
  private readonly lastSkeletonSync = new Map<string, { head: string | null; at: number }>()
  private readonly syncInFlight = new Map<string, Promise<{ addedPages: number; addedFiles: number }>>()
  private readonly lastMapSignature = new Map<string, string>()
  private readonly readPagesInTurn = new Map<string, Set<WikiPageId>>()
  private readonly repoEpochs = new Map<string, number>()
  private globalEpoch = 0
  private readonly pendingObservations = new Map<string, Set<Promise<void>>>()

  constructor(
    private readonly store: ProjectWikiStore,
    private readonly deps: ProjectWikiServiceDeps
  ) {
    this.resolveProject = deps.resolveProject ?? defaultResolveProject
    this.gitHead = deps.gitHead ?? defaultGitHead
    this.hasCustomGitChangedFiles = Boolean(deps.gitChangedFiles)
    this.gitChangedFiles = deps.gitChangedFiles ?? defaultGitChangedFiles
    this.gitDiffNumstat = deps.gitDiffNumstat ?? defaultGitDiffNumstat
    this.gitHasStructuralDiff = deps.gitHasStructuralDiff ?? defaultGitHasStructuralDiff
    this.quietDebounceMs = deps.quietDebounceMs ?? WIKI_QUIET_MS
    this.pageCooldownMs = deps.pageCooldownMs ?? WIKI_PAGE_COOLDOWN_MS
    this.defaultStorageDir = path.resolve(deps.defaultStorageDir ?? store.getRootDir())
    this.now = deps.now ?? Date.now
    this.tracker = new WikiFileTracker(store)
    this.maintainer = new WikiMaintainer({
      store,
      runModel: deps.runModel,
      onJobChanged: deps.jobChanged,
      onChanged: (repoKey) => deps.changed(repoKey),
      onDraftsChanged: (repoKey) => deps.draftsChanged(repoKey),
      gitHead: this.gitHead,
      epochOf: (repoKey) => this.epochFor(repoKey),
      isStillActive: (repoKey, epoch) => this.isRepoStillActive(repoKey, epoch),
      now: this.now
    })
  }

  private clearQuietBucket(repoKey: string): void {
    const bucket = this.quietBuckets.get(repoKey)
    if (!bucket) return
    if (bucket.timer) clearTimeout(bucket.timer)
    this.quietBuckets.delete(repoKey)
  }

  private clearAllQuietBuckets(): void {
    for (const repoKey of [...this.quietBuckets.keys()]) this.clearQuietBucket(repoKey)
  }

  private epochFor(repoKey: string): number {
    return this.globalEpoch * 1_000_000 + (this.repoEpochs.get(repoKey) ?? 0)
  }

  private bumpRepoEpoch(repoKey: string): void {
    this.repoEpochs.set(repoKey, (this.repoEpochs.get(repoKey) ?? 0) + 1)
  }

  private isRepoStillActive(repoKey: string, epoch: number): boolean {
    if (!this.enabled) return false
    if (this.epochFor(repoKey) !== epoch) return false
    return Boolean(this.store.getProject(repoKey)?.enabled)
  }

  private isUnconfirmedConversation(conversation: Conversation): boolean {
    if (conversation.routineId) return true
    if (conversation.autoInvestigationId) return true
    if (conversation.channel) return true
    if (conversation.source) return true
    if (this.deps.isConversationUnconfirmed?.(conversation.id)) return true
    if (this.deps.isConversationTainted?.(conversation.id)) return true
    return false
  }

  async whenIdle(projectPath: string): Promise<void> {
    const { repoKey } = await this.canonicalRepo(projectPath)
    await this.maintainer.whenIdle(repoKey)
  }

  isEnabled(): boolean {
    return this.enabled
  }

  setEnabled(next: boolean): void {
    this.enabled = next
    if (!next) {
      this.globalEpoch++
      this.clearAllQuietBuckets()
      this.maintainer.abortAll()
      this.tracker.flushNow()
      this.diffCache.clear()
      this.numstatCache.clear()
      this.structuralDiffCache.clear()
      this.lastSkeletonSync.clear()
    }
  }

  close(): void {
    this.enabled = false
    this.globalEpoch++
    this.clearAllQuietBuckets()
    this.lastMapSignature.clear()
    this.readPagesInTurn.clear()
    this.maintainer.abortAll()
    this.tracker.close()
    this.store.close()
  }

  private requireEnabled(): void {
    if (!this.enabled) throw new Rejection('wiki-disabled', '项目 Wiki 总开关尚未开启')
  }

  private assertPageQuotaForPopulated(repoKey: string, pageId: WikiPageId, maxPages: number): void {
    const existing = this.store.getPage(repoKey, pageId)
    if (existing && isPopulatedWikiPage(existing)) return
    const populatedCount = this.store.listPages(repoKey).filter(isPopulatedWikiPage).length
    if (populatedCount >= maxPages) {
      throw new Rejection(
        'wiki-page-limit',
        `该项目正式 Wiki 已达 ${maxPages} 页上限，请先归档低频页释放配额，或在设置中调高单项目页数上限。`
      )
    }
  }

  async canonicalRepo(projectPath: string): Promise<{ repoKey: string; canonicalPath: string }> {
    const cached = this.repoKeyCache.get(projectPath)
    if (cached) return cached
    const canonicalPath = await this.resolveProject(projectPath)
    const repoKey = normalizeWikiRepoKey(canonicalPath)
    if (this.repoKeyCache.size > 200) {
      const oldest = this.repoKeyCache.keys().next().value
      if (oldest) this.repoKeyCache.delete(oldest)
    }
    const entry = { repoKey, canonicalPath }
    this.repoKeyCache.set(projectPath, entry)
    return entry
  }

  globalSettings(): WikiGlobalSettings {
    // Keep 0-DB-creation guarantee when Wiki is off, and degrade safely if a custom external drive was unplugged.
    if (!this.enabled && !this.store.hasDatabaseOnDisk()) {
      return {
        ...DEFAULT_WIKI_GLOBAL_SETTINGS,
        storageDir: this.store.getRootDir(),
        defaultStorageDir: this.defaultStorageDir
      }
    }
    try {
      return {
        ...this.store.globalSettings(),
        storageDir: this.store.getRootDir(),
        defaultStorageDir: this.defaultStorageDir
      }
    } catch (error) {
      console.warn('[antumi-core] failed to read wiki global settings; falling back to defaults', {
        storageDir: this.store.getRootDir(),
        error: error instanceof Error ? error.message : String(error)
      })
      return {
        ...DEFAULT_WIKI_GLOBAL_SETTINGS,
        storageDir: this.store.getRootDir(),
        defaultStorageDir: this.defaultStorageDir
      }
    }
  }

  updateGlobalSettings(
    patch: Omit<Partial<WikiGlobalSettings>, 'autoThresholds'> & { autoThresholds?: Partial<WikiAutoThresholds> }
  ): WikiGlobalSettings {
    this.requireEnabled()
    const next = this.store.updateGlobalSettings(patch)
    this.deps.changed(null)
    return {
      ...next,
      storageDir: this.store.getRootDir(),
      defaultStorageDir: this.defaultStorageDir
    }
  }

  // Changes the local root directory holding wiki.sqlite + Markdown files, optionally migrating existing data.
  // Rejects relative paths, drive roots, files, and directories inside a Git working tree to prevent leaking wiki.sqlite into commits.
  async setStorageDir(
    dir: string | null,
    migrate = true
  ): Promise<{ storageDir: string; defaultDir: string; migrated: boolean }> {
    // Always allow resetting back to defaultStorageDir without migration even when disabled so an
    // unplugged external drive can always be recovered from Settings.
    const isEmergencyResetToDefault = dir === null && migrate === false
    if (!isEmergencyResetToDefault) this.requireEnabled()
    let targetDir = this.defaultStorageDir
    let persistedValue: string | null = null

    if (dir !== null) {
      const trimmed = dir.trim()
      if (!trimmed || !path.isAbsolute(trimmed)) {
        throw new Rejection('wiki-storage-invalid', 'Wiki 存储目录必须是有效的绝对路径')
      }
      const resolved = path.resolve(trimmed)
      if (path.dirname(resolved) === resolved) {
        throw new Rejection('wiki-storage-root', '不能直接将磁盘根目录设为 Wiki 存储目录，请新建或选择子文件夹（例如 D:\\AntumiWiki）')
      }
      const info = await stat(resolved).catch(() => null)
      if (info && !info.isDirectory()) {
        throw new Rejection('wiki-storage-not-dir', '所选路径不是文件夹，请选择一个目录')
      }
      // Walk up from the nearest existing realpath ancestor with no depth cap so symlinks cannot escape .git detection.
      const realProbeStart = await resolveRealOrAncestorPath(resolved)
      let probe = realProbeStart
      while (true) {
        const gitMarker = await stat(path.join(probe, '.git')).catch(() => null)
        if (gitMarker) {
          throw new Rejection('wiki-storage-in-git', '为避免将 wiki.sqlite 误提交到 Git 仓库，请不要将 Wiki 存储目录设在 Git 仓库内；如需共享文档请使用「导出 Markdown」')
        }
        const parent = path.dirname(probe)
        if (parent === probe) break
        probe = parent
      }
      targetDir = resolved
      const isDefault = process.platform === 'win32'
        ? targetDir.toLowerCase() === this.defaultStorageDir.toLowerCase()
        : targetDir === this.defaultStorageDir
      persistedValue = isDefault ? null : targetDir
    }

    this.globalEpoch++
    this.clearAllQuietBuckets()
    this.lastMapSignature.clear()
    this.readPagesInTurn.clear()
    this.maintainer.abortAll()
    this.tracker.flushNow()
    this.tracker.setPaused(true)
    try {
      await this.maintainer.whenAllStoreIdle()
      if (this.syncInFlight.size > 0) {
        await Promise.all([...this.syncInFlight.values()].map((p) => p.catch(() => {})))
      }
      if (this.pendingObservations.size > 0) {
        const allObs: Promise<void>[] = []
        for (const set of this.pendingObservations.values()) allObs.push(...set)
        await Promise.all(allObs.map((p) => p.catch(() => {})))
      }

      const { migrated } = await this.store.switchRootDir(targetDir, migrate, {
        beforeCleanup: async () => {
          await this.deps.onStorageDirChanged?.(persistedValue)
        }
      })
      this.diffCache.clear()
      this.numstatCache.clear()
      this.structuralDiffCache.clear()
      this.lastSkeletonSync.clear()
      this.stageNotes.clear()
      this.lastMapSignature.clear()
      this.readPagesInTurn.clear()
      this.lastAutoPageAt.clear()
      this.maintainer.clearAllStates()
      this.deps.changed(null)
      return {
        storageDir: this.store.getRootDir(),
        defaultDir: this.defaultStorageDir,
        migrated
      }
    } finally {
      this.tracker.setPaused(false)
    }
  }

  listProjects(): WikiProjectSettings[] {
    if (!this.enabled) return []
    return this.store.listProjects()
  }

  async setProject(input: {
    projectPath: string
    enabled?: boolean
    model?: WikiModelChoice | null
    density?: WikiDensity | null
    writePolicy?: WikiWritePolicy | null
    autoMaintain?: WikiAutoMaintain | null
    automationMode?: WikiAutomationMode | null
    resumeAuto?: boolean
    clearError?: boolean
  }): Promise<WikiProjectSettings> {
    this.requireEnabled()
    const { repoKey, canonicalPath } = await this.canonicalRepo(input.projectPath)
    const prev = this.store.getProject(repoKey)
    if (input.clearError) {
      this.maintainer.clearError(repoKey)
    }
    if (input.enabled === false) {
      this.bumpRepoEpoch(repoKey)
      this.clearQuietBucket(repoKey)
      this.maintainer.abortRepo(repoKey)
      this.lastSkeletonSync.delete(repoKey)
    }
    const saved = this.store.upsertProject({
      repoKey,
      projectPath: canonicalPath,
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.density !== undefined ? { density: input.density } : {}),
      ...(input.writePolicy !== undefined ? { writePolicy: input.writePolicy } : {}),
      ...(input.autoMaintain !== undefined ? { autoMaintain: input.autoMaintain } : {}),
      ...(input.automationMode !== undefined ? { automationMode: input.automationMode } : {}),
      ...(input.resumeAuto !== undefined ? { resumeAuto: input.resumeAuto } : {})
    })
    if (saved.enabled && (!prev?.enabled || this.store.listPages(repoKey).length === 0)) {
      await this.initSkeleton(repoKey, canonicalPath, saved.density ?? this.store.globalSettings().defaultDensity)
    }
    this.deps.changed(repoKey)
    return this.store.getProject(repoKey) ?? saved
  }

  // 0-token cold start: scans hierarchical module topology (with >40-file prefix clustering) and
  // generates an immediately useful 0-token Project Overview page + compact MAP.md.
  async initSkeleton(repoKey: string, projectPath: string, density: WikiDensity): Promise<void> {
    const existing = this.store.listPages(repoKey)
    if (existing.length > 0) return
    const head = await this.gitHead(projectPath)
    const maxModules = Math.max(1, this.store.globalSettings().maxPagesPerProject - 1)
    const { modules, allFiles } = await scanRepositoryTopology(projectPath, maxModules)
    const overview = await buildZeroTokenOverview(projectPath, modules, allFiles)
    await this.store.savePage({
      repoKey,
      pageId: overview.pageId,
      section: 'overview',
      parentId: null,
      scopePaths: [],
      whenToRead: '首次进入项目、查目录结构、技术栈或构建测试命令时先读',
      title: overview.title,
      summary: overview.summary,
      sources: [],
      lastVerifiedCommit: head,
      density: 'compact',
      status: 'fresh',
      body: overview.body
    })
    for (const mod of modules) {
      const body = renderEmptyModuleTemplate(mod.dir, mod.files, density)
      await this.store.savePage({
        repoKey,
        pageId: mod.pageId,
        section: 'modules',
        parentId: mod.parentId,
        scopePaths: mod.scopePaths,
        title: mod.title,
        summary: `${mod.title} 模块（尚未整理，包含 ${mod.files.length} 个核心文件）`,
        sources: mod.files,
        lastVerifiedCommit: head,
        density,
        status: 'empty',
        body
      })
    }
    await this.store.rebuildIndexFile(repoKey)
    await this.store.appendLog(repoKey, 'init-skeleton', `创建项目概览页 + ${modules.length} 个待整理模块骨架（0 Token）`)
    this.lastSkeletonSync.set(repoKey, { head, at: this.now() })
  }

  // Event-driven 0-token incremental skeleton resync: runs on index/lint when HEAD changed,
  // cooldown elapsed, or force=true. Additive only: never overwrites curated Markdown bodies.
  async syncSkeleton(
    repoKey: string,
    projectPath: string,
    options: { force?: boolean; headCommit?: string | null } = {}
  ): Promise<{ addedPages: number; addedFiles: number }> {
    const head = options.headCommit !== undefined ? options.headCommit : await this.gitHead(projectPath)
    if (!options.force) {
      const prev = this.lastSkeletonSync.get(repoKey)
      if (prev && prev.head === head && this.now() - prev.at < SKELETON_SYNC_COOLDOWN_MS) {
        return { addedPages: 0, addedFiles: 0 }
      }
    }
    const running = this.syncInFlight.get(repoKey)
    if (running) return running
    const task = this.runSyncSkeleton(repoKey, projectPath, head).finally(() => {
      if (this.syncInFlight.get(repoKey) === task) this.syncInFlight.delete(repoKey)
    })
    this.syncInFlight.set(repoKey, task)
    return task
  }

  private async mergeModuleFilesIntoPage(
    repoKey: string,
    existing: WikiPageMeta,
    moduleDir: string,
    newFiles: readonly string[],
    head: string | null
  ): Promise<number> {
    if (existing.status === 'empty') {
      const room = Math.max(0, WIKI_MAX_SOURCES_PER_PAGE - existing.sources.length)
      if (room === 0) return 0
      const additions = newFiles.slice(0, room)
      const mergedSources = [...existing.sources, ...additions]
      const body = renderEmptyModuleTemplate(moduleDir, mergedSources, existing.density)
      await this.store.savePage({
        repoKey,
        pageId: existing.pageId,
        title: existing.title,
        summary: `${existing.title} 模块（尚未整理，包含 ${mergedSources.length} 个核心文件）`,
        sources: mergedSources,
        lastVerifiedCommit: head ?? existing.lastVerifiedCommit,
        density: existing.density,
        status: 'empty',
        body
      })
      return additions.length
    }
    return this.store.mergePageSources(repoKey, existing.pageId, newFiles, true)
  }

  private async runSyncSkeleton(
    repoKey: string,
    projectPath: string,
    head: string | null
  ): Promise<{ addedPages: number; addedFiles: number }> {
    const epoch = this.epochFor(repoKey)
    const project = this.store.getProject(repoKey)
    if (!project?.enabled) return { addedPages: 0, addedFiles: 0 }
    const cfg = this.effectiveConfig(project)
    const maxSkeletons = Math.max(1, cfg.maxPages)
    const { modules } = await scanRepositoryTopology(projectPath, maxSkeletons)
    if (!this.isRepoStillActive(repoKey, epoch)) return { addedPages: 0, addedFiles: 0 }

    const existingPages = this.store.listPages(repoKey)
    const byId = new Map<WikiPageId, WikiPageMeta>(existingPages.map((p) => [p.pageId, p]))
    const reverse = this.store.reverseIndex(repoKey)
    const root = path.resolve(projectPath)

    // Prune deleted files from unpopulated empty skeleton pages (and remove empty pages whose folder vanished).
    let removedOrUpdatedEmpty = false
    for (const page of existingPages) {
      if (page.status !== 'empty') continue
      const stillExists: string[] = []
      for (const src of page.sources) {
        const info = await stat(path.resolve(root, src)).catch(() => null)
        if (info?.isFile()) stillExists.push(src)
      }
      if (!this.isRepoStillActive(repoKey, epoch)) return { addedPages: 0, addedFiles: 0 }
      if (stillExists.length === 0) {
        await this.store.deletePage(repoKey, page.pageId)
        byId.delete(page.pageId)
        for (const src of page.sources) {
          if (reverse.get(src) === page.pageId) reverse.delete(src)
        }
        removedOrUpdatedEmpty = true
      } else if (stillExists.length < page.sources.length) {
        const body = renderEmptyModuleTemplate(page.title, stillExists, page.density)
        const updated = await this.store.savePage({
          repoKey,
          pageId: page.pageId,
          title: page.title,
          summary: `${page.title} 模块（尚未整理，包含 ${stillExists.length} 个核心文件）`,
          sources: stillExists,
          lastVerifiedCommit: head ?? page.lastVerifiedCommit,
          density: page.density,
          status: 'empty',
          body
        })
        byId.set(page.pageId, updated)
        for (const src of page.sources) {
          if (!stillExists.includes(src) && reverse.get(src) === page.pageId) reverse.delete(src)
        }
        removedOrUpdatedEmpty = true
      }
    }

    // Skeleton slots are tracked independently from populated pages so unfilled folders never block real docs.
    let emptySkeletonCount = [...byId.values()].filter((p) => p.status === 'empty').length
    let addedPages = 0
    let addedFiles = 0

    for (const mod of modules) {
      if (!this.isRepoStillActive(repoKey, epoch)) return { addedPages: 0, addedFiles: 0 }
      const pageId = mod.pageId
      const existing = byId.get(pageId)

      if (existing?.status === 'archived') continue

      if (!existing) {
        if (emptySkeletonCount >= maxSkeletons) continue
        const resolved = resolveTargetWikiPage(mod.files, reverse, mod.dir)
        if (resolved.action === 'update') {
          const owner = byId.get(resolved.pageId)
          if (owner && owner.status !== 'archived') {
            const unowned = mod.files.filter((rel) => !reverse.has(rel))
            if (unowned.length > 0) {
              const merged = await this.mergeModuleFilesIntoPage(repoKey, owner, mod.dir, unowned, head)
              if (merged > 0) {
                addedFiles += merged
                for (const rel of unowned.slice(0, merged)) reverse.set(rel, owner.pageId)
                const refreshed = this.store.getPage(repoKey, owner.pageId)
                if (refreshed) byId.set(owner.pageId, refreshed)
              }
            }
          }
          continue
        }
        const filesToTrack = mod.files.filter((rel) => !reverse.has(rel)).slice(0, WIKI_MAX_SOURCES_PER_PAGE)
        if (filesToTrack.length === 0) continue
        const body = renderEmptyModuleTemplate(mod.dir, filesToTrack, cfg.density)
        const created = await this.store.savePage({
          repoKey,
          pageId,
          section: 'modules',
          parentId: mod.parentId,
          scopePaths: mod.scopePaths,
          title: mod.title,
          summary: `${mod.title} 模块（尚未整理，包含 ${filesToTrack.length} 个核心文件）`,
          sources: filesToTrack,
          lastVerifiedCommit: head,
          density: cfg.density,
          status: 'empty',
          body
        })
        byId.set(pageId, created)
        for (const rel of filesToTrack) reverse.set(rel, pageId)
        emptySkeletonCount++
        addedPages++
        addedFiles += filesToTrack.length
        continue
      }

      const existingSet = new Set(existing.sources)
      // For already-populated pages, only absorb new non-test files inside directories already owned by this page
      // so deeper nested sub-adapters (e.g. agents/acp/*) never pollute the parent module or trigger false staleness.
      const ownedDirs = existing.status !== 'empty' && existing.sources.length > 0
        ? new Set(existing.sources.filter((s) => !isTestSourceFile(s)).map((s) => path.posix.dirname(s)))
        : null
      const newFiles = mod.files.filter((rel) => {
        if (existingSet.has(rel) || isTestSourceFile(rel)) return false
        if (ownedDirs && ownedDirs.size > 0 && !ownedDirs.has(path.posix.dirname(rel))) return false
        const owner = reverse.get(rel)
        return !owner || owner === existing.pageId
      })
      if (newFiles.length === 0) continue

      const merged = await this.mergeModuleFilesIntoPage(repoKey, existing, mod.dir, newFiles, head)
      if (merged > 0) {
        addedFiles += merged
        for (const rel of newFiles.slice(0, merged)) reverse.set(rel, existing.pageId)
        const refreshed = this.store.getPage(repoKey, existing.pageId)
        if (refreshed) byId.set(existing.pageId, refreshed)
      }
    }

    if (!this.isRepoStillActive(repoKey, epoch)) return { addedPages: 0, addedFiles: 0 }
    this.lastSkeletonSync.set(repoKey, { head, at: this.now() })

    if (addedPages > 0 || addedFiles > 0 || removedOrUpdatedEmpty) {
      await this.store.rebuildIndexFile(repoKey)
      if (addedPages > 0 || addedFiles > 0) {
        await this.store.appendLog(
          repoKey,
          'sync-skeleton',
          `0 Token 增量补扫：新增 ${addedPages} 个待整理模块，补充 ${addedFiles} 个源码文件`
        )
      }
      this.deps.changed(repoKey)
    }
    return { addedPages, addedFiles }
  }

  // Fail-closed multi-agent access matrix:
  // - off / project off / locked channel / helper -> none
  // - sub-delegation / squad member / group chat / read-only -> read
  // - ordinary dev conversation / coordinator -> propose (never direct overwrite)
  async scopeForConversation(conversation: Conversation): Promise<WikiScope> {
    if (!this.enabled) return { access: 'none', repoKey: null, projectPath: null, populatedPages: 0 }
    if (isLocked(conversation) || isHelper(conversation)) {
      return { access: 'none', repoKey: null, projectPath: null, populatedPages: 0 }
    }
    const primary = conversation.projectGroupPath ?? conversation.projectPaths[0]
    if (!primary) return { access: 'none', repoKey: null, projectPath: null, populatedPages: 0 }
    const { repoKey, canonicalPath } = await this.canonicalRepo(primary)
    const project = this.store.getProject(repoKey)
    if (!project?.enabled) {
      return { access: 'none', repoKey, projectPath: canonicalPath, populatedPages: 0 }
    }
    const populatedPages = this.store.listPages(repoKey).filter(isPopulatedWikiPage).length
    const readOnlySession = Boolean(
      conversation.discussionId ||
      conversation.agentCallId ||
      conversation.squadRunId ||
      conversation.parentConversationId ||
      conversation.workspaceReadOnly ||
      conversation.readOnlyByInstruction ||
      conversation.planOnly ||
      conversation.chatOptions?.permissionMode === 'plan' ||
      conversation.chatOptions?.permissionMode === 'readOnly' ||
      conversation.chatOptions?.permissionMode === 'read-only' ||
      conversation.profile?.capability === 'readOnly'
    )
    const access: WikiAccess = readOnlySession ? 'read' : 'propose'
    return { access, repoKey, projectPath: canonicalPath, populatedPages }
  }

  // Read-only per-repo wiki directory for AgentLaunch.references (never the parent wikis/ holding wiki.sqlite).
  async wikiDirFor(conversation: Conversation): Promise<string | null> {
    if (!this.enabled) return null
    const scope = await this.scopeForConversation(conversation)
    if (scope.access === 'none' || !scope.repoKey) return null
    if (scope.populatedPages === 0 && scope.access !== 'propose') return null
    return this.store.repoDir(scope.repoKey)
  }

  async wikiMapPathFor(conversation: Conversation): Promise<string | null> {
    const dir = await this.wikiDirFor(conversation)
    return dir ? path.join(dir, 'MAP.md') : null
  }

  // Fixed L0 system guidance (<= 80 tokens, no dynamic page catalog) so the prompt cache stays warm
  // across turns and resumed stages; per-turn page targeting is delivered via matchHintForMessage.
  async startNoteFor(
    conversation: Conversation,
    options?: { tool?: (name: string) => string; allowWikiDir?: boolean }
  ): Promise<string | null> {
    if (!this.enabled) return null
    const scope = await this.scopeForConversation(conversation)
    if (scope.access === 'none' || !scope.repoKey) return null
    if (scope.populatedPages === 0 && scope.access !== 'propose') return null
    return buildWikiStartNote(scope.access === 'propose', scope.populatedPages > 0, {
      wikiDir: options?.allowWikiDir === false ? null : this.store.repoDir(scope.repoKey),
      ...(options?.tool ? { tool: options.tool } : {})
    })
  }

  async prepareStartNote(
    conversation: Conversation,
    stageId: string,
    options?: { resumedStageId?: string | null; tool?: (name: string) => string; allowWikiDir?: boolean }
  ): Promise<string | null> {
    if (!this.enabled) return null
    const key = `${conversation.id}\0${stageId}`
    if (options?.resumedStageId) {
      const inherited = this.store.getStageNote(conversation.id, options.resumedStageId)
      if (inherited.found) {
        this.store.copyStageNote(
          { conversationId: conversation.id, stageId: options.resumedStageId },
          { conversationId: conversation.id, stageId }
        )
        this.stageNotes.set(key, inherited.note)
        return inherited.note
      }
      // Stage began before Wiki was turned on: freeze as null so resuming never breaks provider prompt cache.
      this.stageNotes.set(key, null)
      return null
    }
    const scope = await this.scopeForConversation(conversation)
    const note = scope.access === 'none' || !scope.repoKey || (scope.populatedPages === 0 && scope.access !== 'propose')
      ? null
      : buildWikiStartNote(scope.access === 'propose', scope.populatedPages > 0, {
          wikiDir: options?.allowWikiDir === false ? null : this.store.repoDir(scope.repoKey),
          ...(options?.tool ? { tool: options.tool } : {})
        })
    this.stageNotes.set(key, note)
    if (scope.access !== 'none' && scope.repoKey) {
      this.store.saveStageNote(conversation.id, stageId, scope.repoKey, note)
    }
    return note
  }

  copyConversationHints(fromConversationId: string, toConversationId: string): void {
    if (!this.enabled) return
    this.store.copyConversationHints(fromConversationId, toConversationId)
  }

  copyStartNote(
    from: { conversationId: string; stageId: string },
    to: { conversationId: string; stageId: string }
  ): void {
    if (!this.enabled) return
    this.store.copyStageNote(from, to)
    const fromKey = `${from.conversationId}\0${from.stageId}`
    if (this.stageNotes.has(fromKey)) {
      this.stageNotes.set(`${to.conversationId}\0${to.stageId}`, this.stageNotes.get(fromKey) ?? null)
    }
  }

  givenStartNote(conversationId: string, stageId?: string | null): string | null {
    if (!this.enabled || !stageId) return null
    const key = `${conversationId}\0${stageId}`
    if (this.stageNotes.has(key)) return this.stageNotes.get(key) ?? null
    const stored = this.store.getStageNote(conversationId, stageId)
    if (stored.found) {
      this.stageNotes.set(key, stored.note)
      return stored.note
    }
    return null
  }

  // 0-token local matching (< 1ms) over populated page metadata; skips short/file-targeted prompts
  // and pages already hinted in this conversation so KV prompt cache stays intact and noise stays zero.
  async matchHintForMessage(
    conversation: Conversation,
    userText: string,
    hasReferences = false,
    allowFilePath = true
  ): Promise<WikiMessageHint | null> {
    if (!this.enabled) return null
    const trimmed = userText.trim()
    if (trimmed.length < 10 || hasReferences) return null
    if (/(?:^|\s)@[\w./\\-]+/.test(trimmed)) return null

    const scope = await this.scopeForConversation(conversation)
    if (scope.access === 'none' || !scope.repoKey || scope.populatedPages === 0) return null

    const alreadySent = this.store.sentHintPageIds(conversation.id)
    const allPopulated = this.store.listPages(scope.repoKey).filter((page) => isPopulatedWikiPage(page))
    if (allPopulated.length === 0) return null

    const lowerText = trimmed.toLowerCase()
    const scored: Array<{ page: WikiPageMeta; score: number }> = []
    let matchedAlreadySent = false
    for (const page of allPopulated) {
      let score = 0
      // 1) Path / module slug / source filename hits (highest precision)
      const slugParts = page.pageId.replace(/^(?:modules|flows|decisions)\//, '').split('-').filter((t) => t.length >= 3 && !HINT_STOP_WORDS.has(t))
      if (slugParts.some((part) => lowerText.includes(part))) score += 5
      if (score === 0) {
        for (const src of page.sources) {
          const lowerSrc = src.toLowerCase()
          if (lowerText.includes(lowerSrc)) { score += 6; break }
          const base = path.posix.basename(lowerSrc, path.posix.extname(lowerSrc))
          if (base.length >= 4 && !HINT_STOP_WORDS.has(base) && lowerText.includes(base)) {
            score += 5
            break
          }
        }
      }
      // 2) Title & summary keyword hits
      const lowerTitle = page.title.trim().toLowerCase()
      if (lowerTitle.length >= 2 && !HINT_STOP_WORDS.has(lowerTitle) && lowerText.includes(lowerTitle)) {
        score += 4
      } else {
        const keywords = extractHintKeywords(`${page.title} ${page.summary}`)
        let keywordHits = 0
        for (const kw of keywords) {
          if (lowerText.includes(kw)) keywordHits++
        }
        if (keywordHits >= 2) score += 3
      }
      if (score >= 3) {
        if (alreadySent.has(page.pageId)) matchedAlreadySent = true
        else scored.push({ page, score })
      }
    }

    const unsentPopulated = allPopulated.filter((page) => !alreadySent.has(page.pageId))
    let picked: WikiPageMeta[] = []
    if (scored.length > 0) {
      scored.sort((a, b) => b.score - a.score || b.page.sources.length - a.page.sources.length || (a.page.pageId < b.page.pageId ? -1 : 1))
      picked = scored.slice(0, 2).map((entry) => entry.page)
    } else if (!matchedAlreadySent && unsentPopulated.length > 0 && BROAD_OVERVIEW_RE.test(trimmed)) {
      const sorted = [...unsentPopulated].sort((a, b) => {
        const rank = (p: WikiPageMeta) => (p.pageId === WIKI_OVERVIEW_PAGE_ID ? 3 : p.category === 'flows' ? 2 : p.category === 'modules' ? 1 : 0)
        return rank(b) - rank(a) || b.sources.length - a.sources.length
      })
      picked = sorted.slice(0, 1)
    }
    if (picked.length === 0) return null

    const repoDir = this.store.repoDir(scope.repoKey)
    const { entries: hydratedPicked } = scope.projectPath
      ? await this.hydrateEntries(scope.repoKey, scope.projectPath, picked)
      : { entries: picked.map((page) => ({ ...page, changedSources: [], unverifiedSources: [], deletedSources: [] })) }
    const hints: WikiHintTarget[] = hydratedPicked.map((entry) => ({
      pageId: entry.pageId,
      title: entry.title,
      filePath: allowFilePath ? path.join(repoDir, `${entry.pageId}.md`) : null,
      stale: entry.freshness === 'stale' || entry.status === 'stale',
      freshness: entry.freshness ?? entry.status,
      deletedCount: entry.deletedSources.length,
      changedCount: entry.changedSources.length,
      addedCount: entry.unverifiedSources.length
    }))
    return { repoKey: scope.repoKey, hints, pageIds: hydratedPicked.map((entry) => entry.pageId) }
  }

  markHintsSent(repoKey: string, conversationId: string, pageIds: readonly WikiPageId[]): void {
    if (!this.enabled || pageIds.length === 0) return
    this.store.markHintsSent(repoKey, conversationId, pageIds)
  }

  private recordWikiDirReadHit(repoKey: string, conversationId: string, item: Extract<ChatItem, { kind: 'tool' }>): void {
    const hit = this.tracker.observeWikiDirRead({
      repoKey,
      wikiDir: this.store.repoDir(repoKey),
      conversationId,
      item
    })
    if (!hit) return
    if (hit.kind === 'index') {
      this.store.recordIndexRead(repoKey)
      this.deps.changed(repoKey)
      return
    }
    const page = this.store.getPage(repoKey, hit.pageId)
    if (!page || !isPopulatedWikiPage(page)) return
    this.store.recordPageRead(repoKey, hit.pageId, conversationId, page.status === 'stale', 'file')
    this.notePageReadInTurn(conversationId, hit.pageId)
    this.deps.changed(repoKey)
  }

  private notePageReadInTurn(conversationId: string, pageId: WikiPageId): void {
    if (pageId === WIKI_OVERVIEW_PAGE_ID || pageId.startsWith('decisions/')) return
    let set = this.readPagesInTurn.get(conversationId)
    if (!set) {
      set = new Set<WikiPageId>()
      this.readPagesInTurn.set(conversationId, set)
    }
    set.add(pageId)
  }

  private async syncMapWithEntries(repoKey: string, entries: readonly WikiIndexEntry[]): Promise<void> {
    const sig = entries
      .filter((entry) => entry.status !== 'empty' && entry.status !== 'archived')
      .map((entry) => `${entry.pageId}:${formatWikiFreshnessTag(entry)}`)
      .join('|')
    if (this.lastMapSignature.get(repoKey) === sig) return
    this.lastMapSignature.set(repoKey, sig)
    await this.store.writeMapFile(repoKey, entries).catch((error) => {
      this.lastMapSignature.delete(repoKey)
      console.warn('[antumi-core] failed to sync live MAP.md freshness', {
        repoKey,
        error: error instanceof Error ? error.message : String(error)
      })
    })
  }

  observeToolItem(conversation: Conversation, item: Extract<ChatItem, { kind: 'tool' }>): void {
    if (!this.enabled) return
    if (isLocked(conversation) || isHelper(conversation)) return
    const primary = conversation.projectGroupPath ?? conversation.projectPaths[0]
    if (!primary) return
    // Only bind the primary repo's own roots (workspace / primary project / canonical main repo) so
    // edits in secondary projects attached to a multi-project conversation never pollute this repo.
    const primaryRoots = (canonicalPath: string): string[] => {
      const set = new Set<string>()
      if (conversation.workspacePath) set.add(conversation.workspacePath)
      if (conversation.projectPaths[0]) set.add(conversation.projectPaths[0])
      set.add(canonicalPath)
      return [...set]
    }
    const cached = this.repoKeyCache.get(primary)
    if (!cached) {
      const pending = this.canonicalRepo(primary).then((resolved) => {
        if (!this.enabled) return
        if (!this.store.getProject(resolved.repoKey)?.enabled) return
        this.recordWikiDirReadHit(resolved.repoKey, conversation.id, item)
        this.tracker.observeToolItem({
          repoKey: resolved.repoKey,
          conversationId: conversation.id,
          roots: primaryRoots(resolved.canonicalPath),
          item
        })
      }).catch(() => {})
      let set = this.pendingObservations.get(conversation.id)
      if (!set) {
        set = new Set<Promise<void>>()
        this.pendingObservations.set(conversation.id, set)
      }
      set.add(pending)
      void pending.finally(() => {
        set?.delete(pending)
        if (set?.size === 0) this.pendingObservations.delete(conversation.id)
      })
      return
    }
    if (!this.store.getProject(cached.repoKey)?.enabled) return
    this.recordWikiDirReadHit(cached.repoKey, conversation.id, item)
    this.tracker.observeToolItem({
      repoKey: cached.repoKey,
      conversationId: conversation.id,
      roots: primaryRoots(cached.canonicalPath),
      item
    })
  }

  dropConversation(conversationId: string): void {
    this.tracker.dropConversation(conversationId)
    this.lastProposedAt.delete(conversationId)
    this.pendingObservations.delete(conversationId)
    const prefix = `${conversationId}\0`
    for (const key of this.stageNotes.keys()) {
      if (key.startsWith(prefix)) this.stageNotes.delete(key)
    }
    if (this.enabled) {
      this.store.dropConversationStageNotes(conversationId)
      this.store.dropConversationHints(conversationId)
    }
  }

  private async resolveTargetRepo(params: { projectPath?: string; conversationId?: string }): Promise<{ repoKey: string; projectPath: string; project: WikiProjectSettings }> {
    this.requireEnabled()
    let rawPath = params.projectPath
    if (!rawPath && params.conversationId) {
      const conversation = this.deps.conversationFor?.(params.conversationId)
      if (!conversation) throw new Rejection('conversation-not-found', '找不到对应的会话')
      const scope = await this.scopeForConversation(conversation)
      if (scope.access === 'none' || !scope.projectPath) throw new Rejection('wiki-disabled', '当前会话未启用项目 Wiki')
      rawPath = scope.projectPath
    }
    if (!rawPath) throw new Rejection('invalid-params', '需要指定项目路径或会话 ID')
    const { repoKey, canonicalPath } = await this.canonicalRepo(rawPath)
    const project = this.store.getProject(repoKey)
    if (!project || !project.enabled) throw new Rejection('wiki-project-disabled', '该项目尚未开启 Wiki')
    return { repoKey, projectPath: canonicalPath, project }
  }

  private async changedSourcesSince(
    repoKey: string,
    projectPath: string,
    headCommit: string | null,
    baseCommit: string | null,
    sources: readonly string[]
  ): Promise<{ kind: 'ok'; files: string[] } | { kind: 'bad-revision' } | { kind: 'error' }> {
    if (!headCommit || !baseCommit || headCommit === baseCommit || sources.length === 0) {
      return { kind: 'ok', files: [] }
    }
    const cacheKey = `${repoKey}\0${headCommit}\0${baseCommit}`
    let cached = this.diffCache.get(cacheKey)
    if (cached === undefined) {
      let fresh: GitChangedFilesDetailed
      if (this.hasCustomGitChangedFiles) {
        const list = await this.gitChangedFiles(projectPath, baseCommit)
        fresh = list === null ? { kind: 'error' } : { kind: 'ok', files: list }
      } else {
        fresh = await defaultGitChangedFilesDetailed(projectPath, baseCommit)
      }
      if (fresh.kind === 'error') {
        // Never cache transient errors (index.lock / timeout) and never pretend 0 files changed.
        return { kind: 'error' }
      }
      cached = fresh.kind === 'bad-revision' ? 'bad-revision' : fresh.files
      if (this.diffCache.size > 200) {
        const oldest = this.diffCache.keys().next().value
        if (oldest) this.diffCache.delete(oldest)
      }
      this.diffCache.set(cacheKey, cached)
    }
    if (cached === 'bad-revision') return { kind: 'bad-revision' }
    if (cached.length === 0) return { kind: 'ok', files: [] }
    const changedSet = new Set(cached)
    return { kind: 'ok', files: sources.filter((src) => changedSet.has(src)) }
  }

  private async changedNumstatSince(
    repoKey: string,
    projectPath: string,
    headCommit: string | null,
    baseCommit: string | null,
    changedSources: readonly string[]
  ): Promise<GitDiffNumstatEntry[] | null> {
    if (!headCommit || !baseCommit || headCommit === baseCommit || changedSources.length === 0) return []
    const cacheKey = `${repoKey}\0${headCommit}\0${baseCommit}\0${changedSources.join(',')}`
    const cached = this.numstatCache.get(cacheKey)
    if (cached !== undefined) return cached
    const fresh = await this.gitDiffNumstat(projectPath, baseCommit, changedSources)
    if (fresh === null) return null
    if (this.numstatCache.size > 200) {
      const oldest = this.numstatCache.keys().next().value
      if (oldest) this.numstatCache.delete(oldest)
    }
    this.numstatCache.set(cacheKey, fresh)
    return fresh
  }

  private async hasStructuralDiffSince(
    repoKey: string,
    projectPath: string,
    headCommit: string | null,
    baseCommit: string | null,
    changedSources: readonly string[]
  ): Promise<boolean | null> {
    if (!headCommit || !baseCommit || headCommit === baseCommit || changedSources.length === 0) return false
    const cacheKey = `${repoKey}\0${headCommit}\0${baseCommit}\0${changedSources.join(',')}`
    const cached = this.structuralDiffCache.get(cacheKey)
    if (cached !== undefined) return cached
    const fresh = await this.gitHasStructuralDiff(projectPath, baseCommit, changedSources)
    if (fresh === null) return null
    if (this.structuralDiffCache.size > 200) {
      const oldest = this.structuralDiffCache.keys().next().value
      if (oldest) this.structuralDiffCache.delete(oldest)
    }
    this.structuralDiffCache.set(cacheKey, fresh)
    return fresh
  }

  private async hydrateEntries(
    repoKey: string,
    projectPath: string,
    pages: readonly WikiPageMeta[],
    knownHeadCommit?: string | null
  ): Promise<{ headCommit: string | null; entries: WikiIndexEntry[] }> {
    const headCommit = knownHeadCommit !== undefined ? knownHeadCommit : await this.gitHead(projectPath)
    const root = path.resolve(projectPath)
    const entries: WikiIndexEntry[] = []
    for (const page of pages) {
      if (page.status === 'empty' || page.status === 'archived') {
        entries.push({ ...page, freshness: page.status, changedSources: [], unverifiedSources: [], deletedSources: [] })
        continue
      }
      const nonTestSources = page.sources.filter((src) => !isTestSourceFile(src))
      const recordedUnverified = this.store.unverifiedSources(repoKey, page.pageId)
      const recordedUnverifiedSet = new Set(recordedUnverified)
      const verifiedTrackedSources = nonTestSources.filter((src) => !recordedUnverifiedSet.has(src))
      const deletedSources: string[] = []
      for (const rel of verifiedTrackedSources) {
        const info = await stat(path.resolve(root, rel)).catch(() => null)
        if (!info?.isFile()) deletedSources.push(rel)
      }
      const deletedSet = new Set(deletedSources)
      const existingTrackedSources = verifiedTrackedSources.filter((src) => !deletedSet.has(src))

      const diffCheck = await this.changedSourcesSince(repoKey, projectPath, headCommit, page.lastVerifiedCommit, existingTrackedSources)
      const changedSources = diffCheck.kind === 'ok'
        ? diffCheck.files.filter((file) => !deletedSet.has(file))
        : diffCheck.kind === 'bad-revision'
        ? [...existingTrackedSources]
        : []
      const verifiedOwnedDirs = new Set(
        verifiedTrackedSources.map((src) => path.posix.dirname(src))
      )
      let unverifiedSources: string[] = []
      if (recordedUnverified.length > 0) {
        for (const rel of recordedUnverified) {
          if (isTestSourceFile(rel)) continue
          if (verifiedOwnedDirs.size > 0 && !verifiedOwnedDirs.has(path.posix.dirname(rel))) continue
          const info = await stat(path.resolve(root, rel)).catch(() => null)
          if (info?.isFile()) unverifiedSources.push(rel)
        }
        if (unverifiedSources.length !== recordedUnverified.length) {
          this.store.setUnverifiedSources(repoKey, page.pageId, unverifiedSources)
        }
      }
      // On transient git errors (timeout, index.lock, custom null), preserve existing page.status unless deletions were observed.
      if (diffCheck.kind === 'error') {
        const preservedStatus = deletedSources.length > 0 ? 'stale' : page.status
        const preservedFreshness = deletedSources.length > 0
          ? 'stale'
          : preservedStatus === 'stale'
          ? 'stale'
          : unverifiedSources.length > 0
          ? 'incomplete'
          : preservedStatus
        if (preservedStatus !== page.status) this.store.updatePageStatus(repoKey, page.pageId, preservedStatus)
        entries.push({ ...page, status: preservedStatus, freshness: preservedFreshness, changedSources: [], unverifiedSources, deletedSources })
        continue
      }
      if (diffCheck.kind === 'bad-revision') {
        // Rebase / reset / shallow clone invalidated lastVerifiedCommit: reliably mark stale instead of bleaching to fresh.
        if (page.status !== 'stale') this.store.updatePageStatus(repoKey, page.pageId, 'stale')
        entries.push({ ...page, status: 'stale', freshness: 'stale', changedSources, unverifiedSources, deletedSources })
        continue
      }
      const changedStats = changedSources.length > 0
        ? await this.changedNumstatSince(repoKey, projectPath, headCommit, page.lastVerifiedCommit, changedSources)
        : null
      let structuralChange: boolean | undefined
      if (changedStats !== null && changedStats.length > 0) {
        const totalLines = changedStats.reduce((sum, each) => sum + each.added + each.deleted, 0)
        if (totalLines < 80 && changedStats.length <= 3) {
          const detected = await this.hasStructuralDiffSince(repoKey, projectPath, headCommit, page.lastVerifiedCommit, changedSources)
          if (detected !== null) structuralChange = detected
        }
      }
      // Strict 4-state precedence: stale (deleted or major/structural) > incomplete (pure/minor additions) > minor-drift > fresh.
      const { status, freshness } = classifyWikiFreshness({
        status: page.status,
        changedStats,
        changedSourcesCount: changedSources.length,
        unverifiedSourcesCount: unverifiedSources.length,
        deletedSourcesCount: deletedSources.length,
        ...(structuralChange !== undefined ? { structuralChange } : {})
      })
      if (status !== page.status) this.store.updatePageStatus(repoKey, page.pageId, status)
      entries.push({ ...page, status, freshness, changedSources, unverifiedSources, deletedSources })
    }
    return { headCommit, entries }
  }

  async index(params: { projectPath?: string; conversationId?: string }): Promise<WikiIndexResult> {
    const { repoKey, projectPath } = await this.resolveTargetRepo(params)
    // Only agents pass a conversationId; the panel reads the catalog by projectPath and must not count.
    if (params.conversationId) {
      this.store.recordIndexRead(repoKey)
      // Tell the panel, or it keeps showing the count it loaded earlier.
      this.deps.changed(repoKey)
    }
    const head = await this.gitHead(projectPath)
    await this.syncSkeleton(repoKey, projectPath, { headCommit: head })
    const pages = this.store.listPages(repoKey)
    const { headCommit, entries } = await this.hydrateEntries(repoKey, projectPath, pages, head)
    await this.syncMapWithEntries(repoKey, entries)
    return {
      repoKey,
      projectPath,
      storageDir: this.store.repoDir(repoKey),
      headCommit,
      entries,
      ...this.store.indexReadStats(repoKey)
    }
  }

  async readPage(params: {
    projectPath?: string
    conversationId?: string
    pageId: WikiPageId
    includeIllustration?: boolean
    recordRead?: boolean
  }): Promise<WikiReadResult> {
    const { repoKey, projectPath } = await this.resolveTargetRepo(params)
    const page = this.store.getPage(repoKey, params.pageId)
    if (!page) throw new Rejection('wiki-page-not-found', `找不到 Wiki 页面：${params.pageId}`)
    const body = await this.store.readPageBody(repoKey, params.pageId)
    if (body === null) throw new Rejection('wiki-page-not-found', `Wiki 文件已丢失：${params.pageId}`)
    const { entries } = await this.hydrateEntries(repoKey, projectPath, [page])
    const hydrated: WikiIndexEntry = entries[0] ?? { ...page, changedSources: [], unverifiedSources: [], deletedSources: [] }

    // If every linked source file was deleted from disk, archive non-decision pages cleanly.
    // ADR decisions (`decisions/*`) are exempt from automatic archival and only surface a warning.
    let allSourcesMissingWarning: string | null = null
    if (hydrated.sources.length > 0 && hydrated.status !== 'empty' && hydrated.status !== 'archived') {
      const root = path.resolve(projectPath)
      let anyExists = false
      for (const src of hydrated.sources) {
        const info = await stat(path.resolve(root, src)).catch(() => null)
        if (info?.isFile()) { anyExists = true; break }
      }
      if (!anyExists) {
        if (hydrated.pageId.startsWith('decisions/')) {
          allSourcesMissingWarning = '注意：该决策页关联的历史源码文件当前均不存在，请结合当前代码核对该架构决策是否仍然有效。'
        } else {
          await this.store.archivePage(repoKey, params.pageId)
          hydrated.status = 'archived'
          this.deps.changed(repoKey)
          if (params.recordRead) {
            throw new Rejection('wiki-page-archived', `页面 ${params.pageId} 关联的源码文件已全部删除，文档已作废，请直接阅读当前源码`)
          }
        }
      }
    }

    let staleWarning: string | null = allSourcesMissingWarning
    if (!staleWarning) {
      if (hydrated.freshness === 'stale' || hydrated.status === 'stale') {
        const segments: string[] = []
        if (hydrated.deletedSources.length > 0) {
          segments.push(`以下 ${hydrated.deletedSources.length} 个关联文件已删除（${hydrated.deletedSources.slice(0, 6).join('、')}），请忽略对应旧描述`)
        }
        if (hydrated.changedSources.length > 0) {
          segments.push(`以下 ${hydrated.changedSources.length} 个关联文件有结构变动（${hydrated.changedSources.slice(0, 6).join('、')}），涉及时必须核对真实源码`)
        }
        if (hydrated.unverifiedSources.length > 0) {
          segments.push(`另新增 ${hydrated.unverifiedSources.length} 个待收录源码文件（${hydrated.unverifiedSources.slice(0, 6).join('、')}）`)
        }
        if (segments.length > 0) {
          staleWarning = `注意：本页宏观边界与历史约束仍可作参考，但${segments.join('；')}。动手改代码前必须先读真实源码验证。`
        }
      } else if (hydrated.freshness === 'incomplete' && hydrated.unverifiedSources.length > 0) {
        const minorNote = hydrated.changedSources.length > 0
          ? `（另有 ${hydrated.changedSources.length} 个已有文件仅小幅微调）`
          : ''
        staleWarning = `提示：本页已有内容与原源码一致，可直接参考；关联目录新增了 ${hydrated.unverifiedSources.length} 个待补充源码文件（${hydrated.unverifiedSources.slice(0, 6).join('、')}）${minorNote}，涉及新功能时请补读这些新文件。`
      }
    }
    const agentMarkdown = stripWikiForAgent(body, hydrated.density, params.includeIllustration === true)
    if (params.recordRead) {
      this.store.recordPageRead(repoKey, params.pageId, params.conversationId ?? null, hydrated.freshness === 'stale')
      if (params.conversationId) this.notePageReadInTurn(params.conversationId, params.pageId)
      this.deps.changed(repoKey)
    }
    return {
      page: hydrated,
      markdown: body,
      agentMarkdown,
      staleWarning
    }
  }

  async savePageManual(params: {
    projectPath: string
    pageId: WikiPageId
    title: string
    summary: string
    sources: readonly string[]
    density?: WikiDensity
    markdown: string
  }): Promise<WikiReadResult> {
    const { repoKey, projectPath, project } = await this.resolveTargetRepo({ projectPath: params.projectPath })
    const cfg = this.effectiveConfig(project)
    this.assertPageQuotaForPopulated(repoKey, params.pageId, cfg.maxPages)
    const density = params.density ?? project.density ?? this.store.globalSettings().defaultDensity
    if (redact(`${params.title}\n${params.summary}\n${params.markdown}`).redacted) {
      throw new Rejection('wiki-secret-detected', '文档标题、摘要或正文包含疑似密钥或令牌，禁止保存')
    }
    const existingSources = params.sources.length > 0 ? await existingRepoPaths(projectPath, params.sources) : new Set<string>()
    const validation = validateWikiBody({
      body: params.markdown,
      density,
      sources: params.sources,
      ...(params.sources.length > 0 ? { existingPaths: existingSources } : {}),
      requireTemplate: false
    })
    if (!validation.ok) throw new Rejection('wiki-validation-failed', validation.errors.join('；'))
    const head = await this.gitHead(projectPath)
    await this.store.savePage({
      repoKey,
      pageId: params.pageId,
      title: params.title,
      summary: params.summary,
      sources: params.sources,
      lastVerifiedCommit: head,
      density,
      status: 'fresh',
      body: params.markdown,
      logAction: 'manual-edit'
    })
    this.store.clearPageRevisions(repoKey, params.pageId)
    this.deps.changed(repoKey)
    return this.readPage({ projectPath, pageId: params.pageId, includeIllustration: true, recordRead: false })
  }

  private effectiveConfig(project: WikiProjectSettings): {
    modelChoice: WikiModelChoice
    density: WikiDensity
    writePolicy: WikiWritePolicy
    autoMaintain: WikiAutoMaintain
    automationMode: WikiAutomationMode
    hasExplicitAutomationMode: boolean
    dailyAutoLimit: number
    autoThresholds: WikiAutoThresholds
    maxPages: number
  } {
    const global = this.store.globalSettings()
    const automationMode = resolveWikiAutomationMode({
      automationMode: project.automationMode,
      autoMaintain: project.autoMaintain,
      writePolicy: project.writePolicy,
      defaultAutomationMode: global.defaultAutomationMode,
      defaultAutoMaintain: global.defaultAutoMaintain,
      defaultWritePolicy: global.defaultWritePolicy
    })
    const hasExplicitAutomationMode = Boolean(project.automationMode || global.defaultAutomationMode)
    const writePolicy: WikiWritePolicy = project.automationMode
      ? (project.automationMode === 'auto' ? 'auto-fact' : 'draft')
      : (project.writePolicy ?? (global.defaultAutomationMode === 'auto' ? 'auto-fact' : global.defaultWritePolicy))
    // When a project explicitly picks `review` or `auto` via V2 automationMode, do not let a legacy global
    // `defaultAutoMaintain: 'off'` silently kill background automation.
    const autoMaintain: WikiAutoMaintain = automationMode === 'manual'
      ? 'off'
      : project.autoMaintain ?? (
          project.automationMode
            ? (global.defaultAutoMaintain === 'off' ? 'on-edit' : global.defaultAutoMaintain)
            : (global.defaultAutomationMode && global.defaultAutomationMode !== 'manual'
              ? (global.defaultAutoMaintain === 'off' ? 'on-edit' : global.defaultAutoMaintain)
              : global.defaultAutoMaintain)
        )
    return {
      modelChoice: project.model ?? global.defaultModel,
      density: project.density ?? global.defaultDensity,
      writePolicy,
      autoMaintain,
      automationMode,
      hasExplicitAutomationMode,
      dailyAutoLimit: global.dailyAutoLimit,
      autoThresholds: global.autoThresholds,
      maxPages: global.maxPagesPerProject
    }
  }

  // 0-LLM lightweight clue capture (< 5ms): persists structured facts into wiki_pending_notes
  // and folds them into the quiet-window batch instead of interrupting the turn with an immediate LLM call.
  async recordNote(params: {
    conversationId: string
    kind: WikiPendingNoteKind
    targetPageId?: WikiPageId
    fact: string
    evidenceFiles?: readonly string[]
  }): Promise<{ stored: true; noteId: string; targetPageId: WikiPageId | null }> {
    this.requireEnabled()
    const conversation = this.deps.conversationFor?.(params.conversationId)
    if (!conversation) throw new Rejection('conversation-not-found', '找不到对应的会话')
    const scope = await this.scopeForConversation(conversation)
    if (scope.access !== 'propose' || !scope.repoKey || !scope.projectPath) {
      throw new Rejection('wiki-write-forbidden', '当前会话仅允许只读查阅 Wiki，不允许提交线索')
    }
    const project = this.store.getProject(scope.repoKey)
    if (!project?.enabled) throw new Rejection('wiki-project-disabled', '该项目尚未开启 Wiki')
    if (redact(params.fact).redacted) {
      throw new Rejection('wiki-secret-detected', '线索内容包含疑似密钥或令牌，已拒绝记录')
    }
    const root = path.resolve(scope.projectPath)
    const normalizedFiles = [...new Set((params.evidenceFiles ?? []).map((raw) => {
      const direct = normalizeWikiRelPath(raw)
      if (direct) return direct
      if (!path.isAbsolute(raw)) return null
      return normalizeWikiRelPath(path.relative(root, path.resolve(raw)))
    }).filter((item): item is string => item !== null && isTrackableSourceFile(item)))]
    const nonTestNoteFiles = normalizedFiles.filter((rel) => isNonTestCodeSourceFile(rel))

    let targetPageId: WikiPageId | null = params.targetPageId ?? null
    if (!targetPageId && params.kind === 'module' && normalizedFiles.length > 0) {
      const resolved = resolveTargetWikiPage(nonTestNoteFiles.length > 0 ? nonTestNoteFiles : normalizedFiles, this.store.reverseIndex(scope.repoKey))
      if (resolved.action === 'update') targetPageId = resolved.pageId
      else if (resolved.action === 'create') targetPageId = resolved.suggestedPageId
    } else if (!targetPageId && params.kind === 'topic') {
      const headline = params.fact.trim().split(/[。\n]/)[0]?.slice(0, 60) || conversation.title || 'cross-module'
      targetPageId = deriveTopicPageId(headline, `topic-${conversation.id.slice(0, 8)}`)
    } else if (!targetPageId && params.kind === 'decision') {
      const headline = params.fact.trim().split(/[。\n]/)[0]?.slice(0, 60) || conversation.title || 'decision'
      targetPageId = deriveDecisionPageId(headline, `decision-${conversation.id.slice(0, 8)}`)
    }

    if (!this.enabled) throw new Rejection('wiki-disabled', '项目 Wiki 总开关尚未开启')
    this.store.pruneExpiredPendingNotes(scope.repoKey)
    const tainted = this.isUnconfirmedConversation(conversation)
    const saved = this.store.addPendingNote({
      repoKey: scope.repoKey,
      kind: params.kind,
      targetPageId,
      fact: params.fact.trim(),
      evidenceFiles: normalizedFiles,
      sourceConversationId: params.conversationId,
      tainted
    })

    // Fold non-test file-backed module clues into the quiet-window debounce bucket when automation is on.
    const cfg = this.effectiveConfig(project)
    if (this.enabled && params.kind === 'module' && nonTestNoteFiles.length > 0 && cfg.automationMode !== 'manual' && !project.autoPausedReason) {
      const dir = moduleDirOf(nonTestNoteFiles[0]!)
      const ts = this.now()
      let bucket = this.quietBuckets.get(scope.repoKey)
      if (!bucket) {
        bucket = { projectPath: scope.projectPath, modules: new Map(), scheduledAt: null, timer: null }
        this.quietBuckets.set(scope.repoKey, bucket)
      }
      const prev = bucket.modules.get(dir)
      if (prev) {
        for (const f of nonTestNoteFiles) prev.files.add(f)
        prev.tainted = prev.tainted || tainted
        prev.updatedAt = ts
      } else {
        bucket.modules.set(dir, {
          moduleDir: dir,
          files: new Set(nonTestNoteFiles),
          origin: 'conversation',
          conversationId: conversation.id,
          conversationTitle: conversation.title,
          tainted,
          updatedAt: ts
        })
      }
      if (this.quietDebounceMs > 0) {
        if (bucket.timer) clearTimeout(bucket.timer)
        bucket.scheduledAt = ts + this.quietDebounceMs
        const repoKey = scope.repoKey
        bucket.timer = setTimeout(() => {
          void this.runQuietBatch(repoKey).catch(() => {})
        }, this.quietDebounceMs)
        bucket.timer.unref()
      }
    }
    this.deps.changed(scope.repoKey)
    return { stored: true, noteId: saved.id, targetPageId }
  }

  // Upstream lifecycle hook: Task transitions to review/done flush any buffered edits for its repo.
  async onTaskSettled(task: Pick<Task, 'id' | 'title' | 'status' | 'repos' | 'conversationId'>): Promise<{ triggered: number }> {
    if (!this.enabled) return { triggered: 0 }
    const primary = task.repos[0]?.path
    if (!primary) return { triggered: 0 }
    const { repoKey } = await this.canonicalRepo(primary)
    if (!this.store.getProject(repoKey)?.enabled) return { triggered: 0 }
    if (!this.quietBuckets.has(repoKey)) return { triggered: 0 }
    return this.runQuietBatch(repoKey)
  }

  // Upstream lifecycle hook: Abandoned task discards its un-flushed pending clues so dead branches never pollute Wiki.
  async onTaskAbandoned(task: Pick<Task, 'id' | 'repos' | 'conversationId'>): Promise<void> {
    if (!this.enabled || !task.conversationId) return
    const primary = task.repos[0]?.path
    if (!primary) return
    const { repoKey } = await this.canonicalRepo(primary)
    if (!this.store.getProject(repoKey)?.enabled) return
    this.store.dismissPendingNotesByConversation(repoKey, task.conversationId)
    const bucket = this.quietBuckets.get(repoKey)
    if (bucket) {
      for (const [dir, entry] of [...bucket.modules.entries()]) {
        if (entry.conversationId === task.conversationId) bucket.modules.delete(dir)
      }
      if (bucket.modules.size === 0) this.clearQuietBucket(repoKey)
    }
    this.deps.changed(repoKey)
  }

  // Upstream lifecycle hook: Group chat final summary records a 0-LLM decision clue for human review.
  async onDiscussionSummary(discussion: Pick<Discussion, 'id' | 'title' | 'projectPaths'>, summaryText: string): Promise<void> {
    if (!this.enabled) return
    const primary = discussion.projectPaths[0]
    const clean = summaryText.trim()
    if (!primary || !clean || redact(`${discussion.title}\n${clean}`).redacted) return
    const { repoKey } = await this.canonicalRepo(primary)
    if (!this.enabled || !this.store.getProject(repoKey)?.enabled) return
    const targetPageId = deriveDecisionPageId(discussion.title, `discussion-${discussion.id.slice(0, 8)}`)
    this.store.addPendingNote({
      repoKey,
      kind: 'decision',
      targetPageId,
      fact: `群聊「${discussion.title}」定稿结论：\n${clean.slice(0, 1_500)}`,
      evidenceFiles: [],
      sourceConversationId: null,
      // Always mark multi-agent group summaries as tainted so they never bypass human draft review even if retargeted.
      tainted: true
    })
    this.deps.changed(repoKey)
  }

  async proposeFromConversation(params: {
    conversationId: string
    targetPageId?: WikiPageId
    relatedFiles: readonly string[]
    summaryOfChanges: string
    notes?: string
  }): Promise<{ queued: true; targetPageId: WikiPageId; draftId: string | null }> {
    this.requireEnabled()
    if (redact(`${params.summaryOfChanges}\n${params.notes ?? ''}`).redacted) {
      throw new Rejection('wiki-secret-detected', '提交内容包含疑似密钥或令牌，已拒绝进入后台整理')
    }
    const conversation = this.deps.conversationFor?.(params.conversationId)
    if (!conversation) throw new Rejection('conversation-not-found', '找不到对应的会话')
    const scope = await this.scopeForConversation(conversation)
    if (scope.access !== 'propose' || !scope.repoKey || !scope.projectPath) {
      throw new Rejection('wiki-write-forbidden', '当前会话仅允许只读查阅 Wiki，不允许提交更新')
    }
    const project = this.store.getProject(scope.repoKey)
    if (!project?.enabled) throw new Rejection('wiki-project-disabled', '该项目尚未开启 Wiki')
    const cfg = this.effectiveConfig(project)
    const tainted = this.isUnconfirmedConversation(conversation)
    const reverse = this.store.reverseIndex(scope.repoKey)
    const root = path.resolve(scope.projectPath)
    const normalizedFiles = [...new Set(params.relatedFiles.map((raw) => {
      const direct = normalizeWikiRelPath(raw)
      if (direct) return direct
      if (!path.isAbsolute(raw)) return null
      return normalizeWikiRelPath(path.relative(root, path.resolve(raw)))
    }).filter((item): item is string => item !== null))]
    let targetPageId: WikiPageId
    if (params.targetPageId) {
      targetPageId = params.targetPageId
    } else {
      const resolved = resolveTargetWikiPage(normalizedFiles, reverse)
      if (resolved.action === 'ambiguous') {
        throw new Rejection(
          'wiki-validation-failed',
          `关联文件跨越多个模块（${resolved.modules.join('、')}），请明确指定目标页面或按单模块拆分提交`
        )
      }
      targetPageId = resolved.action === 'update' ? resolved.pageId : resolved.suggestedPageId
    }

    this.lastProposedAt.set(params.conversationId, this.now())
    // Enqueue asynchronously so MCP wiki_propose returns immediately instead of blocking the agent
    // turn for up to 120s and tripping client MCP tool timeouts.
    void this.maintainer.enqueue({
      repoKey: scope.repoKey,
      projectPath: scope.projectPath,
      targetPageId,
      files: normalizedFiles.length > 0 ? normalizedFiles : params.relatedFiles,
      origin: 'conversation',
      sourceConversationId: params.conversationId,
      tainted,
      contextNote: [params.summaryOfChanges, params.notes ?? ''].filter(Boolean).join('\n\n'),
      density: cfg.density,
      // Agent-initiated proposals always wait for review when tainted/unattended or draft mode.
      writePolicy: tainted ? 'draft' : cfg.writePolicy,
      ...(cfg.hasExplicitAutomationMode ? { automationMode: tainted ? 'review' : cfg.automationMode } : {}),
      modelChoice: cfg.modelChoice,
      maxPages: cfg.maxPages
    }).catch((error) => {
      console.warn('[antumi-core] wiki_propose background maintenance failed', {
        repoKey: scope.repoKey,
        targetPageId,
        error: error instanceof Error ? error.message : String(error)
      })
    })
    return { queued: true, targetPageId, draftId: null }
  }

  // Triggered asynchronously on settled non-resumed turns (`state === 'completed'`). Buffers touched
  // source modules in a per-repo quiet window (default 5 min) and flushes in batches subject to
  // 30-min per-page cooldown, daily auto limit, and 5-failure auto-pause circuit breaker.
  async onTurnDone(conversation: Conversation): Promise<{ triggered: number; queued?: number }> {
    const readWikiIds = this.readPagesInTurn.get(conversation.id)
    this.readPagesInTurn.delete(conversation.id)
    if (!this.enabled) return { triggered: 0 }
    const pendingObs = this.pendingObservations.get(conversation.id)
    if (pendingObs && pendingObs.size > 0) {
      await Promise.all([...pendingObs])
    }
    this.tracker.flushNow()
    const activity = this.tracker.takeTurnActivity(conversation.id)
    if (!activity) return { triggered: 0 }

    const proposedAt = this.lastProposedAt.get(conversation.id)
    if (proposedAt !== undefined && this.now() - proposedAt < 120_000) {
      return { triggered: 0 }
    }

    const scope = await this.scopeForConversation(conversation)
    if (!this.enabled) return { triggered: 0 }
    if (scope.access !== 'propose' || !scope.repoKey || !scope.projectPath) return { triggered: 0 }
    if (scope.repoKey !== activity.repoKey) return { triggered: 0 }

    const project = this.store.getProject(scope.repoKey)
    if (!project?.enabled) return { triggered: 0 }
    if (project.autoPausedReason) return { triggered: 0 }
    const cfg = this.effectiveConfig(project)
    if (cfg.automationMode === 'manual' || cfg.autoMaintain === 'off') return { triggered: 0 }

    const editedCode = activity.edited.filter((rel) => isNonTestCodeSourceFile(rel))
    const readCode = activity.read.filter((rel) => isNonTestCodeSourceFile(rel))
    const targets: Array<{ moduleDir: string; files: string[]; origin: 'conversation' | 'heat' | 'git-diff'; targetPageId?: WikiPageId }> = []
    if (editedCode.length > 0) {
      const grouped = new Map<string, string[]>()
      for (const rel of editedCode) {
        const dir = moduleDirOf(rel)
        const list = grouped.get(dir) ?? []
        list.push(rel)
        grouped.set(dir, list)
      }
      const ranked = [...grouped.entries()]
        .filter(([, files]) => files.length >= cfg.autoThresholds.minEditedFiles)
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 2)
      for (const [moduleDir, files] of ranked) {
        targets.push({ moduleDir, files, origin: 'conversation' })
      }
    }
    if (targets.length === 0 && cfg.autoMaintain === 'on-activity' && readCode.length > 0) {
      const grouped = new Map<string, string[]>()
      for (const rel of readCode) {
        const dir = moduleDirOf(rel)
        const list = grouped.get(dir) ?? []
        list.push(rel)
        grouped.set(dir, list)
      }
      const pages = this.store.listPages(scope.repoKey)
      const populated = new Set<WikiPageId>(pages.filter((p) => p.status !== 'empty' && p.status !== 'archived').map((p) => p.pageId))
      const reverse = this.store.reverseIndex(scope.repoKey)
      const heatDirs = new Set(
        buildHeatCandidates(this.store.listFileHits(scope.repoKey), reverse, populated, {
          minReadSessions: cfg.autoThresholds.minReadSessions,
          minHeatScore: cfg.autoThresholds.minHeatScore
        }).map((c) => c.moduleDir)
      )
      const ranked = [...grouped.entries()]
        .filter(([moduleDir, files]) => {
          const resolved = resolveTargetWikiPage(files, reverse, moduleDir)
          if (resolved.action === 'ambiguous') return false
          const pageId = resolved.action === 'update' ? resolved.pageId : resolved.suggestedPageId
          if (populated.has(pageId)) return false
          return files.length >= cfg.autoThresholds.minReadFilesPerTurn || heatDirs.has(moduleDir)
        })
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 1)
      for (const [moduleDir, files] of ranked) {
        targets.push({ moduleDir, files, origin: 'heat' })
      }
    }
    // Read-triggered lazy refresh: when a pure Q&A/investigation turn read a stale or incomplete Wiki page
    // AND verified real source files in that page's scope, queue 1 low-cost refresh into the same quiet bucket
    // (automatically deduped with wiki_note/edits; unread cold pages and minor-drift pages stay 0-token).
    if (readWikiIds && readWikiIds.size > 0 && readCode.length > 0) {
      const readPages = [...readWikiIds]
        .map((id) => this.store.getPage(scope.repoKey!, id))
        .filter((page): page is WikiPageMeta => page !== null && isPopulatedWikiPage(page) && page.pageId !== WIKI_OVERVIEW_PAGE_ID && !page.pageId.startsWith('decisions/'))
      if (readPages.length > 0) {
        const { entries: hydratedRead } = await this.hydrateEntries(scope.repoKey, scope.projectPath, readPages)
        const readSet = new Set(readCode)
        const existingTargetDirs = new Set(targets.map((t) => t.moduleDir))
        for (const entry of hydratedRead) {
          if (entry.freshness !== 'stale' && entry.freshness !== 'incomplete') continue
          const tracked = [...entry.sources, ...entry.unverifiedSources].filter((src) => isNonTestCodeSourceFile(src))
          const ownedDirs = new Set(tracked.map((src) => moduleDirOf(src)))
          const matchedRead = readCode.filter((rel) => readSet.has(rel) && (tracked.includes(rel) || ownedDirs.has(moduleDirOf(rel))))
          if (matchedRead.length === 0) continue
          const bucketDir = entry.category === 'modules' && tracked.length > 0 ? moduleDirOf(tracked[0]!) : entry.pageId
          if (existingTargetDirs.has(bucketDir)) continue
          targets.push({
            moduleDir: bucketDir,
            files: [...new Set([...tracked, ...matchedRead])],
            origin: 'git-diff',
            targetPageId: entry.pageId
          })
          break
        }
      }
    }

    if (targets.length === 0) return { triggered: 0 }

    const tainted = this.isUnconfirmedConversation(conversation)
    const ts = this.now()
    let bucket = this.quietBuckets.get(scope.repoKey)
    if (!bucket) {
      bucket = { projectPath: scope.projectPath, modules: new Map(), scheduledAt: null, timer: null }
      this.quietBuckets.set(scope.repoKey, bucket)
    }
    for (const target of targets) {
      const prev = bucket.modules.get(target.moduleDir)
      if (prev) {
        for (const file of target.files) prev.files.add(file)
        if (target.origin === 'conversation') prev.origin = 'conversation'
        if (target.targetPageId && !prev.targetPageId) prev.targetPageId = target.targetPageId
        prev.conversationId = conversation.id
        prev.conversationTitle = conversation.title
        prev.tainted = prev.tainted || tainted
        prev.updatedAt = ts
      } else {
        bucket.modules.set(target.moduleDir, {
          moduleDir: target.moduleDir,
          files: new Set(target.files),
          origin: target.origin,
          conversationId: conversation.id,
          conversationTitle: conversation.title,
          tainted,
          updatedAt: ts,
          ...(target.targetPageId ? { targetPageId: target.targetPageId } : {})
        })
      }
    }

    if (this.quietDebounceMs <= 0) {
      return this.runQuietBatch(scope.repoKey)
    }

    if (bucket.timer) clearTimeout(bucket.timer)
    bucket.scheduledAt = ts + this.quietDebounceMs
    const repoKey = scope.repoKey
    bucket.timer = setTimeout(() => {
      void this.runQuietBatch(repoKey).catch((error) => {
        console.warn('[antumi-core] wiki quiet batch flush failed', {
          repoKey,
          error: error instanceof Error ? error.message : String(error)
        })
      })
    }, this.quietDebounceMs)
    bucket.timer.unref()
    this.deps.changed(repoKey)
    return { triggered: 0, queued: bucket.modules.size }
  }

  async flushQuietQueue(projectPath?: string): Promise<{ triggered: number }> {
    if (!this.enabled) return { triggered: 0 }
    if (projectPath) {
      const { repoKey } = await this.canonicalRepo(projectPath)
      return this.runQuietBatch(repoKey)
    }
    let total = 0
    for (const repoKey of [...this.quietBuckets.keys()]) {
      const res = await this.runQuietBatch(repoKey)
      total += res.triggered
    }
    return { triggered: total }
  }

  async flushConversationOnHandoff(conversation: Conversation): Promise<{ triggered: number }> {
    if (!this.enabled) return { triggered: 0 }
    const primary = conversation.projectGroupPath ?? conversation.projectPaths[0]
    if (!primary) return { triggered: 0 }
    const { repoKey } = await this.canonicalRepo(primary)
    if (!this.quietBuckets.has(repoKey)) return { triggered: 0 }
    return this.runQuietBatch(repoKey)
  }

  private async runQuietBatch(repoKey: string): Promise<{ triggered: number }> {
    const bucket = this.quietBuckets.get(repoKey)
    if (!bucket) return { triggered: 0 }
    if (bucket.timer) {
      clearTimeout(bucket.timer)
      bucket.timer = null
    }
    bucket.scheduledAt = null
    const allSorted = [...bucket.modules.values()].sort((a, b) => b.files.size - a.files.size || b.updatedAt - a.updatedAt)
    const entries = allSorted.slice(0, 2)
    for (const picked of entries) bucket.modules.delete(picked.moduleDir)
    const projectPath = bucket.projectPath
    if (bucket.modules.size === 0) {
      this.quietBuckets.delete(repoKey)
    } else if (this.enabled && this.quietDebounceMs > 0) {
      // Keep remaining (>2) queued modules instead of silently dropping them, and reschedule a follow-up batch.
      bucket.scheduledAt = this.now() + this.quietDebounceMs
      bucket.timer = setTimeout(() => {
        void this.runQuietBatch(repoKey).catch((error) => {
          console.warn('[antumi-core] wiki quiet batch follow-up failed', {
            repoKey,
            error: error instanceof Error ? error.message : String(error)
          })
        })
      }, this.quietDebounceMs)
      bucket.timer.unref()
    }

    if (!this.enabled || entries.length === 0) return { triggered: 0 }
    const project = this.store.getProject(repoKey)
    if (!project?.enabled || project.autoPausedReason) return { triggered: 0 }
    const cfg = this.effectiveConfig(project)
    if (cfg.automationMode === 'manual' || cfg.autoMaintain === 'off') return { triggered: 0 }

    this.store.pruneExpiredPendingNotes(repoKey)
    const reverse = this.store.reverseIndex(repoKey)
    const pendingPages = new Set(this.store.listDrafts(repoKey, 'pending').map((d) => d.targetPageId))
    const allNotes = this.store.listPendingNotes(repoKey)
    let triggered = 0

    for (const entry of entries) {
      if (!this.enabled) break
      const freshProj = this.store.getProject(repoKey)
      if (!freshProj?.enabled || freshProj.autoPausedReason) break
      if (cfg.dailyAutoLimit > 0 && this.store.dailyAutoRuns(repoKey) >= cfg.dailyAutoLimit) break
      const files = [...entry.files]
      const resolved = entry.targetPageId
        ? { action: 'update' as const, pageId: entry.targetPageId }
        : resolveTargetWikiPage(files, reverse, entry.moduleDir)
      if (resolved.action === 'ambiguous') continue
      const targetPageId = resolved.action === 'update' ? resolved.pageId : resolved.suggestedPageId

      // 30-minute per-page cooldown prevents repeated background churn on the same module.
      const cooldownKey = `${repoKey}\0${targetPageId}`
      const lastAt = this.lastAutoPageAt.get(cooldownKey)
      if (this.pageCooldownMs > 0 && lastAt !== undefined && this.now() - lastAt < this.pageCooldownMs) continue

      const existing = this.store.getPage(repoKey, targetPageId)
      const isPopulated = existing !== null && existing.status !== 'empty' && existing.status !== 'archived'
      const willDraft = entry.tainted || (cfg.hasExplicitAutomationMode
        ? cfg.automationMode !== 'auto'
        : (cfg.writePolicy === 'draft' || !isPopulated))
      if (willDraft && pendingPages.has(targetPageId)) continue

      const matchingNotes = allNotes.filter((n) => n.targetPageId === targetPageId || n.evidenceFiles.some((f) => entry.files.has(f)))
      // Lazy anti-churn guard: inspect working-tree diff (baseCommit -> working tree) across full page sources + edited files.
      // Never skip when untracked new files exist or git diff fails, and skip minor non-structural edits (<80 lines in <=3 files) on unread pages.
      if (existing && isPopulated && matchingNotes.length === 0 && existing.readCount === 0 && existing.lastVerifiedCommit) {
        const existingSet = new Set(existing.sources)
        const hasNewFile = files.some((f) => !existingSet.has(f))
        if (!hasNewFile) {
          const checkFiles = [...new Set([...existing.sources, ...files])].filter((f) => !isTestSourceFile(f))
          const numstat = await this.gitDiffNumstat(projectPath, existing.lastVerifiedCommit, checkFiles, true)
          if (numstat !== null) {
            const totalLines = numstat.reduce((sum, each) => sum + each.added + each.deleted, 0)
            if (totalLines < 80 && numstat.length <= 3) {
              const structural = numstat.length === 0
                ? false
                : await this.gitHasStructuralDiff(projectPath, existing.lastVerifiedCommit, checkFiles, true)
              if (structural === false) {
                await this.store.appendLog(repoKey, 'skip-minor-unread', `${targetPageId}（非结构性小改 ${totalLines} 行且未读，免刷新省 Token）`).catch(() => {})
                continue
              }
            }
          }
        }
      }
      const mergedTainted = entry.tainted || matchingNotes.some((n) => n.tainted)
      const summary = this.deps.conversationSummaryFor?.(entry.conversationId)
      const noteText = matchingNotes.length > 0
        ? `待融合线索：\n${matchingNotes.map((n) => `- ${n.fact}`).join('\n')}`
        : ''
      const baseContext = summary
        ? `来自会话「${summary.title}」的自动整理：\n${summary.text.slice(0, 2_400)}`
        : `来自会话「${entry.conversationTitle}」的改动自动整理。`
      const contextNote = [baseContext, noteText].filter(Boolean).join('\n\n')

      try {
        const out = await this.maintainer.enqueue({
          repoKey,
          projectPath,
          targetPageId,
          files,
          origin: entry.origin,
          sourceConversationId: entry.conversationId,
          tainted: mergedTainted,
          titleHint: existing?.title ?? entry.moduleDir,
          contextNote,
          density: cfg.density,
          writePolicy: mergedTainted ? 'draft' : cfg.writePolicy,
          ...(cfg.hasExplicitAutomationMode ? { automationMode: mergedTainted ? 'review' : cfg.automationMode } : {}),
          modelChoice: cfg.modelChoice,
          maxPages: cfg.maxPages,
          skipIfPendingDraft: true
        })
        const consumedRun = Boolean(out.draft || out.autoCommitted || out.skippedReason === 'no-change' || out.skippedReason === 'dismissed')
        if (consumedRun) {
          this.lastAutoPageAt.set(cooldownKey, this.now())
          this.store.incrementDailyAutoRun(repoKey)
          if (matchingNotes.length > 0) {
            this.store.clearPendingNotes(repoKey, matchingNotes.map((n) => n.id))
          }
        }
        if (out.draft || out.autoCommitted) {
          if (willDraft) pendingPages.add(targetPageId)
          triggered++
        }
      } catch (error) {
        console.warn('[antumi-core] wiki auto-maintain enqueue failed', {
          repoKey,
          targetPageId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    return { triggered }
  }

  async refresh(params: {
    projectPath: string
    pageId?: WikiPageId
    draftId?: string
    condense?: boolean
    currentMarkdown?: string
    moduleDir?: string
    files?: readonly string[]
  }): Promise<{ draftIds: string[]; updatedPageIds: WikiPageId[] }> {
    const { repoKey, projectPath, project } = await this.resolveTargetRepo({ projectPath: params.projectPath })
    const cfg = this.effectiveConfig(project)
    const draftIds: string[] = []
    const updatedPageIds: WikiPageId[] = []

    if (params.draftId) {
      const draft = this.store.getDraft(params.draftId)
      if (!draft || draft.repoKey !== repoKey) throw new Rejection('wiki-draft-not-found', '找不到该 Wiki 草稿')
      if (draft.status !== 'pending') throw new Rejection('wiki-draft-settled', '该草稿已处理')
      const out = await this.maintainer.enqueue({
        repoKey,
        projectPath,
        targetPageId: draft.targetPageId,
        files: draft.sources,
        origin: 'manual',
        sourceConversationId: draft.sourceConversationId,
        tainted: draft.tainted,
        titleHint: draft.title,
        density: draft.density,
        writePolicy: 'draft',
        modelChoice: cfg.modelChoice,
        maxPages: cfg.maxPages,
        condense: params.condense ?? true,
        replaceDraftId: draft.id,
        overrideBody: params.currentMarkdown ?? draft.proposedMarkdown
      })
      if (out.draft) draftIds.push(out.draft.id)
      return { draftIds, updatedPageIds }
    }

    if (params.pageId) {
      if (params.pageId === WIKI_OVERVIEW_PAGE_ID && !params.condense) {
        const head = await this.gitHead(projectPath)
        const maxModules = Math.max(1, cfg.maxPages - 1)
        const { modules, allFiles } = await scanRepositoryTopology(projectPath, maxModules)
        const overview = await buildZeroTokenOverview(projectPath, modules, allFiles)
        await this.store.savePage({
          repoKey,
          pageId: overview.pageId,
          section: 'overview',
          parentId: null,
          scopePaths: [],
          whenToRead: '首次进入项目、查目录结构、技术栈或构建测试命令时先读',
          title: overview.title,
          summary: overview.summary,
          sources: [],
          lastVerifiedCommit: head,
          density: 'compact',
          status: 'fresh',
          body: overview.body,
          logAction: 'refresh-overview(0-token)'
        })
        this.deps.changed(repoKey)
        updatedPageIds.push(WIKI_OVERVIEW_PAGE_ID)
        return { draftIds, updatedPageIds }
      }
      const existing = this.store.getPage(repoKey, params.pageId)
      const matchingNotes = this.store.listPendingNotes(repoKey).filter((n) => n.targetPageId === params.pageId)
      const noteFiles = matchingNotes.flatMap((n) => n.evidenceFiles)
      const files = [...new Set([...(params.files ?? []), ...noteFiles, ...(existing?.sources ?? [])])]
      const contextNote = matchingNotes.length > 0
        ? `待融合线索：\n${matchingNotes.map((n) => `- ${n.fact}`).join('\n')}`
        : undefined
      const notesTainted = matchingNotes.some((n) => n.tainted)
      const out = await this.maintainer.enqueue({
        repoKey,
        projectPath,
        targetPageId: params.pageId,
        files,
        origin: 'manual',
        sourceConversationId: matchingNotes[0]?.sourceConversationId ?? null,
        tainted: notesTainted,
        titleHint: existing?.title,
        ...(contextNote ? { contextNote } : {}),
        // Condensing a published page preserves its own density and always routes through draft review.
        density: params.condense ? (existing?.density ?? cfg.density) : cfg.density,
        writePolicy: params.condense || notesTainted ? 'draft' : cfg.writePolicy,
        ...(!params.condense && cfg.hasExplicitAutomationMode ? { automationMode: notesTainted ? 'review' : cfg.automationMode } : {}),
        modelChoice: cfg.modelChoice,
        maxPages: cfg.maxPages,
        condense: params.condense,
        overrideBody: params.currentMarkdown
      })
      if ((out.draft || out.autoCommitted || out.skippedReason === 'no-change' || out.skippedReason === 'dismissed') && matchingNotes.length > 0) {
        this.store.clearPendingNotes(repoKey, matchingNotes.map((n) => n.id))
      }
      if (out.draft) draftIds.push(out.draft.id)
      if (out.autoCommitted) updatedPageIds.push(out.targetPageId)
      return { draftIds, updatedPageIds }
    }

    if (params.moduleDir || (params.files && params.files.length > 0)) {
      const targetFiles = params.files ?? []
      const reverse = this.store.reverseIndex(repoKey)
      const resolved = resolveTargetWikiPage(targetFiles, reverse, params.moduleDir ?? 'root')
      let targetPageId: WikiPageId
      if (resolved.action === 'ambiguous') {
        if (!params.moduleDir) {
          throw new Rejection('wiki-validation-failed', `所选文件跨越多个模块（${resolved.modules.join('、')}），请指定目标页面或模块目录`)
        }
        targetPageId = deriveModulePageId(params.moduleDir)
      } else {
        targetPageId = resolved.action === 'update' ? resolved.pageId : resolved.suggestedPageId
      }
      const out = await this.maintainer.enqueue({
        repoKey,
        projectPath,
        targetPageId,
        files: targetFiles,
        origin: 'heat',
        sourceConversationId: null,
        tainted: false,
        titleHint: params.moduleDir,
        density: cfg.density,
        writePolicy: cfg.writePolicy,
        ...(cfg.hasExplicitAutomationMode ? { automationMode: cfg.automationMode } : {}),
        modelChoice: cfg.modelChoice,
        maxPages: cfg.maxPages
      })
      if (out.draft) draftIds.push(out.draft.id)
      if (out.autoCommitted) updatedPageIds.push(out.targetPageId)
      return { draftIds, updatedPageIds }
    }

    // Refresh stale and incomplete pages in this project (prioritizing stale over incomplete, capped at 5).
    const head = await this.gitHead(projectPath)
    await this.syncSkeleton(repoKey, projectPath, { headCommit: head })
    const { entries } = await this.hydrateEntries(repoKey, projectPath, this.store.listPages(repoKey), head)
    const needsRefresh = entries
      .filter((entry) => entry.freshness === 'stale' || entry.freshness === 'incomplete' || entry.status === 'stale')
      .sort((a, b) => (a.freshness === 'stale' ? 0 : 1) - (b.freshness === 'stale' ? 0 : 1))
      .slice(0, 5)
    for (const entry of needsRefresh) {
      const out = await this.maintainer.enqueue({
        repoKey,
        projectPath,
        targetPageId: entry.pageId,
        files: entry.sources,
        origin: 'git-diff',
        sourceConversationId: null,
        tainted: false,
        titleHint: entry.title,
        density: cfg.density,
        writePolicy: cfg.writePolicy,
        ...(cfg.hasExplicitAutomationMode ? { automationMode: cfg.automationMode } : {}),
        modelChoice: cfg.modelChoice,
        maxPages: cfg.maxPages
      })
      if (out.draft) draftIds.push(out.draft.id)
      if (out.autoCommitted) updatedPageIds.push(out.targetPageId)
    }
    return { draftIds, updatedPageIds }
  }

  async captureConversation(params: {
    projectPath: string
    conversationId?: string
    discussionId?: string
    title?: string
  }): Promise<{ draftId: string | null; targetPageId: WikiPageId }> {
    const { repoKey, projectPath, project } = await this.resolveTargetRepo({ projectPath: params.projectPath })
    const cfg = this.effectiveConfig(project)
    if (params.discussionId) {
      const disc = this.deps.discussionSummaryFor?.(params.discussionId)
      if (!disc) throw new Rejection('discussion-not-found', '找不到对应的群聊结论')
      const targetPageId = deriveDecisionPageId(params.title ?? disc.title, `discussion-${params.discussionId.slice(0, 8)}`)
      const out = await this.maintainer.enqueue({
        repoKey,
        projectPath,
        targetPageId,
        files: [],
        origin: 'discussion',
        sourceConversationId: null,
        tainted: false,
        titleHint: params.title ?? disc.title,
        contextNote: disc.text,
        density: cfg.density,
        writePolicy: 'draft',
        modelChoice: cfg.modelChoice,
        maxPages: cfg.maxPages
      })
      return { draftId: out.draft?.id ?? null, targetPageId: out.targetPageId }
    }
    if (params.conversationId) {
      const summary = this.deps.conversationSummaryFor?.(params.conversationId)
      if (!summary) throw new Rejection('conversation-not-found', '找不到对应的会话记录')
      const conv = this.deps.conversationFor?.(params.conversationId) ?? null
      const tainted = conv
        ? this.isUnconfirmedConversation(conv)
        : Boolean(this.deps.isConversationUnconfirmed?.(params.conversationId) || this.deps.isConversationTainted?.(params.conversationId))
      const root = path.resolve(projectPath)
      const repoFiles: string[] = []
      for (const raw of summary.files) {
        const rel = normalizeWikiRelPath(raw) ?? (path.isAbsolute(raw) ? normalizeWikiRelPath(path.relative(root, path.resolve(raw))) : null)
        if (!rel) continue
        const info = await stat(path.resolve(root, rel)).catch(() => null)
        if (info?.isFile() && !repoFiles.includes(rel)) repoFiles.push(rel)
      }
      // Pure discussion conversations without edited files capture as an ADR decision page.
      const fallbackDecisionId = repoFiles.length === 0
        ? deriveDecisionPageId(params.title ?? summary.title, `conversation-${params.conversationId.slice(0, 8)}`)
        : undefined
      const out = await this.maintainer.enqueue({
        repoKey,
        projectPath,
        ...(fallbackDecisionId ? { targetPageId: fallbackDecisionId } : {}),
        files: repoFiles,
        origin: 'conversation',
        sourceConversationId: params.conversationId,
        tainted,
        titleHint: params.title ?? summary.title,
        contextNote: summary.text,
        density: cfg.density,
        writePolicy: 'draft',
        modelChoice: cfg.modelChoice,
        maxPages: cfg.maxPages
      })
      return { draftId: out.draft?.id ?? null, targetPageId: out.targetPageId }
    }
    throw new Rejection('invalid-params', '请指定 conversationId 或 discussionId')
  }

  async listDrafts(params: { projectPath?: string; status?: 'pending' | 'accepted' | 'rejected' }): Promise<WikiDraft[]> {
    if (!this.enabled) return []
    const repoKey = params.projectPath ? (await this.canonicalRepo(params.projectPath)).repoKey : undefined
    return this.store.listDrafts(repoKey, params.status)
  }

  async acceptDraft(params: {
    draftId: string
    editedMarkdown?: string
    editedTitle?: string
    editedSummary?: string
  }): Promise<WikiReadResult> {
    this.requireEnabled()
    const draft = this.store.getDraft(params.draftId)
    if (!draft) throw new Rejection('wiki-draft-not-found', '找不到该 Wiki 草稿')
    if (draft.status !== 'pending') throw new Rejection('wiki-draft-settled', '该草稿已处理')
    const project = this.store.getProject(draft.repoKey)
    if (!project?.enabled) throw new Rejection('wiki-project-disabled', '该项目尚未开启 Wiki')
    const cfg = this.effectiveConfig(project)
    this.assertPageQuotaForPopulated(draft.repoKey, draft.targetPageId, cfg.maxPages)
    const markdown = params.editedMarkdown ?? draft.proposedMarkdown
    if (!markdown.trim()) {
      throw new Rejection('wiki-validation-failed', '草稿正文不能为空')
    }
    const title = params.editedTitle ?? draft.title
    const summary = params.editedSummary ?? draft.summary
    if (redact(`${title}\n${summary}\n${markdown}`).redacted) {
      throw new Rejection('wiki-secret-detected', '草稿标题、摘要或正文包含疑似密钥或令牌，禁止入库')
    }
    const head = await this.gitHead(draft.projectPath)
    const userEditedBody = params.editedMarkdown !== undefined && params.editedMarkdown.trim() !== draft.proposedMarkdown.trim()

    // Merge newly synced sources from the existing page so accepting an older draft never drops them.
    const existing = this.store.getPage(draft.repoKey, draft.targetPageId)
    const root = path.resolve(draft.projectPath)
    const mergedSources: string[] = [...draft.sources]
    const extraSynced: string[] = []
    if (existing) {
      for (const src of existing.sources) {
        if (mergedSources.includes(src) || mergedSources.length >= WIKI_MAX_SOURCES_PER_PAGE) continue
        const info = await stat(path.resolve(root, src)).catch(() => null)
        if (info?.isFile()) {
          mergedSources.push(src)
          if (!userEditedBody) extraSynced.push(src)
        }
      }
    }

    // Keep draft.baseCommit when accepting an unedited draft so newer commits after draft creation
    // still surface truthfully as stale rather than being stamped fresh against a newer HEAD.
    const verifiedCommit = userEditedBody ? (head ?? draft.baseCommit) : (draft.baseCommit ?? head)
    await this.store.savePage({
      repoKey: draft.repoKey,
      pageId: draft.targetPageId,
      title,
      summary,
      sources: mergedSources,
      lastVerifiedCommit: verifiedCommit,
      density: draft.density,
      ...(draft.topicKind ? { topicKind: draft.topicKind } : {}),
      status: extraSynced.length > 0 ? 'stale' : 'fresh',
      body: markdown,
      logAction: `accept-draft(${draft.origin})`
    })
    if (extraSynced.length > 0) {
      this.store.setUnverifiedSources(draft.repoKey, draft.targetPageId, extraSynced)
    }
    this.store.clearPageRevisions(draft.repoKey, draft.targetPageId)
    this.store.setDraftStatus(draft.id, 'accepted')
    this.deps.draftsChanged(draft.repoKey)
    this.deps.changed(draft.repoKey)
    return this.readPage({ projectPath: draft.projectPath, pageId: draft.targetPageId, includeIllustration: true, recordRead: false })
  }

  rejectDraft(draftId: string): void {
    this.requireEnabled()
    const draft = this.store.getDraft(draftId)
    if (!draft) return
    if (this.store.setDraftStatus(draftId, 'rejected')) {
      this.store.recordDismissedDraft(draft.repoKey, draft.targetPageId, draft.summary)
      this.deps.draftsChanged(draft.repoKey)
    }
  }

  async lint(projectPath: string): Promise<WikiLintReport> {
    const { repoKey, projectPath: canonical } = await this.resolveTargetRepo({ projectPath })
    const head = await this.gitHead(canonical)
    const synced = await this.syncSkeleton(repoKey, canonical, { force: true, headCommit: head })
    const pages = this.store.listPages(repoKey)
    const { entries } = await this.hydrateEntries(repoKey, canonical, pages, head)
    await this.syncMapWithEntries(repoKey, entries)
    const issues: WikiLintIssue[] = []
    const root = path.resolve(canonical)
    for (const entry of entries) {
      if (entry.status === 'empty' || entry.status === 'archived') continue
      if (entry.freshness === 'stale' || entry.status === 'stale') {
        const parts: string[] = []
        if (entry.deletedSources.length > 0) parts.push(`已删除源码：${entry.deletedSources.slice(0, 5).join('、')}`)
        if (entry.changedSources.length > 0) parts.push(`关联源码有结构变动：${entry.changedSources.slice(0, 5).join('、')}`)
        if (entry.unverifiedSources.length > 0) parts.push(`另新增文件：${entry.unverifiedSources.slice(0, 5).join('、')}`)
        issues.push({
          pageId: entry.pageId,
          kind: 'stale',
          detail: parts.length > 0 ? parts.join('；') : '关联源码版本已变化，建议刷新核对本页'
        })
      } else if (entry.freshness === 'incomplete' && entry.unverifiedSources.length > 0) {
        issues.push({
          pageId: entry.pageId,
          kind: 'stale',
          detail: `待补充：关联目录新增源码文件（${entry.unverifiedSources.slice(0, 5).join('、')}），已有内容仍准确，建议增量补充`
        })
      }
      if (entry.sources.length > 0) {
        const missing: string[] = []
        for (const src of entry.sources) {
          const info = await stat(path.resolve(root, src)).catch(() => null)
          if (!info?.isFile()) missing.push(src)
        }
        if (missing.length === entry.sources.length) {
          issues.push({ pageId: entry.pageId, kind: 'all-sources-missing', detail: '关联源码文件已全部不存在，建议归档或删除' })
        } else if (missing.length > 0) {
          issues.push({ pageId: entry.pageId, kind: 'missing-source', detail: `以下关联源码已不存在：${missing.join('、')}` })
        }
      }
      const limit = wikiTargetCharsFor(entry.density, entry.pageId)
      if (entry.charCount > limit) {
        issues.push({ pageId: entry.pageId, kind: 'over-limit', detail: `篇幅偏长：当前 ${entry.charCount} 字，超过 ${entry.density} 档建议篇幅 ${limit} 字（可使用 AI 精简优化）` })
      }
      if (entry.pageId !== WIKI_OVERVIEW_PAGE_ID) {
        const body = await this.store.readPageBody(repoKey, entry.pageId)
        if (body !== null) {
          const factual = parseWikiSections(body).sections.filter((each) => !isWikiIllustrationSection(each) && each.content.trim().length > 0)
          if (factual.length < 2) {
            issues.push({ pageId: entry.pageId, kind: 'missing-section', detail: '文档结构不完整，至少需要 2 个非空二级章节（## 标题）' })
          }
        }
      }
    }
    const syncSuffix = synced.addedPages > 0 || synced.addedFiles > 0
      ? `；0 Token 补扫新增 ${synced.addedPages} 个待整理模块、补充 ${synced.addedFiles} 个源码文件`
      : ''
    await this.store.appendLog(repoKey, 'lint', `检查 ${entries.length} 页，发现 ${issues.length} 个问题${syncSuffix}`)
    return {
      repoKey,
      checkedPages: entries.length,
      issues,
      addedPages: synced.addedPages,
      addedFiles: synced.addedFiles,
      checkedAt: this.now()
    }
  }

  async stats(projectPath: string): Promise<WikiStats> {
    const { repoKey, projectPath: canonical } = await this.resolveTargetRepo({ projectPath })
    this.tracker.flushNow()
    const pages = this.store.listPages(repoKey)
    const { entries } = await this.hydrateEntries(repoKey, canonical, pages)
    await this.syncMapWithEntries(repoKey, entries)
    const tel = this.store.telemetrySummary(repoKey)
    const populatedSet = new Set(entries.filter((each) => each.status !== 'empty' && each.status !== 'archived').map((each) => each.pageId))
    const thresholds = this.store.globalSettings().autoThresholds
    const heatCandidates = buildHeatCandidates(this.store.listFileHits(repoKey), this.store.reverseIndex(repoKey), populatedSet, {
      minReadSessions: thresholds.minReadSessions,
      minHeatScore: thresholds.minHeatScore
    })
    return {
      repoKey,
      totalPages: entries.length,
      populatedPages: populatedSet.size,
      stalePages: entries.filter((each) => each.status === 'stale').length,
      pendingDrafts: tel.pendingDrafts,
      acceptedDrafts: tel.acceptedDrafts,
      rejectedDrafts: tel.rejectedDrafts,
      totalReads: tel.totalReads,
      fileReads: tel.fileReads,
      hintsShown: tel.hintsShown,
      hintsFollowed: tel.hintsFollowed,
      staleReads: tel.staleReads,
      sessionsWithReads: tel.sessionsWithReads,
      heatCandidates
    }
  }

  async pendingQueue(projectPath: string): Promise<WikiPendingQueueItem[]> {
    const { repoKey } = await this.resolveTargetRepo({ projectPath })
    this.store.pruneExpiredPendingNotes(repoKey)
    const reverse = this.store.reverseIndex(repoKey)
    const notes = this.store.listPendingNotes(repoKey)
    const bucket = this.quietBuckets.get(repoKey)
    const items = new Map<string, WikiPendingQueueItem>()

    if (bucket) {
      for (const entry of bucket.modules.values()) {
        const files = [...entry.files]
        const resolved = entry.targetPageId
          ? { action: 'update' as const, pageId: entry.targetPageId }
          : resolveTargetWikiPage(files, reverse, entry.moduleDir)
        const targetPageId = resolved.action === 'update'
          ? resolved.pageId
          : resolved.action === 'create'
          ? resolved.suggestedPageId
          : null
        const key = targetPageId ?? `dir:${entry.moduleDir}`
        items.set(key, {
          repoKey,
          targetPageId,
          moduleDir: entry.moduleDir,
          files,
          noteCount: 0,
          notes: [],
          scheduledAt: bucket.scheduledAt,
          updatedAt: entry.updatedAt
        })
      }
    }

    for (const note of notes) {
      const key = note.targetPageId ?? `note:${note.kind}`
      const existing = items.get(key)
      if (existing) {
        existing.notes.push(note)
        existing.noteCount = existing.notes.length
        for (const f of note.evidenceFiles) {
          if (!existing.files.includes(f)) existing.files.push(f)
        }
        existing.updatedAt = Math.max(existing.updatedAt, note.createdAt)
      } else {
        items.set(key, {
          repoKey,
          targetPageId: note.targetPageId,
          moduleDir: null,
          files: [...note.evidenceFiles],
          noteCount: 1,
          notes: [note],
          scheduledAt: bucket?.scheduledAt ?? null,
          updatedAt: note.createdAt
        })
      }
    }

    return [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async dismissPending(params: { projectPath: string; targetPageId?: WikiPageId; moduleDir?: string }): Promise<void> {
    const { repoKey } = await this.resolveTargetRepo({ projectPath: params.projectPath })
    const bucket = this.quietBuckets.get(repoKey)
    if (bucket) {
      if (!params.targetPageId && !params.moduleDir) {
        this.clearQuietBucket(repoKey)
      } else {
        const reverse = this.store.reverseIndex(repoKey)
        for (const [dir, entry] of [...bucket.modules.entries()]) {
          if (params.moduleDir && dir === params.moduleDir) {
            bucket.modules.delete(dir)
            continue
          }
          if (params.targetPageId) {
            const resolved = entry.targetPageId
              ? { action: 'update' as const, pageId: entry.targetPageId }
              : resolveTargetWikiPage([...entry.files], reverse, dir)
            const resolvedId = resolved.action === 'update'
              ? resolved.pageId
              : resolved.action === 'create'
              ? resolved.suggestedPageId
              : null
            if (resolvedId === params.targetPageId) bucket.modules.delete(dir)
          }
        }
        if (bucket.modules.size === 0) this.clearQuietBucket(repoKey)
      }
    }
    // Only clear SQLite pending notes when a specific targetPageId is requested or when clearing everything;
    // dismissing a single moduleDir queue item must never wipe unrelated wiki_pending_notes across the repo.
    if (params.targetPageId || (!params.targetPageId && !params.moduleDir)) {
      this.store.dismissPendingNotes(repoKey, params.targetPageId)
    }
    this.deps.changed(repoKey)
  }

  async revisions(projectPath: string, pageId: WikiPageId): Promise<WikiPageRevision[]> {
    const { repoKey } = await this.resolveTargetRepo({ projectPath })
    return this.store.listPageRevisions(repoKey, pageId)
  }

  async rollbackPage(params: { projectPath: string; pageId: WikiPageId; revisionId?: string }): Promise<WikiReadResult> {
    const { repoKey, projectPath, project } = await this.resolveTargetRepo({ projectPath: params.projectPath })
    const cfg = this.effectiveConfig(project)
    this.assertPageQuotaForPopulated(repoKey, params.pageId, cfg.maxPages)
    const rev = this.store.getPageRevision(repoKey, params.pageId, params.revisionId)
    if (!rev) throw new Rejection('wiki-revision-not-found', '找不到可撤回的历史版本')
    const current = this.store.getPage(repoKey, params.pageId)
    const density = current?.density ?? project.density ?? this.store.globalSettings().defaultDensity
    await this.store.savePage({
      repoKey,
      pageId: params.pageId,
      title: rev.title,
      summary: rev.summary,
      sources: rev.sources,
      lastVerifiedCommit: rev.lastVerifiedCommit,
      density,
      status: 'fresh',
      body: rev.markdown,
      logAction: `rollback(${rev.id.slice(0, 8)})`
    })
    this.store.deletePageRevision(repoKey, params.pageId, rev.id)
    this.deps.changed(repoKey)
    return this.readPage({ projectPath, pageId: params.pageId, includeIllustration: true, recordRead: false })
  }

  async confirmPageRevision(projectPath: string, pageId: WikiPageId): Promise<void> {
    const { repoKey } = await this.resolveTargetRepo({ projectPath })
    const cleared = this.store.clearPageRevisions(repoKey, pageId)
    if (cleared > 0) {
      await this.store.appendLog(repoKey, 'confirm-version', `${pageId}（已确认采用当前版本并清理 ${cleared} 个旧快照）`).catch(() => {})
      this.deps.changed(repoKey)
    }
  }

  async archivePage(projectPath: string, pageId: WikiPageId): Promise<void> {
    const { repoKey, project } = await this.resolveTargetRepo({ projectPath })
    if (pageId === WIKI_OVERVIEW_PAGE_ID) {
      throw new Rejection('wiki-validation-failed', '项目概览页不可归档')
    }
    const existing = this.store.getPage(repoKey, pageId)
    if (!existing) throw new Rejection('wiki-page-not-found', `找不到 Wiki 页面：${pageId}`)
    // Cancel in-flight maintenance and reject pending drafts for this page so it cannot be resurrected back to fresh.
    this.bumpRepoEpoch(repoKey)
    this.maintainer.abortRepo(repoKey)
    await this.maintainer.whenStoreIdle(repoKey)
    const dismissedDrafts = this.store.dismissPendingDraftsForPage(repoKey, pageId)
    await this.store.archivePage(repoKey, pageId)
    await this.store.appendLog(repoKey, 'archive-page', `${pageId}（${existing.title}）`)
    if (project.lastError?.message.includes('上限')) {
      this.maintainer.clearError(repoKey)
    }
    if (dismissedDrafts > 0) this.deps.draftsChanged(repoKey)
    this.deps.changed(repoKey)
  }

  async jobState(projectPath: string): Promise<WikiJobState> {
    if (!this.enabled) {
      return {
        repoKey: normalizeWikiRepoKey(projectPath),
        running: false,
        action: null,
        startedAt: null,
        lastError: null,
        lastErrorDetail: null
      }
    }
    const { repoKey } = await this.canonicalRepo(projectPath)
    return this.maintainer.jobState(repoKey)
  }

  async exportProject(projectPath: string, destinationDir?: string): Promise<{ exportedTo: string | null; files: Array<{ relativePath: string; content: string }> }> {
    const { repoKey } = await this.resolveTargetRepo({ projectPath })
    if (destinationDir) {
      const files = await this.store.exportToDirectory(repoKey, destinationDir)
      await this.store.appendLog(repoKey, 'export', `导出 ${files.length} 个 Markdown 文件到 ${destinationDir}`)
      return { exportedTo: path.resolve(destinationDir), files }
    }
    const files = await this.store.collectExportFiles(repoKey)
    return { exportedTo: null, files }
  }

  async clearProject(projectPath: string): Promise<void> {
    this.requireEnabled()
    const { repoKey } = await this.canonicalRepo(projectPath)
    this.bumpRepoEpoch(repoKey)
    this.clearQuietBucket(repoKey)
    this.maintainer.abortRepo(repoKey)
    await this.maintainer.whenStoreIdle(repoKey)
    this.tracker.clearRepo(repoKey)
    for (const key of this.lastAutoPageAt.keys()) {
      if (key.startsWith(`${repoKey}\0`)) this.lastAutoPageAt.delete(key)
    }
    await this.store.clearProject(repoKey)
    this.maintainer.clearError(repoKey)
    this.diffCache.clear()
    this.numstatCache.clear()
    this.structuralDiffCache.clear()
    this.lastSkeletonSync.delete(repoKey)
    this.lastMapSignature.delete(repoKey)
    this.deps.draftsChanged(repoKey)
    this.deps.changed(repoKey)
  }
}
