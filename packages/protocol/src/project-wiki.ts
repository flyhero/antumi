import { z } from 'zod'
import { AgentKind } from './agent'
import { normalizeRuleProjectKey } from './coding-rules'
import { ModelProviderId } from './model-provider-id'

export const WIKI_DENSITIES = ['compact', 'illustrated'] as const
export const WikiDensity = z.enum(WIKI_DENSITIES)
export type WikiDensity = z.infer<typeof WikiDensity>

export const WIKI_WRITE_POLICIES = ['draft', 'auto-fact'] as const
export const WikiWritePolicy = z.enum(WIKI_WRITE_POLICIES)
export type WikiWritePolicy = z.infer<typeof WikiWritePolicy>

export const WIKI_AUTO_MAINTAIN_MODES = ['off', 'on-edit', 'on-activity'] as const
export const WikiAutoMaintain = z.enum(WIKI_AUTO_MAINTAIN_MODES)
export type WikiAutoMaintain = z.infer<typeof WikiAutoMaintain>

export const WIKI_AUTOMATION_MODES = ['auto', 'review', 'manual'] as const
export const WikiAutomationMode = z.enum(WIKI_AUTOMATION_MODES)
export type WikiAutomationMode = z.infer<typeof WikiAutomationMode>

// Unified 3-tier automation mode resolution, staying backwards-compatible with legacy writePolicy/autoMaintain.
export function resolveWikiAutomationMode(opts: {
  automationMode?: WikiAutomationMode | null
  autoMaintain?: WikiAutoMaintain | null
  writePolicy?: WikiWritePolicy | null
  defaultAutomationMode?: WikiAutomationMode | null
  defaultAutoMaintain?: WikiAutoMaintain
  defaultWritePolicy?: WikiWritePolicy
}): WikiAutomationMode {
  if (opts.automationMode) return opts.automationMode
  if (opts.autoMaintain === 'off') return 'manual'
  if (opts.writePolicy === 'auto-fact') return 'auto'
  if (opts.writePolicy === 'draft' && opts.autoMaintain) return 'review'
  if (opts.defaultAutomationMode) return opts.defaultAutomationMode
  if (opts.defaultAutoMaintain === 'off') return 'manual'
  if (opts.defaultWritePolicy === 'auto-fact') return 'auto'
  return 'review'
}

export const DEFAULT_WIKI_AUTO_THRESHOLDS = {
  minEditedFiles: 1,
  minReadFilesPerTurn: 3,
  minReadSessions: 3,
  minHeatScore: 5
} as const

export const WikiAutoThresholds = z.object({
  minEditedFiles: z.number().int().min(1).max(20).catch(DEFAULT_WIKI_AUTO_THRESHOLDS.minEditedFiles),
  minReadFilesPerTurn: z.number().int().min(1).max(30).catch(DEFAULT_WIKI_AUTO_THRESHOLDS.minReadFilesPerTurn),
  minReadSessions: z.number().int().min(1).max(20).catch(DEFAULT_WIKI_AUTO_THRESHOLDS.minReadSessions),
  minHeatScore: z.number().int().min(2).max(50).catch(DEFAULT_WIKI_AUTO_THRESHOLDS.minHeatScore)
})
export type WikiAutoThresholds = z.infer<typeof WikiAutoThresholds>

export const WIKI_CATEGORIES = ['modules', 'flows', 'decisions'] as const
export const WikiCategory = z.enum(WIKI_CATEGORIES)
export type WikiCategory = z.infer<typeof WikiCategory>

export const WIKI_PAGE_SECTIONS = ['overview', 'modules', 'topics', 'decisions'] as const
export const WikiPageSection = z.enum(WIKI_PAGE_SECTIONS)
export type WikiPageSection = z.infer<typeof WikiPageSection>

export const WIKI_TOPIC_KINDS = ['flow', 'compare', 'convention'] as const
export const WikiTopicKind = z.enum(WIKI_TOPIC_KINDS)
export type WikiTopicKind = z.infer<typeof WikiTopicKind>

export const WIKI_FRESHNESS_LEVELS = ['empty', 'fresh', 'minor-drift', 'incomplete', 'stale', 'archived'] as const
export const WikiFreshness = z.enum(WIKI_FRESHNESS_LEVELS)
export type WikiFreshness = z.infer<typeof WikiFreshness>

export const WIKI_OVERVIEW_PAGE_ID = 'flows/project-overview' as const
export const PROJECT_WIKI_V2_READ = 'project-wiki-v2' as const

export const WIKI_PAGE_STATUSES = ['empty', 'fresh', 'stale', 'archived'] as const
export const WikiPageStatus = z.enum(WIKI_PAGE_STATUSES)
export type WikiPageStatus = z.infer<typeof WikiPageStatus>

export const WIKI_ACCESS_LEVELS = ['none', 'read', 'propose'] as const
export const WikiAccess = z.enum(WIKI_ACCESS_LEVELS)
export type WikiAccess = z.infer<typeof WikiAccess>

export const WIKI_DRAFT_ORIGINS = ['git-diff', 'conversation', 'discussion', 'heat', 'manual', 'lint'] as const
export const WikiDraftOrigin = z.enum(WIKI_DRAFT_ORIGINS)
export type WikiDraftOrigin = z.infer<typeof WikiDraftOrigin>

export const WIKI_DRAFT_STATUSES = ['pending', 'accepted', 'rejected'] as const
export const WikiDraftStatus = z.enum(WIKI_DRAFT_STATUSES)
export type WikiDraftStatus = z.infer<typeof WikiDraftStatus>

export const WIKI_TOOL_KINDS = ['index', 'read', 'note', 'propose'] as const
export type WikiToolKind = (typeof WIKI_TOOL_KINDS)[number]
export const wikiToolName = (kind: WikiToolKind): `wiki_${WikiToolKind}` => `wiki_${kind}`

export const WIKI_MAX_PAGES_DEFAULT = 40
export const WIKI_MAX_SOURCES_PER_PAGE = 30
export const WIKI_MAX_READS_PER_TURN = 3
// Soft target lengths suggested to the summary model (not hard rejections).
export const WIKI_COMPACT_TARGET_CHARS = 2_400
export const WIKI_ILLUSTRATED_TARGET_CHARS = 4_000
export const WIKI_HEAT_SESSION_THRESHOLD = 3
export const WIKI_HEAT_SCORE_THRESHOLD = 5
export const WIKI_QUIET_MS = 5 * 60_000
export const WIKI_PAGE_COOLDOWN_MS = 30 * 60_000
export const WIKI_DAILY_AUTO_LIMIT_DEFAULT = 6
export const WIKI_DAILY_AUTO_LIMIT_UNLIMITED = 0
export const WIKI_FAILURES_TO_PAUSE = 5
export const WIKI_MAX_REVISIONS_PER_PAGE = 3
export const WIKI_CROSS_MODULE_MIN_RATIO = 0.6

export const WIKI_ERROR_CATEGORIES = [
  'model-unsupported',
  'tool-blocked',
  'timeout',
  'invalid-output',
  'secret-blocked',
  'validation-failed',
  'model-failed'
] as const
export const WikiErrorCategory = z.enum(WIKI_ERROR_CATEGORIES)
export type WikiErrorCategory = z.infer<typeof WikiErrorCategory>

export const WikiLastError = z.object({
  category: WikiErrorCategory,
  message: z.string(),
  action: z.string().nullable().default(null),
  at: z.number().int().nonnegative()
})
export type WikiLastError = z.infer<typeof WikiLastError>

export const WikiPageId = z.string().regex(/^(modules|flows|decisions)\/[a-z0-9][a-z0-9-]{0,79}$/)
export type WikiPageId = z.infer<typeof WikiPageId>

export const WikiModelChoice = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('auto') }),
  z.object({ mode: z.literal('provider'), providerId: ModelProviderId, model: z.string().trim().min(1).max(200) }),
  z.object({ mode: z.literal('agent'), agent: AgentKind, model: z.string().trim().min(1).max(200).optional() })
])
export type WikiModelChoice = z.infer<typeof WikiModelChoice>

export const DEFAULT_WIKI_GLOBAL_SETTINGS = {
  defaultModel: { mode: 'auto' as const },
  defaultDensity: 'compact' as const,
  defaultWritePolicy: 'draft' as const,
  defaultAutoMaintain: 'on-edit' as const,
  dailyAutoLimit: WIKI_DAILY_AUTO_LIMIT_DEFAULT,
  autoThresholds: { ...DEFAULT_WIKI_AUTO_THRESHOLDS },
  maxPagesPerProject: WIKI_MAX_PAGES_DEFAULT
}

export const WikiGlobalSettings = z.object({
  defaultModel: WikiModelChoice.catch(DEFAULT_WIKI_GLOBAL_SETTINGS.defaultModel),
  defaultDensity: WikiDensity.catch(DEFAULT_WIKI_GLOBAL_SETTINGS.defaultDensity),
  defaultWritePolicy: WikiWritePolicy.catch(DEFAULT_WIKI_GLOBAL_SETTINGS.defaultWritePolicy),
  defaultAutoMaintain: WikiAutoMaintain.catch(DEFAULT_WIKI_GLOBAL_SETTINGS.defaultAutoMaintain),
  defaultAutomationMode: WikiAutomationMode.optional().catch(undefined),
  // 0 means unlimited automatic maintenance runs per day.
  dailyAutoLimit: z.number().int().min(0).max(50).catch(WIKI_DAILY_AUTO_LIMIT_DEFAULT),
  autoThresholds: WikiAutoThresholds.catch(DEFAULT_WIKI_GLOBAL_SETTINGS.autoThresholds),
  maxPagesPerProject: z.number().int().min(10).max(80).catch(DEFAULT_WIKI_GLOBAL_SETTINGS.maxPagesPerProject),
  // Runtime-resolved local storage paths returned by core (optional so older cores/clients stay compatible).
  storageDir: z.string().optional(),
  defaultStorageDir: z.string().optional()
})
export type WikiGlobalSettings = z.infer<typeof WikiGlobalSettings>

export const WikiProjectSettings = z.object({
  repoKey: z.string().min(1),
  projectPath: z.string().min(1),
  enabled: z.boolean(),
  model: WikiModelChoice.nullable(),
  density: WikiDensity.nullable(),
  writePolicy: WikiWritePolicy.nullable(),
  autoMaintain: WikiAutoMaintain.nullable().default(null),
  automationMode: WikiAutomationMode.nullable().default(null),
  consecutiveFailures: z.number().int().nonnegative().default(0),
  autoPausedReason: z.string().nullable().default(null),
  autoRunsToday: z.number().int().nonnegative().default(0),
  pageCount: z.number().int().nonnegative().default(0),
  freshCount: z.number().int().nonnegative().default(0),
  staleCount: z.number().int().nonnegative().default(0),
  pendingDraftCount: z.number().int().nonnegative().default(0),
  lastError: WikiLastError.nullable().default(null),
  updatedAt: z.number().int().nonnegative()
})
export type WikiProjectSettings = z.infer<typeof WikiProjectSettings>

export const WikiPageMeta = z.object({
  repoKey: z.string().min(1),
  pageId: WikiPageId,
  category: WikiCategory,
  // Optional V2 hierarchy & routing metadata; omitted on older cores, derived cleanly from category/pageId.
  section: WikiPageSection.optional(),
  parentId: z.string().nullable().optional(),
  scopePaths: z.array(z.string()).optional(),
  whenToRead: z.string().max(200).nullable().optional(),
  topicKind: WikiTopicKind.nullable().optional(),
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(240),
  sources: z.array(z.string().min(1)).max(WIKI_MAX_SOURCES_PER_PAGE),
  lastVerifiedCommit: z.string().nullable(),
  density: WikiDensity,
  status: WikiPageStatus,
  freshness: WikiFreshness.optional(),
  charCount: z.number().int().nonnegative(),
  readCount: z.number().int().nonnegative().default(0),
  lastReadAt: z.number().int().nonnegative().nullable().default(null),
  updatedAt: z.number().int().nonnegative()
})
export type WikiPageMeta = z.infer<typeof WikiPageMeta>

export function wikiSectionOf(page: Pick<WikiPageMeta, 'pageId' | 'category' | 'section'>): WikiPageSection {
  if (page.section) return page.section
  if (page.pageId === WIKI_OVERVIEW_PAGE_ID) return 'overview'
  if (page.category === 'decisions' || page.pageId.startsWith('decisions/')) return 'decisions'
  if (page.category === 'flows' || page.pageId.startsWith('flows/')) return 'topics'
  return 'modules'
}

export type WikiPageKind = 'overview' | 'module' | 'topic' | 'decision'

export function wikiPageKindOf(pageId: WikiPageId): WikiPageKind {
  if (pageId === WIKI_OVERVIEW_PAGE_ID) return 'overview'
  if (pageId.startsWith('decisions/')) return 'decision'
  if (pageId.startsWith('flows/')) return 'topic'
  return 'module'
}

const COMPARE_TOPIC_RE = /对比|比较|选型|差异|区别|优劣|矩阵|versus|\bvs\.?\b|\bcompare\b|comparison|trade-?off/i
const CONVENTION_TOPIC_RE = /规范|约定|准则|红线|清单|标准|原则|checklist|convention|guideline|standard|naming/i

// Infers a stable topic badge ('flow' | 'compare' | 'convention') for cross-module topic pages
// when an explicit TOPIC_KIND tag is absent, keeping sidebar & MAP.md scannable as topics grow.
export function inferWikiTopicKind(text: string): WikiTopicKind {
  if (COMPARE_TOPIC_RE.test(text)) return 'compare'
  if (CONVENTION_TOPIC_RE.test(text)) return 'convention'
  return 'flow'
}

// Summarizes the distinct package/module scopes touched by a page's source files (e.g. "desktop ↔ protocol ↔ core").
export function wikiScopeSpanOf(sources: readonly string[], maxItems = 3): string | null {
  const scopes: string[] = []
  const seen = new Set<string>()
  for (const raw of sources) {
    const rel = normalizeWikiRelPath(raw)
    if (!rel) continue
    const parts = rel.split('/')
    let label: string
    if (parts.length >= 2 && (parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'services' || parts[0] === 'libs')) {
      label = parts[1]!
    } else if (parts.length >= 2 && parts[0] === 'src') {
      label = `src/${parts[1]!}`
    } else if (parts.length >= 2) {
      label = parts[0]!
    } else {
      label = 'root'
    }
    if (!seen.has(label)) {
      seen.add(label)
      scopes.push(label)
    }
  }
  if (scopes.length === 0) return null
  const shown = scopes.slice(0, maxItems)
  const suffix = scopes.length > maxItems ? ` +${scopes.length - maxItems}` : ''
  return `${shown.join(' ↔ ')}${suffix}`
}

// Strict 4-state freshness lattice (stale > incomplete > minor-drift > fresh) so concurrent
// edits, deletions, and newly added files never produce ambiguous or competing states.
export function classifyWikiFreshness(params: {
  status: WikiPageStatus
  changedStats: ReadonlyArray<{ file: string; added: number; deleted: number }> | null
  changedSourcesCount: number
  unverifiedSourcesCount: number
  deletedSourcesCount?: number
  // Optional 0-token structural diff signal (exports/types/classes/RPCs added or altered).
  // When explicitly false, non-structural implementation tweaks tolerate a wider drift window.
  structuralChange?: boolean
}): { status: WikiPageStatus; freshness: WikiFreshness } {
  if (params.status === 'empty') return { status: 'empty', freshness: 'empty' }
  if (params.status === 'archived') return { status: 'archived', freshness: 'archived' }
  const deletedCount = params.deletedSourcesCount ?? 0
  // 1. Deleted sources always carry highest risk (dead paths / obsolete logic).
  if (deletedCount > 0) return { status: 'stale', freshness: 'stale' }

  const hasMinorOnlyChange = (() => {
    if (params.changedSourcesCount === 0) return true
    if (params.changedStats === null || params.structuralChange === true) return false
    const totalLines = params.changedStats.reduce((sum, each) => sum + each.added + each.deleted, 0)
    const maxMinorLines = params.structuralChange === false ? 80 : 20
    const maxMinorFiles = params.structuralChange === false ? 3 : 2
    return totalLines < maxMinorLines && params.changedStats.length <= maxMinorFiles
  })()

  // 2. Structural or large changes on existing files take precedence over additions (stale > incomplete).
  if (!hasMinorOnlyChange) return { status: 'stale', freshness: 'stale' }

  // 3. Pure additions (or additions with only minor non-structural tweaks): existing body stays accurate;
  // keep persisted status='fresh' for older clients while V2 surfaces 'incomplete' (needs supplement).
  if (params.unverifiedSourcesCount > 0) return { status: 'fresh', freshness: 'incomplete' }

  // 4. Minor non-structural tweaks stay 'minor-drift' while keeping backwards-compatible status='fresh'.
  if (params.changedSourcesCount > 0) return { status: 'fresh', freshness: 'minor-drift' }

  return { status: 'fresh', freshness: 'fresh' }
}

export const WikiIndexEntry = WikiPageMeta.extend({
  changedSources: z.array(z.string()).default([]),
  unverifiedSources: z.array(z.string()).default([]),
  deletedSources: z.array(z.string()).default([])
})
export type WikiIndexEntry = z.infer<typeof WikiIndexEntry>

export const WikiIndexResult = z.object({
  repoKey: z.string(),
  projectPath: z.string(),
  storageDir: z.string(),
  headCommit: z.string().nullable(),
  entries: z.array(WikiIndexEntry),
  // Times an agent asked for the catalog, and when it last did.
  indexReadCount: z.number().int().nonnegative().default(0),
  lastIndexReadAt: z.number().int().nonnegative().nullable().default(null)
})
export type WikiIndexResult = z.infer<typeof WikiIndexResult>

export const WikiReadResult = z.object({
  page: WikiIndexEntry,
  markdown: z.string(),
  agentMarkdown: z.string(),
  staleWarning: z.string().nullable()
})
export type WikiReadResult = z.infer<typeof WikiReadResult>

export const WikiDraft = z.object({
  id: z.string().uuid(),
  repoKey: z.string().min(1),
  projectPath: z.string().min(1),
  targetPageId: WikiPageId,
  action: z.enum(['create', 'update']),
  origin: WikiDraftOrigin,
  sourceConversationId: z.string().nullable(),
  tainted: z.boolean(),
  modelUsed: z.string().nullable(),
  density: WikiDensity,
  topicKind: WikiTopicKind.nullable().optional(),
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(240),
  sources: z.array(z.string().min(1)).max(WIKI_MAX_SOURCES_PER_PAGE),
  baseCommit: z.string().nullable(),
  previousMarkdown: z.string().nullable(),
  proposedMarkdown: z.string(),
  changedSections: z.array(z.string()).default([]),
  status: WikiDraftStatus,
  createdAt: z.number().int().nonnegative()
})
export type WikiDraft = z.infer<typeof WikiDraft>

export const WikiHeatCandidate = z.object({
  moduleDir: z.string(),
  suggestedPageId: WikiPageId,
  existingPageId: WikiPageId.nullable(),
  files: z.array(z.string()),
  readSessions: z.number().int().nonnegative(),
  editSessions: z.number().int().nonnegative(),
  score: z.number().int().nonnegative(),
  lastHitAt: z.number().int().nonnegative()
})
export type WikiHeatCandidate = z.infer<typeof WikiHeatCandidate>

export const WikiStats = z.object({
  repoKey: z.string(),
  totalPages: z.number().int().nonnegative(),
  populatedPages: z.number().int().nonnegative(),
  stalePages: z.number().int().nonnegative(),
  pendingDrafts: z.number().int().nonnegative(),
  acceptedDrafts: z.number().int().nonnegative(),
  rejectedDrafts: z.number().int().nonnegative(),
  totalReads: z.number().int().nonnegative(),
  fileReads: z.number().int().nonnegative().default(0),
  hintsShown: z.number().int().nonnegative().default(0),
  hintsFollowed: z.number().int().nonnegative().default(0),
  staleReads: z.number().int().nonnegative(),
  sessionsWithReads: z.number().int().nonnegative(),
  heatCandidates: z.array(WikiHeatCandidate)
})
export type WikiStats = z.infer<typeof WikiStats>

export const WIKI_PENDING_NOTE_KINDS = ['module', 'topic', 'decision'] as const
export const WikiPendingNoteKind = z.enum(WIKI_PENDING_NOTE_KINDS)
export type WikiPendingNoteKind = z.infer<typeof WikiPendingNoteKind>

export const WikiPendingNote = z.object({
  id: z.string().min(1),
  repoKey: z.string().min(1),
  kind: WikiPendingNoteKind,
  targetPageId: WikiPageId.nullable(),
  fact: z.string().min(1),
  evidenceFiles: z.array(z.string().min(1)),
  sourceConversationId: z.string().nullable(),
  tainted: z.boolean(),
  createdAt: z.number().int().nonnegative()
})
export type WikiPendingNote = z.infer<typeof WikiPendingNote>

export const WikiPendingQueueItem = z.object({
  repoKey: z.string().min(1),
  targetPageId: WikiPageId.nullable(),
  moduleDir: z.string().nullable(),
  files: z.array(z.string()),
  noteCount: z.number().int().nonnegative(),
  notes: z.array(WikiPendingNote),
  scheduledAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative()
})
export type WikiPendingQueueItem = z.infer<typeof WikiPendingQueueItem>

export const WikiPageRevision = z.object({
  id: z.string().min(1),
  repoKey: z.string().min(1),
  pageId: WikiPageId,
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(240),
  sources: z.array(z.string().min(1)).max(WIKI_MAX_SOURCES_PER_PAGE),
  lastVerifiedCommit: z.string().nullable(),
  markdown: z.string(),
  origin: WikiDraftOrigin,
  createdAt: z.number().int().nonnegative()
})
export type WikiPageRevision = z.infer<typeof WikiPageRevision>

export const WikiLintIssue = z.object({
  pageId: WikiPageId,
  kind: z.enum(['missing-source', 'all-sources-missing', 'stale', 'over-limit', 'missing-section']),
  detail: z.string()
})
export type WikiLintIssue = z.infer<typeof WikiLintIssue>

export const WikiLintReport = z.object({
  repoKey: z.string(),
  checkedPages: z.number().int().nonnegative(),
  issues: z.array(WikiLintIssue),
  addedPages: z.number().int().nonnegative().default(0),
  addedFiles: z.number().int().nonnegative().default(0),
  checkedAt: z.number().int().nonnegative()
})
export type WikiLintReport = z.infer<typeof WikiLintReport>

export const WikiJobState = z.object({
  repoKey: z.string(),
  running: z.boolean(),
  action: z.string().nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  lastErrorDetail: WikiLastError.nullable().optional()
})
export type WikiJobState = z.infer<typeof WikiJobState>

export const WikiScope = z.object({
  access: WikiAccess,
  repoKey: z.string().nullable(),
  projectPath: z.string().nullable(),
  populatedPages: z.number().int().nonnegative()
})
export type WikiScope = z.infer<typeof WikiScope>

export function normalizeWikiRepoKey(canonicalPath: string): string {
  return normalizeRuleProjectKey(canonicalPath)
}

// Normalizes a repository-relative file path to POSIX form and rejects traversal or absolute paths.
export function normalizeWikiRelPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!cleaned || cleaned.startsWith('/') || /^[a-zA-Z]:\//.test(cleaned)) return null
  const parts = cleaned.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return null
  return parts.join('/')
}

// Deterministic 8-hex FNV-1a hash used to disambiguate non-ASCII (e.g. Chinese) folder or decision names.
function shortStableHash(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function deriveModulePageId(relDir: string): WikiPageId {
  const cleaned = relDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const hasNonAscii = /[^\x20-\x7e]/.test(cleaned)
  const rawSlug = (cleaned || 'root')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, hasNonAscii ? 60 : 72)
  const base = rawSlug && /^[a-z0-9]/.test(rawSlug) ? rawSlug : (hasNonAscii ? 'module' : 'module-root')
  const slug = hasNonAscii ? `${base}-${shortStableHash(cleaned)}` : base
  return `modules/${slug}`
}

export function deriveDecisionPageId(title: string, fallback = 'decision'): WikiPageId {
  const trimmed = title.trim()
  const hasNonAscii = /[^\x20-\x7e]/.test(trimmed)
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, hasNonAscii ? 50 : 60)
  const base = ascii && /^[a-z0-9]/.test(ascii) ? ascii : fallback
  const slug = hasNonAscii && trimmed ? `${base}-${shortStableHash(trimmed)}` : base
  return `decisions/${slug}`
}

export function deriveTopicPageId(title: string, fallback = 'topic'): WikiPageId {
  const trimmed = title.trim()
  const hasNonAscii = /[^\x20-\x7e]/.test(trimmed)
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, hasNonAscii ? 50 : 60)
  const base = ascii && /^[a-z0-9]/.test(ascii) ? ascii : fallback
  const slug = hasNonAscii && trimmed ? `${base}-${shortStableHash(trimmed)}` : base
  const candidate = `flows/${slug}`
  return candidate === WIKI_OVERVIEW_PAGE_ID ? `flows/${slug}-topic` : candidate
}

export function wikiModuleDirOf(relPath: string, fallbackDir = 'root'): string {
  const normalized = normalizeWikiRelPath(relPath)
  if (!normalized) return fallbackDir
  const parts = normalized.split('/')
  if (parts.length === 1) return fallbackDir
  // Monorepo grouping: packages/<pkg>/src/<subdir> -> packages/<pkg>/src (or subdir when nested deeply).
  if ((parts[0] === 'packages' || parts[0] === 'apps') && parts.length >= 3) {
    if (parts[2] === 'src' && parts.length >= 5) return `${parts[0]}/${parts[1]}/src/${parts[3]}`
    if (parts[2] === 'src') return `${parts[0]}/${parts[1]}/src`
    return `${parts[0]}/${parts[1]}`
  }
  if (parts[0] === 'src' && parts.length >= 3) return `src/${parts[1]}`
  return parts[0] ?? fallbackDir
}

export type WikiPageTargetResolution =
  | { action: 'update'; pageId: WikiPageId; overlapRatio: number }
  | { action: 'create'; suggestedPageId: WikiPageId; overlapRatio: number }
  | { action: 'ambiguous'; modules: string[]; overlapRatio: number }

// Locks updates onto an existing page when >= 60% of files belong to it (or >= 50% within one dominant module dir).
// When files span multiple modules with no dominant owner (< 60%), returns `ambiguous` instead of silently stuffing
// cross-module content into modules/root or relatedFiles[0].
export function resolveTargetWikiPage(
  relPaths: readonly string[],
  reverseIndex: ReadonlyMap<string, WikiPageId>,
  fallbackDir = 'root'
): WikiPageTargetResolution {
  const normalized = [...new Set(relPaths.map(normalizeWikiRelPath).filter((item): item is string => item !== null))]
  if (normalized.length === 0) {
    return { action: 'create', suggestedPageId: deriveModulePageId(fallbackDir), overlapRatio: 0 }
  }
  const counts = new Map<WikiPageId, number>()
  const dirCounts = new Map<string, number>()
  for (const rel of normalized) {
    const owner = reverseIndex.get(rel)
    if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1)
    const dir = wikiModuleDirOf(rel, fallbackDir)
    dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1)
  }
  let bestPage: WikiPageId | null = null
  let bestCount = 0
  for (const [pageId, count] of counts) {
    if (count > bestCount || (count === bestCount && bestPage !== null && pageId < bestPage)) {
      bestPage = pageId
      bestCount = count
    }
  }
  const ratio = bestCount / normalized.length
  if (bestPage && ratio >= WIKI_CROSS_MODULE_MIN_RATIO) {
    return { action: 'update', pageId: bestPage, overlapRatio: ratio }
  }

  let bestDir: string | null = null
  let bestDirCount = 0
  for (const [dir, count] of dirCounts) {
    if (count > bestDirCount || (count === bestDirCount && bestDir !== null && dir < bestDir)) {
      bestDir = dir
      bestDirCount = count
    }
  }
  const dirRatio = bestDirCount / normalized.length
  if (bestDir && dirRatio >= WIKI_CROSS_MODULE_MIN_RATIO) {
    if (bestPage && ratio >= 0.5) {
      return { action: 'update', pageId: bestPage, overlapRatio: ratio }
    }
    return { action: 'create', suggestedPageId: deriveModulePageId(bestDir), overlapRatio: ratio }
  }

  return {
    action: 'ambiguous',
    modules: [...dirCounts.keys()].sort(),
    overlapRatio: ratio
  }
}

export type ParsedWikiFrontmatter = {
  title?: string
  summary?: string
  sources: string[]
  lastVerifiedCommit?: string | null
  density?: WikiDensity
  body: string
}

function decodeYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      // Fall through to simple unquoting for hand-edited YAML.
    }
  }
  return trimmed.replace(/^['"]|['"]$/g, '')
}

export function parseWikiFrontmatter(raw: string): ParsedWikiFrontmatter {
  const text = raw.replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return { sources: [], body: text.trim() }
  const end = text.indexOf('\n---\n', 4)
  if (end === -1) return { sources: [], body: text.trim() }
  const header = text.slice(4, end)
  const body = text.slice(end + 5).trim()
  let title: string | undefined
  let summary: string | undefined
  let lastVerifiedCommit: string | null | undefined
  let density: WikiDensity | undefined
  const sources: string[] = []
  let inSources = false
  for (const line of header.split('\n')) {
    if (inSources) {
      const item = /^\s*-\s+(.+)$/.exec(line)
      if (item) {
        const cleaned = normalizeWikiRelPath(decodeYamlScalar(item[1]!))
        if (cleaned) sources.push(cleaned)
        continue
      }
      inSources = false
    }
    const kv = /^([a-zA-Z0-9_]+):\s*(.*)$/.exec(line)
    if (!kv) continue
    const key = kv[1]!
    const value = decodeYamlScalar(kv[2]!)
    if (key === 'title' && value) title = value
    else if (key === 'summary' && value) summary = value
    else if (key === 'last_verified_commit') lastVerifiedCommit = !value || value === 'null' ? null : value
    else if (key === 'density') {
      const parsed = WikiDensity.safeParse(value)
      if (parsed.success) density = parsed.data
    } else if (key === 'sources') {
      inSources = true
    }
  }
  return {
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    sources,
    ...(lastVerifiedCommit !== undefined ? { lastVerifiedCommit } : {}),
    ...(density ? { density } : {}),
    body
  }
}

function yamlScalar(value: string): string {
  return JSON.stringify(value.replace(/\r?\n/g, ' ').trim())
}

export function renderWikiMarkdown(meta: Pick<WikiPageMeta, 'title' | 'summary' | 'sources' | 'lastVerifiedCommit' | 'density' | 'updatedAt'>, body: string): string {
  const sourceLines = meta.sources.length > 0
    ? ['sources:', ...meta.sources.map((src) => `  - ${yamlScalar(src)}`)]
    : ['sources: []']
  const frontmatter = [
    '---',
    `title: ${yamlScalar(meta.title)}`,
    `summary: ${yamlScalar(meta.summary)}`,
    ...sourceLines,
    `last_verified_commit: ${meta.lastVerifiedCommit ? yamlScalar(meta.lastVerifiedCommit) : 'null'}`,
    `density: ${meta.density}`,
    `updated_at: ${meta.updatedAt}`,
    '---'
  ].join('\n')
  return `${frontmatter}\n\n${body.trim()}\n`
}

export type WikiSection = { heading: string; key: string; content: string }

const ILLUSTRATION_HEADING_RE = /^(?:0\s*(?:[.、:：)\]]\s*|\s+))?(?:结构总览|背景与结构图|端到端流程图|方案对比与影响图|架构总览|架构图|结构图|流程图)$/

export function isWikiIllustrationSection(section: Pick<WikiSection, 'heading' | 'key'>): boolean {
  if (section.key === '0') return true
  const stripped = section.heading.trim().replace(/^#{1,6}\s*/, '').trim()
  return ILLUSTRATION_HEADING_RE.test(stripped)
}

export function wikiSectionKey(heading: string): string {
  // Require punctuation after a leading number (e.g. `## 1. ...`, `## 2、...`) so semantic headings
  // like `## 2 步完成鉴权` keep their own heading key instead of colliding with legacy slot `2`.
  const numbered = /^##\s+(\d+)[.、:：)\]]/.exec(heading.trim())
  if (numbered) return numbered[1]!
  return heading.trim().toLowerCase()
}

export function parseWikiSections(body: string): { preamble: string; sections: WikiSection[] } {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const preambleLines: string[] = []
  const sections: WikiSection[] = []
  let current: { heading: string; key: string; lines: string[] } | null = null
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence
    if (!inFence && /^##\s+/.test(line)) {
      if (current) sections.push({ heading: current.heading, key: current.key, content: current.lines.join('\n').trim() })
      current = { heading: line.trim(), key: wikiSectionKey(line), lines: [] }
      continue
    }
    if (current) current.lines.push(line)
    else preambleLines.push(line)
  }
  if (current) sections.push({ heading: current.heading, key: current.key, content: current.lines.join('\n').trim() })
  return { preamble: preambleLines.join('\n').trim(), sections }
}

export function applyWikiSectionPatches(
  existingBody: string,
  patches: ReadonlyArray<{ heading: string; content: string }>
): { body: string; changedSections: string[] } {
  const parsed = parseWikiSections(existingBody)
  const sections = [...parsed.sections]
  const changedSections: string[] = []
  for (const patch of patches) {
    const heading = patch.heading.trim().startsWith('## ') ? patch.heading.trim() : `## ${patch.heading.trim()}`
    const key = wikiSectionKey(heading)
    const incomingIllustration = isWikiIllustrationSection({ heading, key })
    const idx = sections.findIndex((each) =>
      each.key === key || (incomingIllustration && isWikiIllustrationSection(each))
    )
    const nextContent = patch.content.trim()
    if (idx >= 0) {
      sections[idx] = { heading, key, content: nextContent }
    } else {
      sections.push({ heading, key, content: nextContent })
    }
    changedSections.push(heading.replace(/^##\s+/, ''))
  }
  sections.sort((a, b) => {
    const na = isWikiIllustrationSection(a) ? 0 : (/^\d+$/.test(a.key) ? Number(a.key) : 99)
    const nb = isWikiIllustrationSection(b) ? 0 : (/^\d+$/.test(b.key) ? Number(b.key) : 99)
    return na - nb
  })
  const parts: string[] = []
  if (parsed.preamble) parts.push(parsed.preamble)
  for (const sec of sections) parts.push(`${sec.heading}\n\n${sec.content}`)
  return { body: parts.join('\n\n').trim(), changedSections }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Ensures known source paths and basenames sit in standalone Markdown inline code spans (`path/to/file.ts`),
// so ChatMarkdown renders them as clickable file links even if a model drops backticks or merges files in one span.
export function ensureWikiFileCodeSpans(markdown: string, sources: readonly string[]): string {
  if (!markdown || sources.length === 0) return markdown
  const known = new Set<string>()
  for (const raw of sources) {
    const normalized = normalizeWikiRelPath(raw)
    if (!normalized) continue
    known.add(normalized)
    const slash = normalized.lastIndexOf('/')
    const base = slash >= 0 ? normalized.slice(slash + 1) : normalized
    if (base.includes('.') && !base.startsWith('.')) known.add(base)
  }
  if (known.size === 0) return markdown

  const tokens = [...known].sort((a, b) => b.length - a.length)
  const barePattern = new RegExp(
    `(?<![A-Za-z0-9_./\\\\-])(?:${tokens.map(escapeRegExp).join('|')})(?![A-Za-z0-9_/\\\\-]|\\.[A-Za-z0-9_])`,
    'g'
  )
  const segmentPattern = /(`[^`\n]+`|\[[^\]\n]*\]\([^)\n]*\))/g
  const rewritePlain = (plain: string): string => plain.replace(barePattern, (match) => `\`${match}\``)

  const rewriteLine = (line: string): string => {
    if (/^\s*#{1,6}\s+/.test(line)) return line
    let out = ''
    let lastIndex = 0
    for (const match of line.matchAll(segmentPattern)) {
      const idx = match.index ?? 0
      if (idx > lastIndex) out += rewritePlain(line.slice(lastIndex, idx))
      const seg = match[0]
      if (seg.startsWith('`') && seg.endsWith('`')) {
        const inner = seg.slice(1, -1)
        if (inner.includes(' / ')) {
          const parts = inner.split(/\s+\/\s+/)
          if (parts.length > 1 && parts.every((part) => known.has(part.trim()))) {
            out += parts.map((part) => `\`${part.trim()}\``).join(' / ')
          } else {
            out += seg
          }
        } else {
          out += seg
        }
      } else {
        out += seg
      }
      lastIndex = idx + seg.length
    }
    if (lastIndex < line.length) out += rewritePlain(line.slice(lastIndex))
    return out
  }

  let inFence = false
  return markdown
    .split('\n')
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line
      return rewriteLine(line)
    })
    .join('\n')
}

// 0-token stripping for AI consumption: drops human-only visual overview sections (## 0. / ## 结构总览 / etc.)
// and fenced mermaid blocks regardless of current density tag (e.g. pages downgraded from illustrated to compact).
export function stripWikiForAgent(body: string, _density: WikiDensity, includeIllustration = false): string {
  if (includeIllustration) return body.trim()
  const { preamble, sections } = parseWikiSections(body)
  const kept = sections
    .filter((section) => !isWikiIllustrationSection(section))
    .map((section) => ({
      ...section,
      content: section.content.replace(/```mermaid[\s\S]*?```/gi, '').replace(/\n{3,}/g, '\n\n').trim()
    }))
    .filter((section) => section.content.length > 0)
  const parts: string[] = []
  if (preamble) parts.push(preamble)
  for (const sec of kept) parts.push(`${sec.heading}\n\n${sec.content}`)
  return parts.join('\n\n').trim()
}

export function wikiTargetCharsFor(density: WikiDensity, pageId?: WikiPageId): number {
  if (pageId?.startsWith('decisions/')) {
    return density === 'illustrated' ? 1_800 : 1_200
  }
  return density === 'illustrated' ? WIKI_ILLUSTRATED_TARGET_CHARS : WIKI_COMPACT_TARGET_CHARS
}

// Classifies any Wiki maintenance failure into a clear category so users immediately see whether
// the issue is model incompatibility, tool invocation during driverQuick, timeout, bad JSON, etc.
export function classifyWikiError(error: unknown): { category: WikiErrorCategory; message: string } {
  const reason = typeof error === 'object' && error !== null && 'reason' in error && typeof error.reason === 'string'
    ? error.reason
    : ''
  const raw = (error instanceof Error ? error.message : String(error ?? '')).trim()
  const lower = `${reason} ${raw}`.toLowerCase()

  if (
    reason === 'quick-unsupported' ||
    reason === 'model-provider-unavailable' ||
    reason === 'model-provider-agent-unsupported' ||
    lower.includes('takes no one-off requests') ||
    lower.includes('暂不支持后台单次汇总') ||
    lower.includes('没有可用于项目 wiki 汇总的模型')
  ) {
    const clean = raw.startsWith('【') ? raw : `【模型不支持】${raw || '所选模型不支持后台单次汇总，请切换到直连模型服务商或支持单次请求的 Agent。'}`
    return { category: 'model-unsupported', message: clean }
  }

  if (lower.includes('called a tool')) {
    const toolMatch = /called a tool:\s*([^\n]+)/i.exec(raw)
    const tool = toolMatch?.[1]?.trim()
    const detail = tool ? `（尝试调用 ${tool}）` : ''
    return {
      category: 'tool-blocked',
      message: `【模型尝试调工具被中止】所选 Agent 在无工具后台汇总时尝试调用外部工具${detail}而被中止；建议重试或在「设置」中改选直连模型服务商。`
    }
  }

  if (
    reason === 'quick-timeout' ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('etimedout') ||
    lower.includes('took too long') ||
    raw.includes('秒内没有回应')
  ) {
    return {
      category: 'timeout',
      message: `【请求超时】汇总模型长时间未返回结果${raw ? `（${raw}）` : ''}；建议换响应更快的模型后重试。`
    }
  }

  if (reason === 'wiki-invalid-output') {
    const clean = raw.startsWith('【') ? raw : `【输出格式不符】${raw || '模型未按规定的 Wiki 章节格式输出，建议重试或切换更稳定的汇总模型。'}`
    return { category: 'invalid-output', message: clean }
  }

  if (reason === 'wiki-secret-detected') {
    const clean = raw.startsWith('【') ? raw : `【敏感信息拦截】${raw || '生成内容包含疑似密钥或令牌，已拒绝落盘。'}`
    return { category: 'secret-blocked', message: clean }
  }

  if (
    reason === 'wiki-validation-failed' ||
    reason === 'wiki-no-valid-sources' ||
    reason === 'wiki-page-limit'
  ) {
    const clean = raw.startsWith('【') ? raw : `【质检未通过】${raw}`
    return { category: 'validation-failed', message: clean }
  }

  const clean = raw.startsWith('【') ? raw : `【模型调用失败】${raw || '后台汇总请求异常，请检查模型配置或网络状态。'}`
  return { category: 'model-failed', message: clean }
}

export type WikiValidationOutcome =
  | { ok: true; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] }

export function validateWikiBody(params: {
  body: string
  density: WikiDensity
  sources: readonly string[]
  existingPaths?: ReadonlySet<string>
  requireTemplate?: boolean
  pageId?: WikiPageId
}): WikiValidationOutcome {
  const errors: string[] = []
  const warnings: string[] = []
  const trimmed = params.body.trim()
  if (!trimmed) errors.push('文档正文不能为空')
  let inFence = false
  for (const line of trimmed.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence
  }
  if (inFence) errors.push('文档包含未闭合的代码围栏（```），可能截断后续章节')
  const target = wikiTargetCharsFor(params.density, params.pageId)
  if (trimmed.length > target) {
    warnings.push(`正文字数 ${trimmed.length} 超过当前档位建议篇幅 ${target} 字，可直接保留或点击「AI 精简优化」压缩`)
  }
  if (params.requireTemplate !== false) {
    const { sections } = parseWikiSections(trimmed)
    // Require at least 2 non-empty factual level-2 sections (excluding human-only illustration sections)
    // so pages can use type-appropriate semantic headings (modules / topics / decisions) without rigid 1-4 boilerplate.
    const factual = sections.filter((each) => !isWikiIllustrationSection(each) && each.content.trim().length > 0)
    if (factual.length < 2) {
      errors.push('文档结构不完整，至少需要 2 个非空二级章节（## 标题）')
    }
  }
  if (params.existingPaths) {
    for (const src of params.sources) {
      const normalized = normalizeWikiRelPath(src)
      if (!normalized || !params.existingPaths.has(normalized)) {
        errors.push(`关联源码路径不存在：${src}`)
      }
    }
  }
  return errors.length === 0 ? { ok: true, warnings } : { ok: false, errors, warnings }
}

export const WIKI_START_NOTE_MAX_PAGES = 15

const WIKI_START_NOTE_PREFIX = '本项目配有本地项目 Wiki'

export type WikiStartNoteOptions = {
  // Read-only directory exposed via AgentLaunch.references so agents can Read MAP.md in 1 native step.
  wikiDir?: string | null
  // Agent-specific MCP tool name mapper (adapterOf(agent).mcpToolName).
  tool?: (name: string) => string
}

// Fixed L0 system guidance (<= 80 tokens, no dynamic page catalog) so prompt cache prefix stays 100% stable
// across turns and resumed stages; per-turn page targeting is delivered via wikiHintMessage instead.
export function buildWikiStartNote(
  canPropose: boolean,
  hasPopulatedPages = true,
  options: WikiStartNoteOptions = {}
): string {
  const mapTool = options.tool ?? ((name: string) => name)
  const indexTool = mapTool(wikiToolName('index'))
  const readTool = mapTool(wikiToolName('read'))
  const noteTool = mapTool(wikiToolName('note'))
  const wikiDir = options.wikiDir?.trim() || null

  if (!hasPopulatedPages && canPropose) {
    const loc = wikiDir ? `只读目录：${wikiDir}` : `MCP 工具 ${indexTool}/${readTool}`
    return `${WIKI_START_NOTE_PREFIX}（${loc}）。当前尚无已整理页面，暂无需查阅；读完或改完模块源码后可用 ${noteTool} 记录关键边界与踩坑线索。`
  }

  const entry = wikiDir
    ? `只读目录：${wikiDir}，入口 MAP.md；也可通过 ${indexTool}/${readTool} 查阅`
    : `MCP 工具 ${indexTool}/${readTool}`
  const readGuidance = wikiDir
    ? '问架构、模块职责或文件定位时优先读 MAP.md 或对应页；改代码前以真实源码为准，单文件小修直接看源码。'
    : '问架构、模块职责或文件定位时优先查 Wiki；改代码前以真实源码为准，单文件小修直接看源码。'
  const writeGuidance = canPropose ? `发现文档过时或遗漏关键踩坑时可用 ${noteTool} 记录线索。` : ''
  return `${WIKI_START_NOTE_PREFIX}（${entry}）。${readGuidance}${writeGuidance}`
}

export function isWikiStartNoteParagraph(paragraph: string): boolean {
  return paragraph.startsWith(WIKI_START_NOTE_PREFIX)
}

const WIKI_HINT_PREFIX = '（Antumi 系统提示，不是用户发言，不必提起：当前问题关联项目 Wiki：'
const WIKI_HINT_END = '。仅供参考。）'

export type WikiHintTarget = {
  pageId: WikiPageId
  title: string
  // Absolute path under wikiDir for 1-step native Read, or null to guide toward MCP wiki_read.
  filePath?: string | null
  stale?: boolean
  freshness?: WikiFreshness
  changedCount?: number
  addedCount?: number
  deletedCount?: number
}

// Per-turn 0-token dynamic micro-hint attached ahead of the latest user message (preserving KV cache
// on the system prompt and prior turns) and transparently stripped by withoutMessageNotes in clients.
// Uses non-scaring, state-aware wording so AI trusts valid sections while verifying only drifted files.
export function wikiHintMessage(hints: readonly WikiHintTarget[], text: string): string {
  if (hints.length === 0) return text
  const parts = hints.slice(0, 2).map((hint) => {
    const safeTitle = hint.title.replace(/[\r\n]+/g, ' ').replaceAll(WIKI_HINT_END, '').trim()
    const loc = hint.filePath ? `可直接 Read ${hint.filePath}` : `可用 wiki_read(${hint.pageId})`
    const freshness = hint.freshness ?? (hint.stale ? 'stale' : 'fresh')
    const deleted = hint.deletedCount ?? 0
    const changed = hint.changedCount ?? 0
    const added = hint.addedCount ?? 0
    let stateNote = ''
    if (freshness === 'minor-drift') {
      stateNote = changed > 0 ? `，结构有效·仅 ${changed} 个文件小幅微调` : '，结构有效·仅小幅微调'
    } else if (freshness === 'incomplete') {
      stateNote = added > 0
        ? `，已有内容准确·仅新增 ${added} 个文件未收录`
        : '，已有内容准确·有新增文件待补充'
    } else if (freshness === 'stale') {
      const detail = [
        deleted > 0 ? `${deleted} 删` : '',
        changed > 0 ? `${changed} 改` : '',
        added > 0 ? `+${added} 新` : ''
      ].filter(Boolean).join('/')
      stateNote = detail ? `，边界可参考·有 ${detail} 请核对源码` : '，边界可参考·已过时请核对源码'
    }
    return `「${safeTitle}」(${loc}${stateNote})`
  })
  return `${WIKI_HINT_PREFIX}${parts.join('、')}${WIKI_HINT_END}\n\n${text}`
}

export function hasWikiHintNote(text: string): boolean {
  const trimmed = text.trimStart()
  if (!trimmed.startsWith(WIKI_HINT_PREFIX)) return false
  const endIdx = trimmed.indexOf(WIKI_HINT_END, WIKI_HINT_PREFIX.length)
  if (endIdx < 0) return false
  return !trimmed.slice(WIKI_HINT_PREFIX.length, endIdx).includes('\n')
}

export function withoutWikiHintNote(text: string): string {
  if (!hasWikiHintNote(text)) return text
  const trimmed = text.trimStart()
  return trimmed.slice(trimmed.indexOf(WIKI_HINT_END, WIKI_HINT_PREFIX.length) + WIKI_HINT_END.length).trimStart()
}

// Single source of truth for the compact freshness tag shared across MAP.md and MCP wiki_index.
export function formatWikiFreshnessTag(entry: {
  status: WikiPageStatus
  freshness?: WikiFreshness
  changedSources?: readonly string[]
  unverifiedSources?: readonly string[]
  deletedSources?: readonly string[]
}): string {
  const freshness = entry.freshness ?? entry.status
  const deleted = entry.deletedSources?.length ?? 0
  const changed = entry.changedSources?.length ?? 0
  const added = entry.unverifiedSources?.length ?? 0
  if (freshness === 'minor-drift') {
    return changed > 0 ? `[微调: 结构可信 · ${changed} 改]` : '[微调: 结构可信]'
  }
  if (freshness === 'incomplete') {
    const parts = [
      added > 0 ? `+${added} 新` : '+新文件',
      changed > 0 ? `${changed} 微调` : ''
    ].filter(Boolean).join(' · ')
    return `[待补充: 原文准确 · ${parts}]`
  }
  if (freshness === 'stale') {
    const parts = [
      deleted > 0 ? `${deleted} 删` : '',
      changed > 0 ? `${changed} 改` : '',
      added > 0 ? `+${added} 新` : ''
    ].filter(Boolean).join(' · ')
    return parts ? `[需核对: ${parts}]` : '[需核对]'
  }
  return `[${entry.status}]`
}

// Single source of truth for the compact `wiki_index` text returned to agents via MCP
// and mirrored inside Desktop's "AI View" preview.
export function formatWikiIndexText(params: {
  headCommit: string | null
  entries: readonly WikiIndexEntry[]
}): string {
  const populated = params.entries.filter((entry) => entry.status !== 'empty' && entry.status !== 'archived')
  const emptyCount = params.entries.filter((entry) => entry.status === 'empty').length
  if (populated.length === 0) {
    return emptyCount > 0
      ? `当前项目 Wiki 尚无已整理页面（另有 ${emptyCount} 个待整理模块骨架），请直接阅读源码；读完某模块源码后，用 wiki_propose 回写该模块草稿，无需用户另行要求。`
      : '当前项目 Wiki 暂无可查阅页面，请直接阅读源码。'
  }
  const lines = populated.map((entry) => `- ${entry.pageId} ${formatWikiFreshnessTag(entry)} — ${entry.title}：${entry.summary}`)
  const footer = emptyCount > 0 ? `\n（另有 ${emptyCount} 个未整理模块骨架未列出，按需可通过 wiki_propose 补充）` : ''
  return `项目 Wiki 目录（HEAD: ${params.headCommit ?? 'unknown'}，已整理 ${populated.length} 页）：\n${lines.join('\n')}${footer}`
}

export function renderEmptyModuleTemplate(moduleDir: string, sampleFiles: readonly string[], density: WikiDensity): string {
  const fileRows = sampleFiles.length > 0
    ? sampleFiles.slice(0, 8).map((file) => `| \`${file}\` | 待补充职责 |`).join('\n')
    : `| \`${moduleDir}\` | 待补充职责 |`
  const base = [
    '## 定位与边界',
    '',
    `- 模块路径：\`${moduleDir}\`（尚未整理，等待按需汇总或手动补充）。`,
    '',
    '## 关键文件',
    '',
    '| 相对路径 | 职责 |',
    '|---|---|',
    fileRows
  ].join('\n')
  if (density === 'illustrated') {
    return ['## 结构总览', '', '- 尚未生成结构图，刷新本页后自动补充。', '', base].join('\n')
  }
  return base
}
