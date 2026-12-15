import path from 'node:path'
import {
  WIKI_HEAT_SCORE_THRESHOLD,
  WIKI_HEAT_SESSION_THRESHOLD,
  WikiPageId,
  deriveModulePageId,
  normalizeWikiRelPath,
  wikiModuleDirOf,
  type ChatItem,
  type WikiHeatCandidate,
  type WikiPageId as WikiPageIdType
} from '@antumi/protocol'
import type { ProjectWikiStore, StoredFileHit } from './wiki-store'

const READ_TOOL_NAMES = new Set([
  'Read',
  'read',
  'read_file',
  'view_file',
  'open_file',
  'ReadFile',
  'ViewFile'
])

const SHELL_TOOL_NAMES = new Set([
  'Bash',
  'bash',
  'commandExecution',
  'run_command',
  'shell'
])

const EDIT_TOOL_NAMES = new Set([
  'Edit',
  'Write',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit_file',
  'write_file',
  'fileChange',
  'FileChange',
  'apply_patch'
])

// Non-source and output directories excluded from both skeleton scans and file-heat auto-maintenance.
const IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  'target',
  'vendor',
  'docs',
  'doc',
  'test-results',
  'playwright-report',
  'artifacts',
  'release',
  'outputs',
  'fixtures',
  '__fixtures__',
  'work'
])

const IGNORED_FILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock'
])

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.pdf', '.zip', '.gz', '.tar',
  '.exe', '.dll', '.so', '.dylib', '.wasm', '.sqlite', '.db', '.mp3', '.mp4', '.woff', '.woff2'
])

const DOC_ONLY_EXTENSIONS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.csv', '.tsv', '.log', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'
])

const SENSITIVE_EXTENSIONS = new Set([
  '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk'
])

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.htpasswd',
  '.pgpass',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'secrets.toml'
])

// Hard security boundary: never track, index, or send dotenv/key/credential files to external summary LLMs.
export function isSensitiveSourceFile(relPath: string): boolean {
  const normalized = normalizeWikiRelPath(relPath)
  if (!normalized) return false
  const base = path.posix.basename(normalized).toLowerCase()
  if (SENSITIVE_BASENAMES.has(base)) return true
  if (base.startsWith('.env.')) return true
  if (base.startsWith('id_rsa.') || base.startsWith('id_ed25519.') || base.startsWith('id_ecdsa.')) return true
  if (/^(?:service[-_]?account|.*credentials|.*secrets?)\.(?:json|ya?ml|toml|ini|conf|txt)$/i.test(base)) return true
  const ext = path.extname(base).toLowerCase()
  return SENSITIVE_EXTENSIONS.has(ext)
}

export function isIgnoredWikiDirSegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  if (IGNORED_SEGMENTS.has(lower)) return true
  if (segment.startsWith('交付文件')) return true
  return false
}

export function isCodeSourceFile(relPath: string): boolean {
  const normalized = normalizeWikiRelPath(relPath)
  if (!normalized) return false
  const ext = path.extname(normalized).toLowerCase()
  return !DOC_ONLY_EXTENSIONS.has(ext)
}

export function isTestSourceFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  return /\.(?:test|spec)\.[^.]+$/i.test(normalized) || /(?:^|\/)(?:__tests__|tests?|e2e)\//i.test(normalized)
}

// Excludes unit/integration test files from Wiki module tracking, staleness checks, and auto-maintain triggers.
export function isNonTestCodeSourceFile(relPath: string): boolean {
  return isTrackableSourceFile(relPath) && isCodeSourceFile(relPath) && !isTestSourceFile(relPath)
}

export function isTrackableSourceFile(relPath: string): boolean {
  const normalized = normalizeWikiRelPath(relPath)
  if (!normalized) return false
  if (isSensitiveSourceFile(normalized)) return false
  const parts = normalized.split('/')
  if (parts.some((segment) => isIgnoredWikiDirSegment(segment))) return false
  const base = parts[parts.length - 1] ?? ''
  if (IGNORED_FILES.has(base)) return false
  const ext = path.extname(base).toLowerCase()
  if (BINARY_EXTENSIONS.has(ext)) return false
  return true
}

export function moduleDirOf(relPath: string): string {
  return wikiModuleDirOf(relPath)
}

export type WikiDirReadHit =
  | { kind: 'index' }
  | { kind: 'page'; pageId: WikiPageIdType }

function classifyWikiRelTarget(relInsideWiki: string): WikiDirReadHit | null {
  const normalized = normalizeWikiRelPath(relInsideWiki)
  if (!normalized) return null
  const lower = normalized.toLowerCase()
  if (lower === 'map.md' || lower === 'index.md') return { kind: 'index' }
  if (!lower.endsWith('.md')) return null
  const candidateId = normalized.slice(0, -3)
  const parsed = WikiPageId.safeParse(candidateId)
  return parsed.success ? { kind: 'page', pageId: parsed.data } : null
}

function relativeToDir(rawPath: string, dirPath: string): string | null {
  const candidate = rawPath.trim()
  if (!candidate || !path.isAbsolute(candidate)) return null
  const resolvedRoot = path.resolve(dirPath)
  const resolvedCandidate = path.resolve(candidate)
  if (process.platform === 'win32') {
    const rootLower = resolvedRoot.toLowerCase()
    const candLower = resolvedCandidate.toLowerCase()
    if (!candLower.startsWith(rootLower + path.sep) && candLower !== rootLower) return null
  }
  const rel = path.relative(resolvedRoot, resolvedCandidate)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel
}

// Detects native agent reads (Read / view_file / shell cat against the unique repoHash wikiDir)
// for 0-token dual-track read counting without forcing deferred MCP tool calls.
export function detectWikiDirRead(
  wikiDir: string,
  item: Extract<ChatItem, { kind: 'tool' }>
): WikiDirReadHit | null {
  if (item.status !== 'done') return null
  if (READ_TOOL_NAMES.has(item.name)) {
    const raw = extractPathFromToolInput(item.input, item.title)
    if (!raw) return null
    const rel = relativeToDir(raw, wikiDir)
    return rel ? classifyWikiRelTarget(rel) : null
  }
  if (SHELL_TOOL_NAMES.has(item.name)) {
    const text = `${item.input ?? ''} ${item.title ?? ''}`
    const normalizedText = text.replace(/\\/g, '/')
    const resolvedDir = path.resolve(wikiDir).replace(/\\/g, '/')
    const repoHash = path.posix.basename(resolvedDir)
    if (!repoHash) return null
    const textCmp = process.platform === 'win32' ? normalizedText.toLowerCase() : normalizedText
    const dirCmp = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir
    // Require either the active wikiDir path itself or `<repoHash>/<file>.md` and exclude pure listing/stat/mutation commands.
    const matchesActiveDir = textCmp.includes(dirCmp) || textCmp.includes(`/${repoHash.toLowerCase()}/`)
    if (!matchesActiveDir) return null
    if (/^\s*(?:ls|dir|stat|rm|del|mv|move|cp|copy|mkdir|find|Get-ChildItem)\b/i.test((item.title ?? '').trim())) return null
    const pageMatch = /\b((?:modules|flows|decisions)\/[a-z0-9][a-z0-9-]{0,79})\.md\b/i.exec(normalizedText)
    if (pageMatch) {
      const parsed = WikiPageId.safeParse(pageMatch[1]!.toLowerCase())
      if (parsed.success) return { kind: 'page', pageId: parsed.data }
    }
    if (/\b(?:map|index)\.md\b/i.test(normalizedText)) return { kind: 'index' }
  }
  return null
}

function extractPathFromToolInput(input: string | null, title: string): string | null {
  if (input) {
    try {
      const parsed: unknown = JSON.parse(input)
      if (typeof parsed === 'object' && parsed !== null) {
        for (const [key, val] of Object.entries(parsed)) {
          if (
            (key === 'file_path' || key === 'path' || key === 'Path' || key === 'filePath' || key === 'filepath' || key === 'AbsolutePath' || key === 'absolute_path' || key === 'target_file' || key === 'TargetFile' || key === 'targetFile') &&
            typeof val === 'string' &&
            val.trim()
          ) {
            return val.trim()
          }
        }
      }
    } catch {
      // Non-JSON tool input falls back to title below.
    }
  }
  const trimmed = title.trim()
  if (trimmed && !trimmed.includes('\n') && trimmed.length <= 512) return trimmed
  return null
}

function toRepoRelative(rawPath: string, roots: readonly string[]): string | null {
  const candidate = rawPath.trim()
  if (!candidate) return null
  if (!path.isAbsolute(candidate)) {
    const normalized = normalizeWikiRelPath(candidate)
    return normalized && isTrackableSourceFile(normalized) ? normalized : null
  }
  const resolvedCandidate = path.resolve(candidate)
  for (const root of roots) {
    const resolvedRoot = path.resolve(root)
    const rel = path.relative(resolvedRoot, resolvedCandidate)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const normalized = normalizeWikiRelPath(rel)
    if (normalized && isTrackableSourceFile(normalized)) return normalized
  }
  return null
}

type PendingDelta = { readDelta: number; editDelta: number }
export type WikiTurnActivity = { repoKey: string; edited: string[]; read: string[] }

// 0-token file heat tracker: observes normalized tool items in memory, deduplicates per conversation,
// and flushes batched deltas asynchronously so streaming callbacks never touch SQLite synchronously.
export class WikiFileTracker {
  // Per-conversation sets prevent a single agent loop re-reading one file 10 times from inflating heat.
  private readonly seenReads = new Map<string, Set<string>>()
  private readonly seenEdits = new Map<string, Set<string>>()
  private readonly seenWikiReadItems = new Map<string, Set<string>>()
  // Per-turn activity buffer drained on turn completion to drive optional auto-maintain.
  private readonly turnActivity = new Map<string, { repoKey: string; edited: Set<string>; read: Set<string> }>()
  private readonly pending = new Map<string, Map<string, PendingDelta>>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private paused = false

  constructor(
    private readonly store: ProjectWikiStore,
    private readonly flushDelayMs = 4_000
  ) {}

  setPaused(next: boolean): void {
    this.paused = next
    if (next && this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    } else if (!next && this.pending.size > 0) {
      this.scheduleFlush()
    }
  }

  clearRepo(repoKey: string): void {
    this.pending.delete(repoKey)
    for (const [convId, entry] of this.turnActivity) {
      if (entry.repoKey === repoKey) this.turnActivity.delete(convId)
    }
  }

  observeWikiDirRead(params: {
    repoKey: string
    wikiDir: string
    conversationId: string
    item: Extract<ChatItem, { kind: 'tool' }>
  }): WikiDirReadHit | null {
    const hit = detectWikiDirRead(params.wikiDir, params.item)
    if (!hit) return null
    const dedupKey = `${params.item.stageId}\0${params.item.id}`
    if (!this.markOnce(this.seenWikiReadItems, params.conversationId, dedupKey)) return null
    return hit
  }

  observeToolItem(params: {
    repoKey: string
    conversationId: string
    roots: readonly string[]
    item: Extract<ChatItem, { kind: 'tool' }>
  }): void {
    if (params.item.status !== 'done') return
    let touched = false
    if (params.item.diffs.length > 0) {
      for (const diff of params.item.diffs) {
        const rel = toRepoRelative(diff.path, params.roots)
        if (!rel || isTestSourceFile(rel)) continue
        this.recordTurnFile(params.conversationId, params.repoKey, rel, 'edit')
        if (this.markOnce(this.seenEdits, params.conversationId, `${params.repoKey}\0${rel}`)) {
          this.enqueue(params.repoKey, rel, 0, 1)
          touched = true
        }
      }
    } else if (EDIT_TOOL_NAMES.has(params.item.name)) {
      const raw = extractPathFromToolInput(params.item.input, params.item.title)
      const rel = raw ? toRepoRelative(raw, params.roots) : null
      if (rel && !isTestSourceFile(rel)) {
        this.recordTurnFile(params.conversationId, params.repoKey, rel, 'edit')
        if (this.markOnce(this.seenEdits, params.conversationId, `${params.repoKey}\0${rel}`)) {
          this.enqueue(params.repoKey, rel, 0, 1)
          touched = true
        }
      }
    }
    if (READ_TOOL_NAMES.has(params.item.name)) {
      const raw = extractPathFromToolInput(params.item.input, params.item.title)
      const rel = raw ? toRepoRelative(raw, params.roots) : null
      if (rel && !isTestSourceFile(rel)) {
        this.recordTurnFile(params.conversationId, params.repoKey, rel, 'read')
        if (this.markOnce(this.seenReads, params.conversationId, `${params.repoKey}\0${rel}`)) {
          this.enqueue(params.repoKey, rel, 1, 0)
          touched = true
        }
      }
    }
    if (touched) this.scheduleFlush()
  }

  takeTurnActivity(conversationId: string): WikiTurnActivity | null {
    const entry = this.turnActivity.get(conversationId)
    if (!entry) return null
    this.turnActivity.delete(conversationId)
    if (entry.edited.size === 0 && entry.read.size === 0) return null
    return { repoKey: entry.repoKey, edited: [...entry.edited], read: [...entry.read] }
  }

  private recordTurnFile(conversationId: string, repoKey: string, relPath: string, kind: 'read' | 'edit'): void {
    let entry = this.turnActivity.get(conversationId)
    if (!entry || entry.repoKey !== repoKey) {
      if (this.turnActivity.size > 400) {
        const oldest = this.turnActivity.keys().next().value
        if (oldest) this.turnActivity.delete(oldest)
      }
      entry = { repoKey, edited: new Set<string>(), read: new Set<string>() }
      this.turnActivity.set(conversationId, entry)
    }
    if (kind === 'edit') entry.edited.add(relPath)
    else entry.read.add(relPath)
  }

  recordModifiedFiles(repoKey: string, conversationId: string, relPaths: readonly string[]): void {
    let touched = false
    for (const raw of relPaths) {
      const rel = normalizeWikiRelPath(raw)
      if (!rel || !isNonTestCodeSourceFile(rel)) continue
      if (this.markOnce(this.seenEdits, conversationId, `${repoKey}\0${rel}`)) {
        this.enqueue(repoKey, rel, 0, 1)
        touched = true
      }
    }
    if (touched) this.scheduleFlush()
  }

  dropConversation(conversationId: string): void {
    this.seenReads.delete(conversationId)
    this.seenEdits.delete(conversationId)
    this.seenWikiReadItems.delete(conversationId)
    this.turnActivity.delete(conversationId)
  }

  flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.paused) return
    for (const [repoKey, map] of this.pending) {
      const entries = [...map.entries()].map(([relPath, delta]) => ({ relPath, ...delta }))
      if (entries.length > 0) {
        try {
          this.store.recordFileHits(repoKey, entries)
        } catch (error) {
          console.warn('[antumi-core] wiki file tracker flush failed', { repoKey, error: error instanceof Error ? error.message : String(error) })
        }
      }
    }
    this.pending.clear()
  }

  close(): void {
    this.flushNow()
    this.seenReads.clear()
    this.seenEdits.clear()
    this.seenWikiReadItems.clear()
    this.turnActivity.clear()
  }

  private markOnce(map: Map<string, Set<string>>, conversationId: string, key: string): boolean {
    let set = map.get(conversationId)
    if (!set) {
      // Bound in-memory tracking map for long-lived cores.
      if (map.size > 400) {
        const oldest = map.keys().next().value
        if (oldest) map.delete(oldest)
      }
      set = new Set<string>()
      map.set(conversationId, set)
    }
    if (set.has(key)) return false
    set.add(key)
    return true
  }

  private enqueue(repoKey: string, relPath: string, readDelta: number, editDelta: number): void {
    let repoMap = this.pending.get(repoKey)
    if (!repoMap) {
      repoMap = new Map<string, PendingDelta>()
      this.pending.set(repoKey, repoMap)
    }
    const prev = repoMap.get(relPath) ?? { readDelta: 0, editDelta: 0 }
    repoMap.set(relPath, { readDelta: prev.readDelta + readDelta, editDelta: prev.editDelta + editDelta })
  }

  private scheduleFlush(): void {
    if (this.paused || this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flushNow()
    }, this.flushDelayMs)
    this.flushTimer.unref()
  }
}

export function buildHeatCandidates(
  hits: readonly StoredFileHit[],
  reverseIndex: ReadonlyMap<string, WikiPageIdType>,
  populatedPages: ReadonlySet<WikiPageIdType>,
  thresholds?: { minReadSessions?: number; minHeatScore?: number }
): WikiHeatCandidate[] {
  const minSessions = thresholds?.minReadSessions ?? WIKI_HEAT_SESSION_THRESHOLD
  const minScore = thresholds?.minHeatScore ?? WIKI_HEAT_SCORE_THRESHOLD
  const byModule = new Map<string, { files: StoredFileHit[] }>()
  for (const hit of hits) {
    if (!isTrackableSourceFile(hit.relPath) || !isCodeSourceFile(hit.relPath)) continue
    const dir = moduleDirOf(hit.relPath)
    const group = byModule.get(dir) ?? { files: [] }
    group.files.push(hit)
    byModule.set(dir, group)
  }
  const candidates: WikiHeatCandidate[] = []
  for (const [moduleDir, group] of byModule) {
    const sorted = [...group.files].sort((a, b) => b.score - a.score)
    const maxReads = sorted.reduce((acc, item) => Math.max(acc, item.readSessions), 0)
    const maxEdits = sorted.reduce((acc, item) => Math.max(acc, item.editSessions), 0)
    const totalScore = sorted.reduce((acc, item) => acc + item.score, 0)
    const lastHitAt = sorted.reduce((acc, item) => Math.max(acc, item.lastHitAt), 0)
    if (maxReads < minSessions && totalScore < minScore) continue
    const suggestedPageId = deriveModulePageId(moduleDir)
    const ownerCounts = new Map<WikiPageIdType, number>()
    for (const file of sorted) {
      const owner = reverseIndex.get(file.relPath)
      if (owner) ownerCounts.set(owner, (ownerCounts.get(owner) ?? 0) + 1)
    }
    let existingPageId: WikiPageIdType | null = null
    let bestCount = 0
    for (const [pageId, count] of ownerCounts) {
      if (count > bestCount) { existingPageId = pageId; bestCount = count }
    }
    if (existingPageId && populatedPages.has(existingPageId)) continue
    candidates.push({
      moduleDir,
      suggestedPageId,
      existingPageId,
      files: sorted.slice(0, 12).map((item) => item.relPath),
      readSessions: maxReads,
      editSessions: maxEdits,
      score: totalScore,
      lastHitAt
    })
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 10)
}
