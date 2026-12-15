import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  WIKI_OVERVIEW_PAGE_ID,
  ensureWikiFileCodeSpans,
  formatWikiIndexText,
  inferWikiTopicKind,
  normalizeWikiRepoKey,
  wikiScopeSpanOf,
  wikiSectionOf,
  wikiTargetCharsFor,
  type WikiAutomationMode,
  type WikiDensity,
  type WikiDraft,
  type WikiIndexEntry,
  type WikiIndexResult,
  type WikiLastError,
  type WikiLintReport,
  type WikiPageId,
  type WikiPageRevision,
  type WikiPageSection,
  type WikiPendingQueueItem,
  type WikiReadResult,
  type WikiStats,
  type WikiTopicKind
} from '@antumi/protocol'
import { askConfirm } from '../confirm-dialog'
import { setWikiMaximized, showError, toggleWikiPanel, useCore, useWikiContextRoots } from '../core-store'
import { canPickFolder, canRevealFile, pickFolder, revealFile } from '../desktop-bridge'
import { t } from '../i18n'
import { useReadingStyle } from '../reading-style'
import { ChatMarkdown, ChatRoots } from '../components/ChatMarkdown'
import { ChatPicker, type PickerOption } from '../components/ChatPicker'
import { projectName } from '../components/ProjectPicker'
import { Segmented, Toggle } from '../components/SettingsControls'
import { BookIcon, ChevronDownIcon, CloseIcon, FolderIcon, MaximizeIcon, PencilIcon, RefreshIcon, RestoreIcon } from '../components/icons'
import { WikiModelPicker } from './WikiModelPicker'
import { buildWikiModuleTree, formatModuleBreadcrumb, moduleNodeKindOf, type WikiModuleNodeKind, type WikiModuleTreeNode } from './wiki-module-tree'
import {
  acceptWikiDraft,
  archiveWikiPage,
  captureToWiki,
  clearWikiProject,
  confirmWikiPageRevision,
  dismissWikiPending,
  exportWikiProject,
  fetchWikiDrafts,
  fetchWikiIndex,
  fetchWikiJobState,
  fetchWikiPage,
  fetchWikiPendingQueue,
  fetchWikiRevisions,
  fetchWikiStats,
  pickWikiProject,
  projectAutomationOverrideOf,
  refreshWikiProject,
  rejectWikiDraft,
  resolveActiveWikiProject,
  rollbackWikiPage,
  runWikiLint,
  saveWikiPageManual,
  setWikiProjectConfig,
  useWikiStore,
  useWikiV2Supported
} from './wiki-store'
import './wiki.css'

type WikiTab = 'docs' | 'drafts' | 'stats' | 'settings'
const FOLLOW = '__follow__'
const INDEX_VIEW = '__index__' as const

function statusLabel(status: WikiIndexEntry['status'], freshness?: WikiIndexEntry['freshness']): string {
  if (freshness === 'incomplete') return t('ProjectWiki.statusIncomplete')
  if (freshness === 'minor-drift') return t('ProjectWiki.statusMinorDrift')
  if (status === 'fresh') return t('ProjectWiki.statusFresh')
  if (status === 'stale') return t('ProjectWiki.statusStale')
  if (status === 'archived') return t('ProjectWiki.statusArchived')
  return t('ProjectWiki.statusEmpty')
}

function statusDotAttr(status: WikiIndexEntry['status'], freshness?: WikiIndexEntry['freshness']): string {
  if (freshness === 'incomplete') return 'incomplete'
  if (freshness === 'minor-drift') return 'minor-drift'
  return status
}

function statusPillTone(status: WikiIndexEntry['status'], freshness?: WikiIndexEntry['freshness']): string | undefined {
  if (freshness === 'incomplete') return 'incomplete'
  if (freshness === 'minor-drift') return 'minor'
  if (status === 'fresh') return 'fresh'
  if (status === 'stale') return 'stale'
  if (status === 'archived') return 'danger'
  return undefined
}

function sectionLabel(section: WikiPageSection): string {
  if (section === 'overview') return t('ProjectWiki.sectionOverview')
  if (section === 'modules') return t('ProjectWiki.sectionModules')
  if (section === 'topics') return t('ProjectWiki.sectionTopics')
  return t('ProjectWiki.sectionDecisions')
}

function topicKindLabel(kind: WikiTopicKind | null | undefined): string | null {
  if (kind === 'flow') return t('ProjectWiki.topicFlow')
  if (kind === 'compare') return t('ProjectWiki.topicCompare')
  if (kind === 'convention') return t('ProjectWiki.topicConvention')
  return null
}

function topicKindHint(kind: WikiTopicKind | null | undefined): string {
  if (kind === 'compare') return t('ProjectWiki.topicCompareHint')
  if (kind === 'convention') return t('ProjectWiki.topicConventionHint')
  return t('ProjectWiki.topicFlowHint')
}

function effectiveTopicKind(entry: WikiIndexEntry): WikiTopicKind | null {
  if (wikiSectionOf(entry) !== 'topics') return null
  return entry.topicKind ?? inferWikiTopicKind(`${entry.title}\n${entry.summary}`)
}

function shortDateLabel(at: number): string {
  const d = new Date(at)
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${month}-${day}`
}

const TOPIC_KIND_ORDER: readonly WikiTopicKind[] = ['flow', 'convention', 'compare']

function scopeHintOf(entry: WikiIndexEntry): string | null {
  const pathHint = entry.scopePaths?.[0] ?? entry.parentId ?? null
  if (!pathHint || pathHint === entry.title) return null
  return pathHint
}

function catalogDisplayInfo(entry: WikiIndexEntry): { title: string; sub: string | null } {
  return { title: entry.title.trim(), sub: scopeHintOf(entry) }
}

function matchesCatalogQuery(entry: WikiIndexEntry, query: string): boolean {
  if (!query) return true
  const needle = query.toLowerCase()
  if (entry.title.toLowerCase().includes(needle)) return true
  if (entry.pageId.toLowerCase().includes(needle)) return true
  if (entry.summary.toLowerCase().includes(needle)) return true
  if (entry.parentId?.toLowerCase().includes(needle)) return true
  if (entry.scopePaths?.some((s) => s.toLowerCase().includes(needle))) return true
  return entry.sources.some((s) => s.toLowerCase().includes(needle))
}

function joinRepoPath(projectPath: string, rel: string): string {
  const sep = projectPath.includes('\\') ? '\\' : '/'
  return `${projectPath.replace(/[\\/]+$/, '')}${sep}${rel.replace(/\//g, sep)}`
}

function readTimeLabel(at: number): string {
  return new Date(at).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

type DraftEditEntry = {
  baseCreatedAt: number
  baseMarkdown: string
  value: string
}

export function WikiPanel() {
  const maximized = useCore((s) => s.wikiMaximized)
  const selectedConversationId = useCore((s) => s.selectedConversationId)
  const selectedDiscussionId = useCore((s) => s.selectedDiscussionId)
  const contextRoots = useWikiContextRoots()
  const v2Supported = useWikiV2Supported()
  const readingStyle = useReadingStyle()
  const settings = useWikiStore((s) => s.settings)
  const projects = useWikiStore((s) => s.projects)
  const pickedProjectPath = useWikiStore((s) => s.pickedProjectPath)
  const globalVersion = useWikiStore((s) => s.version)
  const jobs = useWikiStore((s) => s.jobs)

  const enabledProjects = useMemo(() => projects.filter((each) => each.enabled), [projects])
  const contextPrimary = contextRoots[0] ?? null
  const activeProject = useMemo(
    () => resolveActiveWikiProject(projects, contextRoots, pickedProjectPath),
    [contextRoots, pickedProjectPath, projects]
  )

  const activeRepoKey = activeProject?.repoKey ?? null
  const activeProjectEnabled = Boolean(activeProject?.enabled)
  const activeProjectPathForFetch = activeProject?.projectPath ?? null
  const repoVersion = useWikiStore((s) => (activeRepoKey ? (s.repoVersions[activeRepoKey] ?? 0) : 0))
  const draftsVersion = useWikiStore((s) => (activeRepoKey ? (s.repoDraftsVersions[activeRepoKey] ?? 0) : 0))
  const version = globalVersion + repoVersion

  const activeProjectPath = activeProject?.projectPath ?? pickedProjectPath ?? contextPrimary
  const activeRepoKeyRef = useRef<string | null>(activeRepoKey)
  activeRepoKeyRef.current = activeRepoKey
  const indexReqRef = useRef(0)
  const activeJob = activeProject ? jobs[activeProject.repoKey] ?? null : null
  const displayError: WikiLastError | null = useMemo(() => {
    if (activeJob?.running) return null
    if (activeJob?.lastErrorDetail) return activeJob.lastErrorDetail
    if (activeJob?.lastError) {
      return { category: 'model-failed', message: activeJob.lastError, action: activeJob.action, at: Date.now() }
    }
    return activeProject?.lastError ?? null
  }, [activeJob, activeProject])
  const errorSuggestsModelSwitch = displayError !== null && (
    displayError.category === 'model-unsupported' ||
    displayError.category === 'tool-blocked' ||
    displayError.category === 'timeout' ||
    displayError.category === 'invalid-output' ||
    displayError.category === 'model-failed'
  )

  const [tab, setTab] = useState<WikiTab>('docs')
  const [indexData, setIndexData] = useState<WikiIndexResult | null>(null)
  const [selectedPageId, setSelectedPageId] = useState<WikiPageId | typeof INDEX_VIEW | null>(INDEX_VIEW)
  const selectedPageIdRef = useRef<WikiPageId | typeof INDEX_VIEW | null>(selectedPageId)
  selectedPageIdRef.current = selectedPageId
  const [pageData, setPageData] = useState<WikiReadResult | null>(null)
  const [revisions, setRevisions] = useState<WikiPageRevision[]>([])
  const [pendingQueue, setPendingQueue] = useState<WikiPendingQueueItem[]>([])
  const [drafts, setDrafts] = useState<WikiDraft[]>([])
  const [stats, setStats] = useState<WikiStats | null>(null)
  const [lintReport, setLintReport] = useState<WikiLintReport | null>(null)
  const [busyByRepo, setBusyByRepo] = useState<Record<string, number>>({})
  const [notice, setNotice] = useState<string | null>(null)

  const withRepoBusy = useCallback(async <T,>(repoKey: string, fn: () => Promise<T>): Promise<T> => {
    setBusyByRepo((prev) => ({ ...prev, [repoKey]: (prev[repoKey] ?? 0) + 1 }))
    try {
      return await fn()
    } finally {
      setBusyByRepo((prev) => {
        const next = (prev[repoKey] ?? 1) - 1
        if (next <= 0) {
          const copy = { ...prev }
          delete copy[repoKey]
          return copy
        }
        return { ...prev, [repoKey]: next }
      })
    }
  }, [])
  const busy = Boolean(activeRepoKey && (busyByRepo[activeRepoKey] ?? 0) > 0)

  // Collapsible module groups, unfilled folder drawer, archived drawer, and quick filter in the sidebar
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [emptyModulesOpen, setEmptyModulesOpen] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [catalogQuery, setCatalogQuery] = useState('')

  // Inline manual edit state
  const [editing, setEditing] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editSummary, setEditSummary] = useState('')
  const [editMarkdown, setEditMarkdown] = useState('')
  const [sourcesExpanded, setSourcesExpanded] = useState(false)

  // Draft editing & expansion maps keyed by draft.id
  const [draftEdits, setDraftEdits] = useState<Record<string, DraftEditEntry>>({})
  const [expandedDraftIds, setExpandedDraftIds] = useState<Record<string, boolean>>({})
  const [optimizingDraftId, setOptimizingDraftId] = useState<string | null>(null)

  const selectPage = useCallback((nextId: WikiPageId | typeof INDEX_VIEW) => {
    setEditing(false)
    setSourcesExpanded(false)
    setSelectedPageId(nextId)
    setPageData((prev) => (prev && nextId !== INDEX_VIEW && prev.page.pageId === nextId ? prev : null))
    setRevisions((prev) => (nextId !== INDEX_VIEW && selectedPageIdRef.current === nextId ? prev : []))
  }, [])

  const loadIndex = useCallback(async () => {
    const reqId = ++indexReqRef.current
    const targetRepoKey = activeRepoKey
    if (!activeProjectEnabled || !activeProjectPathForFetch || !targetRepoKey) {
      setIndexData(null)
      setPageData(null)
      return
    }
    const found = await fetchWikiIndex(activeProjectPathForFetch)
    if (reqId !== indexReqRef.current || activeRepoKeyRef.current !== targetRepoKey) return
    setIndexData(found)
    if (found && found.entries.length > 0) {
      setSelectedPageId((prev) => {
        if (prev === INDEX_VIEW) return INDEX_VIEW
        if (prev && found.entries.some((e) => e.pageId === prev)) return prev
        return INDEX_VIEW
      })
    } else {
      setSelectedPageId(INDEX_VIEW)
      setPageData(null)
    }
  }, [activeProjectEnabled, activeProjectPathForFetch, activeRepoKey])

  useEffect(() => {
    setEditing(false)
    setNotice(null)
    setLintReport(null)
    setSelectedPageId(INDEX_VIEW)
    setPageData(null)
    setRevisions([])
    setPendingQueue([])
    setIndexData(null)
    setDrafts([])
    setStats(null)
    setSourcesExpanded(false)
    setExpandedDraftIds({})
    setCatalogQuery('')
    if (activeProjectEnabled && activeProjectPathForFetch) {
      void fetchWikiJobState(activeProjectPathForFetch)
    }
  }, [activeRepoKey, activeProjectEnabled, activeProjectPathForFetch])

  useEffect(() => {
    void loadIndex()
  }, [loadIndex, version])

  const selectedPageReady = Boolean(
    activeRepoKey &&
    selectedPageId &&
    selectedPageId !== INDEX_VIEW &&
    indexData &&
    indexData.repoKey === activeRepoKey &&
    indexData.entries.some((e) => e.pageId === selectedPageId)
  )

  useEffect(() => {
    if (!activeProjectEnabled || !activeProjectPathForFetch || !selectedPageId || selectedPageId === INDEX_VIEW) {
      setPageData(null)
      setRevisions([])
      return
    }
    if (!selectedPageReady) {
      return
    }
    let current = true
    const targetRepoKey = activeRepoKey
    const targetPageId = selectedPageId
    void Promise.all([
      fetchWikiPage(activeProjectPathForFetch, targetPageId),
      fetchWikiRevisions(activeProjectPathForFetch, targetPageId)
    ]).then(([res, revs]) => {
      if (!current || activeRepoKeyRef.current !== targetRepoKey || selectedPageIdRef.current !== targetPageId) return
      setPageData(res)
      setRevisions(revs)
    })
    return () => { current = false }
  }, [activeProjectEnabled, activeProjectPathForFetch, activeRepoKey, selectedPageId, selectedPageReady, version])

  useEffect(() => {
    if (!activeProjectEnabled || !activeProjectPathForFetch) { setPendingQueue([]); return }
    let current = true
    const targetRepoKey = activeRepoKey
    void fetchWikiPendingQueue(activeProjectPathForFetch).then((items) => {
      if (current && activeRepoKeyRef.current === targetRepoKey) setPendingQueue(items)
    })
    return () => { current = false }
  }, [activeProjectEnabled, activeProjectPathForFetch, activeRepoKey, draftsVersion, version])

  useEffect(() => {
    if (!activeProjectEnabled || !activeProjectPathForFetch) { setDrafts([]); return }
    let current = true
    const targetRepoKey = activeRepoKey
    void fetchWikiDrafts(activeProjectPathForFetch).then((list) => {
      if (!current || activeRepoKeyRef.current !== targetRepoKey) return
      setDrafts(list)
      // Drop stale local draft edits whenever a draft disappears or is overwritten in the background.
      setDraftEdits((prev) => {
        if (Object.keys(prev).length === 0) return prev
        const byId = new Map(list.map((d) => [d.id, d]))
        let changed = false
        const next: Record<string, DraftEditEntry> = {}
        for (const [id, entry] of Object.entries(prev)) {
          const cur = byId.get(id)
          if (cur && cur.createdAt === entry.baseCreatedAt && cur.proposedMarkdown === entry.baseMarkdown) {
            next[id] = entry
          } else {
            changed = true
          }
        }
        return changed ? next : prev
      })
    })
    return () => { current = false }
  }, [activeProjectEnabled, activeProjectPathForFetch, activeRepoKey, draftsVersion, version])

  useEffect(() => {
    if (!activeProjectEnabled || !activeProjectPathForFetch || tab !== 'stats') return
    let current = true
    const targetRepoKey = activeRepoKey
    void fetchWikiStats(activeProjectPathForFetch).then((res) => {
      if (current && activeRepoKeyRef.current === targetRepoKey) setStats(res)
    })
    return () => { current = false }
  }, [activeProjectEnabled, activeProjectPathForFetch, activeRepoKey, tab, version])

  const projectOptions = useMemo<PickerOption[]>(() => {
    const list: PickerOption[] = []
    if (contextPrimary) {
      list.push({ value: FOLLOW, label: projectName(contextPrimary), description: t('FilesPanel.followsWhatYouLookAt'), icon: <FolderIcon /> })
    }
    const contextKey = contextPrimary ? normalizeWikiRepoKey(contextPrimary) : null
    for (const p of enabledProjects) {
      if (contextKey && p.repoKey === contextKey) continue
      list.push({ value: p.projectPath, label: projectName(p.projectPath), description: p.projectPath, icon: <FolderIcon /> })
    }
    return list
  }, [contextPrimary, enabledProjects])

  const pickerValue = pickedProjectPath === null && contextPrimary
    ? FOLLOW
    : activeProject?.projectPath ?? null

  const groupedSections = useMemo(() => {
    const sections: Record<WikiPageSection, WikiIndexEntry[]> = { overview: [], modules: [], topics: [], decisions: [] }
    for (const entry of indexData?.entries ?? []) {
      if (entry.status === 'archived') continue
      sections[wikiSectionOf(entry)].push(entry)
    }
    sections.decisions.sort((a, b) => b.updatedAt - a.updatedAt)
    sections.topics.sort((a, b) => {
      const ka = effectiveTopicKind(a) ?? 'flow'
      const kb = effectiveTopicKind(b) ?? 'flow'
      const orderDiff = TOPIC_KIND_ORDER.indexOf(ka) - TOPIC_KIND_ORDER.indexOf(kb)
      return orderDiff !== 0 ? orderDiff : b.updatedAt - a.updatedAt
    })
    return sections
  }, [indexData])

  const archivedEntries = useMemo(
    () => (indexData?.entries ?? []).filter((entry) => entry.status === 'archived'),
    [indexData]
  )

  const populatedCount = useMemo(
    () => (indexData?.entries ?? []).filter((entry) => entry.status !== 'empty' && entry.status !== 'archived').length,
    [indexData]
  )

  const trimmedQuery = catalogQuery.trim()
  const filteredCatalog = useMemo(() => {
    const match = (entry: WikiIndexEntry) => matchesCatalogQuery(entry, trimmedQuery)
    const overview = groupedSections.overview.filter(match)
    const topics = groupedSections.topics.filter(match)
    const decisions = groupedSections.decisions.filter(match)
    const archived = archivedEntries.filter(match)
    const populatedModules: WikiIndexEntry[] = []
    const emptyModules: WikiIndexEntry[] = []
    for (const entry of groupedSections.modules) {
      if (!match(entry)) continue
      if (entry.status === 'empty') emptyModules.push(entry)
      else populatedModules.push(entry)
    }
    const distinctTopicKinds = new Set(topics.map((entry) => effectiveTopicKind(entry) ?? 'flow'))
    // Auto-group topics by tag as soon as >= 2 distinct kinds exist (or >= 4 total topics) so different
    // kinds never mix together, while keeping a single kind flat without redundant nesting.
    const topicSubGroups = (distinctTopicKinds.size >= 2 || topics.length >= 4)
      ? TOPIC_KIND_ORDER
          .map((kind) => ({
            kind,
            label: topicKindLabel(kind) ?? kind,
            hint: topicKindHint(kind),
            items: topics.filter((entry) => effectiveTopicKind(entry) === kind)
          }))
          .filter((group) => group.items.length > 0)
      : null
    const treeLabels = {
      rootGroup: t('ProjectWiki.rootModulesGroup'),
      packageEntry: t('ProjectWiki.packageEntrySub'),
      srcRoot: t('ProjectWiki.srcRootSub')
    }
    return {
      overview,
      topics,
      topicSubGroups,
      decisions,
      archived,
      populatedTree: buildWikiModuleTree(populatedModules, treeLabels),
      emptyTree: buildWikiModuleTree(emptyModules, treeLabels),
      emptyCount: emptyModules.length,
      totalMatches: overview.length + populatedModules.length + emptyModules.length + topics.length + decisions.length + archived.length
    }
  }, [archivedEntries, groupedSections, trimmedQuery])

  const pageTitleById = useMemo(() => {
    const map = new Map<string, string>()
    for (const entry of indexData?.entries ?? []) map.set(entry.pageId, entry.title)
    return map
  }, [indexData])

  const visiblePageData = pageData && selectedPageId && selectedPageId !== INDEX_VIEW && pageData.page.pageId === selectedPageId
    ? pageData
    : null

  const startEdit = () => {
    if (!visiblePageData) return
    setEditTitle(visiblePageData.page.title)
    setEditSummary(visiblePageData.page.summary)
    setEditMarkdown(visiblePageData.markdown)
    setEditing(true)
  }

  const saveEdit = async () => {
    if (!activeProject || !visiblePageData) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    const targetPageId = visiblePageData.page.pageId
    await withRepoBusy(targetRepoKey, async () => {
      const saved = await saveWikiPageManual({
        projectPath: targetProjectPath,
        pageId: targetPageId,
        title: editTitle.trim() || visiblePageData.page.title,
        summary: editSummary.trim() || visiblePageData.page.summary,
        sources: visiblePageData.page.sources,
        density: visiblePageData.page.density,
        markdown: editMarkdown
      })
      if (saved && activeRepoKeyRef.current === targetRepoKey && selectedPageIdRef.current === targetPageId) {
        setPageData(saved)
        setEditing(false)
        setNotice(t('ProjectWiki.savedNotice'))
      }
    })
  }

  const triggerRefresh = async (opts?: { pageId?: WikiPageId; condense?: boolean; moduleDir?: string; files?: string[] }): Promise<boolean> => {
    if (!activeProject) return false
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    setNotice(null)
    return await withRepoBusy(targetRepoKey, async () => {
      const res = await refreshWikiProject({ projectPath: targetProjectPath, ...opts })
      if (!res) return false
      if (activeRepoKeyRef.current !== targetRepoKey) return true
      if (res.draftIds.length > 0) {
        setNotice(t('ProjectWiki.draftsCreatedNotice', { count: res.draftIds.length }))
        setTab('drafts')
      } else if (res.updatedPageIds.length > 0) {
        setNotice(t('ProjectWiki.pagesUpdatedNotice', { count: res.updatedPageIds.length }))
        await loadIndex()
      } else {
        setNotice(t('ProjectWiki.nothingStaleNotice'))
      }
      return true
    })
  }

  const optimizeDraft = async (draft: WikiDraft, currentMarkdown: string) => {
    if (!activeProject || busy || activeJob?.running) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    setOptimizingDraftId(draft.id)
    setNotice(null)
    try {
      await withRepoBusy(targetRepoKey, async () => {
        const res = await refreshWikiProject({
          projectPath: targetProjectPath,
          draftId: draft.id,
          condense: true,
          currentMarkdown
        })
        if (res && res.draftIds.length > 0 && activeRepoKeyRef.current === targetRepoKey) {
          // Reload drafts BEFORE clearing local edit overrides so the textarea never flashes old text.
          const fresh = await fetchWikiDrafts(targetProjectPath)
          if (activeRepoKeyRef.current === targetRepoKey) {
            setDrafts(fresh)
            setDraftEdits((prev) => {
              const next = { ...prev }
              delete next[draft.id]
              return next
            })
            setNotice(t('ProjectWiki.draftOptimizedNotice'))
          }
        }
      })
    } finally {
      setOptimizingDraftId((cur) => (cur === draft.id ? null : cur))
    }
  }

  const triggerCapture = async () => {
    if (!activeProject) return
    if (!selectedDiscussionId && !selectedConversationId) {
      showError(t('ProjectWiki.noActiveChatToCapture'))
      return
    }
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    setNotice(null)
    await withRepoBusy(targetRepoKey, async () => {
      const res = await captureToWiki({
        projectPath: targetProjectPath,
        ...(selectedDiscussionId ? { discussionId: selectedDiscussionId } : selectedConversationId ? { conversationId: selectedConversationId } : {})
      })
      if (res?.draftId && activeRepoKeyRef.current === targetRepoKey) {
        setNotice(t('ProjectWiki.capturedToDraftNotice', { pageId: res.targetPageId }))
        setTab('drafts')
      }
    })
  }

  const triggerLint = async () => {
    if (!activeProject) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    await withRepoBusy(targetRepoKey, async () => {
      const report = await runWikiLint(targetProjectPath)
      if (report && activeRepoKeyRef.current === targetRepoKey) {
        setLintReport(report)
        await loadIndex()
      }
    })
  }

  const triggerExport = async () => {
    if (!activeProject) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    await withRepoBusy(targetRepoKey, async () => {
      const dest = canPickFolder() ? await pickFolder(targetProjectPath, t('ProjectWiki.chooseExportFolder')) : null
      if (canPickFolder() && !dest) return
      const res = await exportWikiProject(targetProjectPath, dest ?? undefined)
      if (res && activeRepoKeyRef.current === targetRepoKey) {
        setNotice(res.exportedTo
          ? t('ProjectWiki.exportedToNotice', { count: res.files.length, path: res.exportedTo })
          : t('ProjectWiki.exportedBundleNotice', { count: res.files.length }))
      }
    })
  }

  const revealSource = async (rel: string) => {
    if (!activeProject || !canRevealFile()) return
    const full = joinRepoPath(activeProject.projectPath, rel)
    const ok = await revealFile([full])
    if (!ok) showError(t('ChatMarkdown.fileNotFound', { value1: rel }))
  }

  const openStorageDir = async () => {
    if (!indexData?.storageDir || !canRevealFile()) return
    await revealFile([indexData.storageDir])
  }

  const clearProject = async () => {
    if (!activeProject) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    const ok = await askConfirm({
      message: t('ProjectWiki.clearProjectConfirm', { name: projectName(targetProjectPath) }),
      confirm: t('ProjectWiki.clearProject'),
      danger: true
    })
    if (!ok) return
    await withRepoBusy(targetRepoKey, async () => {
      const cleared = await clearWikiProject(targetProjectPath)
      if (!cleared || activeRepoKeyRef.current !== targetRepoKey) return
      setIndexData(null)
      setPageData(null)
      setRevisions([])
      setPendingQueue([])
      setDrafts([])
      setStats(null)
      setSelectedPageId(INDEX_VIEW)
    })
  }

  const densityOptions: readonly { value: 'inherit' | WikiDensity; label: string }[] = [
    { value: 'inherit', label: t('ProjectWiki.inheritGlobal') },
    { value: 'compact', label: t('ProjectWiki.densityCompact') },
    { value: 'illustrated', label: t('ProjectWiki.densityIllustrated') }
  ]
  const automationOptions: readonly { value: 'inherit' | WikiAutomationMode; label: string }[] = [
    { value: 'inherit', label: t('ProjectWiki.inheritGlobal') },
    { value: 'auto', label: t('ProjectWiki.automationAuto') },
    { value: 'review', label: t('ProjectWiki.automationReview') },
    { value: 'manual', label: t('ProjectWiki.automationManual') }
  ]

  const triggerPendingNow = async (item: WikiPendingQueueItem) => {
    if (!activeProject || busy || activeJob?.running) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    const ok = await triggerRefresh({
      ...(item.targetPageId ? { pageId: item.targetPageId } : {}),
      ...(item.moduleDir ? { moduleDir: item.moduleDir } : {}),
      ...(item.files.length > 0 ? { files: item.files } : {})
    })
    if (!ok) return
    const dismissed = await dismissWikiPending({
      projectPath: targetProjectPath,
      ...(item.targetPageId ? { targetPageId: item.targetPageId } : {}),
      ...(item.moduleDir ? { moduleDir: item.moduleDir } : {})
    })
    if (dismissed && activeRepoKeyRef.current === targetRepoKey) {
      setPendingQueue((prev) => prev.filter((each) => each !== item))
    }
  }

  const triggerDismissPending = async (item: WikiPendingQueueItem) => {
    if (!activeProject || busy) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    await withRepoBusy(targetRepoKey, async () => {
      const dismissed = await dismissWikiPending({
        projectPath: targetProjectPath,
        ...(item.targetPageId ? { targetPageId: item.targetPageId } : {}),
        ...(item.moduleDir ? { moduleDir: item.moduleDir } : {})
      })
      if (dismissed && activeRepoKeyRef.current === targetRepoKey) {
        setPendingQueue((prev) => prev.filter((each) => each !== item))
      }
    })
  }

  const triggerRollback = async () => {
    if (!activeProject || !visiblePageData || revisions.length === 0 || busy) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    const targetPageId = visiblePageData.page.pageId
    const targetRevisionId = revisions[0]!.id
    setNotice(null)
    await withRepoBusy(targetRepoKey, async () => {
      const restored = await rollbackWikiPage({
        projectPath: targetProjectPath,
        pageId: targetPageId,
        revisionId: targetRevisionId
      })
      if (restored && activeRepoKeyRef.current === targetRepoKey && selectedPageIdRef.current === targetPageId) {
        setPageData(restored)
        setRevisions((prev) => prev.filter((r) => r.id !== targetRevisionId))
        setNotice(t('ProjectWiki.rollbackDoneNotice'))
      }
    })
  }

  const triggerConfirmVersion = async () => {
    if (!activeProject || !visiblePageData || revisions.length === 0 || busy) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    const targetPageId = visiblePageData.page.pageId
    setNotice(null)
    await withRepoBusy(targetRepoKey, async () => {
      const ok = await confirmWikiPageRevision(targetProjectPath, targetPageId)
      if (ok && activeRepoKeyRef.current === targetRepoKey && selectedPageIdRef.current === targetPageId) {
        setRevisions([])
        setNotice(t('ProjectWiki.versionConfirmedNotice'))
      }
    })
  }

  const triggerArchive = async () => {
    if (!activeProject || !visiblePageData || busy || activeJob?.running || !v2Supported) return
    if (visiblePageData.page.pageId === WIKI_OVERVIEW_PAGE_ID) return
    const targetRepoKey = activeProject.repoKey
    const targetProjectPath = activeProject.projectPath
    const targetPageId = visiblePageData.page.pageId
    const ok = await askConfirm({
      message: t('ProjectWiki.archivePageConfirm', { title: visiblePageData.page.title }),
      confirm: t('ProjectWiki.archivePage'),
      danger: false
    })
    if (!ok) return
    setNotice(null)
    await withRepoBusy(targetRepoKey, async () => {
      const done = await archiveWikiPage(targetProjectPath, targetPageId)
      if (done && activeRepoKeyRef.current === targetRepoKey) {
        if (selectedPageIdRef.current === targetPageId) {
          setSelectedPageId(INDEX_VIEW)
          setPageData(null)
          setRevisions([])
        }
        setNotice(t('ProjectWiki.pageArchivedNotice'))
        await loadIndex()
      }
    })
  }

  const renderCatalogEntry = (entry: WikiIndexEntry, nested = false, hideTopicTag = false) => {
    const sec = wikiSectionOf(entry)
    const scopeHint = scopeHintOf(entry)
    const display = catalogDisplayInfo(entry)
    const tKind = effectiveTopicKind(entry)
    const topicBadge = topicKindLabel(tKind)
    const scopeSpan = sec === 'topics' || sec === 'decisions' ? wikiScopeSpanOf(entry.sources) : null
    const subText = sec === 'topics'
      ? scopeSpan
      : sec === 'decisions'
      ? [shortDateLabel(entry.updatedAt), scopeSpan].filter(Boolean).join(' · ')
      : display.sub
    return (
      <button
        key={entry.pageId}
        type="button"
        className="wiki-catalog-item"
        data-nested={nested || undefined}
        data-active={selectedPageId === entry.pageId || undefined}
        title={`${entry.title}${scopeSpan ? ` (${scopeSpan})` : scopeHint ? ` (${scopeHint})` : ''} · ${statusLabel(entry.status, entry.freshness)}`}
        onClick={() => selectPage(entry.pageId)}
      >
        <span
          className="wiki-status-dot"
          data-status={statusDotAttr(entry.status, entry.freshness)}
          aria-hidden="true"
        />
        <span className="wiki-catalog-item-text">
          <span className="wiki-catalog-item-title-row">
            {sec === 'topics' && topicBadge && !hideTopicTag && (
              <span className="wiki-catalog-tag" data-kind={tKind ?? 'flow'} title={topicKindHint(tKind)}>{topicBadge}</span>
            )}
            {sec === 'decisions' && (
              <span className="wiki-catalog-tag" data-kind="adr" title={t('ProjectWiki.decisionAdrHint')}>{t('ProjectWiki.decisionBadge')}</span>
            )}
            <span className="wiki-catalog-item-title">{display.title}</span>
          </span>
          {subText && <span className="wiki-catalog-item-sub mono">{subText}</span>}
        </span>
      </button>
    )
  }

  const renderModuleTreeNode = (node: WikiModuleTreeNode, keyPrefix: string): ReactNode => {
    const collapseKey = `${keyPrefix}:${node.key}`
    const collapsed = !trimmedQuery && Boolean(collapsedGroups[collapseKey])
    const toggleCollapse = () => setCollapsedGroups((prev) => ({ ...prev, [collapseKey]: !prev[collapseKey] }))

    // Virtual grouping folder (e.g. "packages/core", "src/main/", or "根目录与顶层")
    if (!node.entry) {
      return (
        <div key={collapseKey} className="wiki-tree-group">
          <button
            type="button"
            className="wiki-tree-folder"
            data-virtual-sub={node.depth > 0 || undefined}
            aria-expanded={!collapsed}
            onClick={toggleCollapse}
          >
            <ChevronDownIcon />
            <span
              className={`wiki-tree-folder-label${node.isLocalizedFolder ? '' : ' mono'}`}
              title={node.fullScopePath ?? node.folderLabel}
            >
              {node.folderLabel}
            </span>
            <span className="wiki-tree-count">{node.count}</span>
          </button>
          {!collapsed && node.children.length > 0 && (
            <div className="wiki-tree-branch" data-depth={Math.min(node.depth + 1, 3)}>
              {node.children.map((child) => renderModuleTreeNode(child, keyPrefix))}
            </div>
          )}
        </div>
      )
    }

    const entry = node.entry
    const hasChildren = node.children.length > 0
    const pathTooltip = node.isCluster && node.fullScopePath
      ? t('ProjectWiki.clusterKindTooltip', { path: node.fullScopePath })
      : node.nodeKind === 'dir' && node.fullScopePath
      ? t('ProjectWiki.dirKindTooltip', { path: node.fullScopePath })
      : (node.fullScopePath ?? '')
    const itemTooltip = `${entry.title}${pathTooltip ? ` (${pathTooltip})` : ''} · ${statusLabel(entry.status, entry.freshness)}`
    const kindLabel = node.nodeKind === 'cluster'
      ? t('ProjectWiki.kindCluster')
      : node.nodeKind === 'dir'
      ? t('ProjectWiki.kindDir')
      : node.nodeKind === 'src-root'
      ? t('ProjectWiki.srcRootSub')
      : null

    const pageButton = (
      <button
        type="button"
        className="wiki-catalog-item wiki-tree-leaf-btn"
        data-active={selectedPageId === entry.pageId || undefined}
        title={itemTooltip}
        onClick={() => selectPage(entry.pageId)}
      >
        <span
          className="wiki-status-dot"
          data-status={statusDotAttr(entry.status, entry.freshness)}
          aria-hidden="true"
        />
        <span className="wiki-catalog-item-text">
          <span className="wiki-catalog-item-title-row">
            <span className="wiki-catalog-item-title">{node.displayTitle}</span>
            {hasChildren && <span className="wiki-tree-count">{node.count - 1}</span>}
          </span>
          {(kindLabel || node.displayPath) && (
            <span className="wiki-catalog-item-sub-row">
              {kindLabel && (
                <span className="wiki-module-kind-tag" data-kind={node.nodeKind}>
                  {kindLabel}
                </span>
              )}
              {node.displayPath && (
                <span className="wiki-catalog-item-sub mono" data-cluster={node.isCluster || undefined}>
                  {node.displayPath}
                </span>
              )}
            </span>
          )}
        </span>
      </button>
    )

    if (!hasChildren) {
      return (
        <div key={collapseKey} className="wiki-tree-node">
          {pageButton}
        </div>
      )
    }

    return (
      <div key={collapseKey} className="wiki-tree-node">
        <div className="wiki-tree-node-row">
          <button
            type="button"
            className="wiki-tree-toggle"
            aria-expanded={!collapsed}
            aria-label={t('ProjectWiki.toggleChildModules')}
            onClick={toggleCollapse}
          >
            <ChevronDownIcon />
          </button>
          {pageButton}
        </div>
        {!collapsed && (
          <div className="wiki-tree-branch" data-depth={Math.min(node.depth + 1, 3)}>
            {node.children.map((child) => renderModuleTreeNode(child, keyPrefix))}
          </div>
        )}
      </div>
    )
  }

  return (
    <aside className="side-panel wiki-panel" aria-label={t('ProjectWiki.panelTitle')} data-maximized={maximized || undefined}>
      <header className="terminal-panel-header files-panel-header">
        <div className="files-panel-where">
          {projectOptions.length > 0 ? (
            <ChatPicker
              label={t('ProjectWiki.pickProject')}
              placement="below"
              value={pickerValue}
              placeholder={activeProjectPath ? projectName(activeProjectPath) : t('ProjectWiki.panelTitle')}
              options={projectOptions}
              onChange={(picked) => pickWikiProject(picked === FOLLOW ? null : picked)}
            />
          ) : (
            <span className="files-panel-name">{activeProjectPath ? projectName(activeProjectPath) : t('ProjectWiki.panelTitle')}</span>
          )}
          {indexData?.headCommit && (
            <span className="files-panel-branch mono" title={indexData.headCommit}>
              {indexData.headCommit.slice(0, 7)}
            </span>
          )}
        </div>
        {activeProject?.enabled && (
          <button
            type="button"
            className="tool-button"
            disabled={busy || activeJob?.running}
            aria-label={t('ProjectWiki.refreshStale')}
            data-tooltip={t('ProjectWiki.refreshStaleTooltip')}
            onClick={() => void triggerRefresh()}
          >
            <RefreshIcon />
          </button>
        )}
        <button
          type="button"
          className="tool-button"
          aria-label={maximized ? t('BrowserSidePanel.restore') : t('BrowserSidePanel.maximize')}
          data-tooltip={maximized ? t('BrowserSidePanel.restore') : t('BrowserSidePanel.maximize')}
          onClick={() => setWikiMaximized(!maximized)}
        >
          {maximized ? <RestoreIcon /> : <MaximizeIcon />}
        </button>
        <button
          type="button"
          className="tool-button"
          aria-label={t('ProjectWiki.hidePanel')}
          data-tooltip={t('ProjectWiki.hidePanel')}
          onClick={toggleWikiPanel}
        >
          <CloseIcon />
        </button>
      </header>

      {!activeProject?.enabled ? (() => {
        const disabledProjects = projects.filter((p) => !p.enabled)
        return (
          <div className="wiki-empty-state">
            <p>{activeProjectPath ? t('ProjectWiki.projectNotEnabledYet', { name: projectName(activeProjectPath) }) : t('ProjectWiki.noEnabledProject')}</p>
            {activeProjectPath ? (
              <button
                type="button"
                className="wiki-btn-primary"
                onClick={() => void setWikiProjectConfig({ projectPath: activeProjectPath, enabled: true })}
              >
                {t('ProjectWiki.enableForThisProject')}
              </button>
            ) : (
              <>
                {disabledProjects.length > 0 && (
                  <div className="wiki-empty-projects">
                    <span className="wiki-field-desc">{t('ProjectWiki.knownProjectsHint')}</span>
                    <div className="wiki-empty-project-list">
                      {disabledProjects.map((proj) => (
                        <div key={proj.repoKey} className="wiki-empty-project-row">
                          <div className="wiki-settings-project-info">
                            <span className="wiki-field-label">{projectName(proj.projectPath)}</span>
                            <span className="wiki-settings-project-path mono" title={proj.projectPath}>{proj.projectPath}</span>
                          </div>
                          <button
                            type="button"
                            className="wiki-btn-primary"
                            onClick={() => {
                              void setWikiProjectConfig({ projectPath: proj.projectPath, enabled: true }).then((saved) => {
                                if (saved) pickWikiProject(proj.projectPath)
                              })
                            }}
                          >
                            {t('ProjectWiki.enableProjectShort')}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {canPickFolder() && (
                  <button
                    type="button"
                    className={disabledProjects.length > 0 ? 'wiki-btn-subtle' : 'wiki-btn-primary'}
                    onClick={() => {
                      void pickFolder().then((picked) => {
                        if (!picked) return
                        void setWikiProjectConfig({ projectPath: picked, enabled: true }).then((saved) => {
                          if (saved) pickWikiProject(picked)
                        })
                      })
                    }}
                  >
                    {disabledProjects.length > 0 ? t('ProjectWiki.pickOtherFolder') : t('ProjectWiki.pickFolderToEnable')}
                  </button>
                )}
              </>
            )}
          </div>
        )
      })() : (
        <>
          <div className="wiki-panel-tabs" role="tablist" aria-label={t('ProjectWiki.panelTitle')}>
            <button type="button" role="tab" className="wiki-tab-btn" aria-selected={tab === 'docs'} onClick={() => setTab('docs')}>
              {t('ProjectWiki.tabDocs')}
              <span className="count">{populatedCount}</span>
            </button>
            <button type="button" role="tab" className="wiki-tab-btn" aria-selected={tab === 'drafts'} onClick={() => setTab('drafts')}>
              {t('ProjectWiki.tabDrafts')}
              {drafts.length > 0 && <span className="count">{drafts.length}</span>}
            </button>
            <button type="button" role="tab" className="wiki-tab-btn" aria-selected={tab === 'stats'} onClick={() => setTab('stats')}>
              {t('ProjectWiki.tabStats')}
            </button>
            <button type="button" role="tab" className="wiki-tab-btn" aria-selected={tab === 'settings'} onClick={() => setTab('settings')}>
              {t('ProjectWiki.tabSettings')}
            </button>
          </div>

          {(activeJob?.running || displayError) && (
            <div className="wiki-panel-job-bar" data-error={Boolean(displayError) || undefined} role="status">
              {activeJob?.running ? (
                <span>{t('ProjectWiki.jobRunning', { action: activeJob.action ?? '' })}</span>
              ) : displayError ? (
                <>
                  <div className="wiki-job-error-body">
                    <span className="wiki-job-error-text">{displayError.message}</span>
                    <span className="wiki-job-error-meta">
                      {t('ProjectWiki.lastErrorMeta', {
                        action: displayError.action ?? 'auto',
                        time: new Date(displayError.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                      })}
                    </span>
                  </div>
                  <div className="wiki-job-error-actions">
                    {errorSuggestsModelSwitch && tab !== 'settings' && (
                      <button type="button" className="wiki-btn-subtle" onClick={() => setTab('settings')}>
                        {t('ProjectWiki.switchSummaryModel')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="wiki-btn-subtle"
                      onClick={() => void setWikiProjectConfig({ projectPath: activeProject.projectPath, clearError: true })}
                    >
                      {t('ProjectWiki.dismissError')}
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          )}
          {activeProject.autoPausedReason && (
            <div className="wiki-panel-job-bar" data-warn="true" role="status">
              <span className="wiki-job-error-text">
                {t('ProjectWiki.autoPausedBanner', { reason: activeProject.autoPausedReason })}
              </span>
              <button
                type="button"
                className="wiki-btn-subtle"
                onClick={() => void setWikiProjectConfig({ projectPath: activeProject.projectPath, resumeAuto: true })}
              >
                {t('ProjectWiki.resumeAutoButton')}
              </button>
            </div>
          )}
          {pendingQueue.length > 0 && !activeJob?.running && (() => {
            const first = pendingQueue[0]!
            const targetName = (first.targetPageId && pageTitleById.get(first.targetPageId)) || first.moduleDir || first.targetPageId || t('ProjectWiki.sectionModules')
            const mins = first.scheduledAt ? Math.max(1, Math.ceil((first.scheduledAt - Date.now()) / 60_000)) : null
            const notesPart = first.noteCount > 0 ? t('ProjectWiki.pendingQueueNotes', { count: first.noteCount }) : ''
            const countdownPart = mins !== null ? t('ProjectWiki.pendingQueueCountdown', { mins }) : ''
            return (
              <div className="wiki-panel-job-bar wiki-pending-bar" role="status">
                <span className="wiki-pending-text">
                  {t('ProjectWiki.pendingQueueSummary', {
                    target: targetName,
                    files: first.files.length,
                    notes: notesPart,
                    countdown: countdownPart
                  })}
                  {pendingQueue.length > 1 && (
                    <span className="wiki-pill">{t('ProjectWiki.pendingQueueMore', { count: pendingQueue.length - 1 })}</span>
                  )}
                </span>
                <div className="wiki-job-error-actions">
                  <button
                    type="button"
                    className="wiki-btn-subtle"
                    disabled={busy}
                    onClick={() => void triggerPendingNow(first)}
                  >
                    {t('ProjectWiki.pendingQueueNow')}
                  </button>
                  <button
                    type="button"
                    className="wiki-btn-subtle"
                    disabled={busy}
                    onClick={() => void triggerDismissPending(first)}
                  >
                    {t('ProjectWiki.pendingQueueDismiss')}
                  </button>
                </div>
              </div>
            )
          })()}
          {notice && (
            <div className="wiki-panel-job-bar" role="status">
              <span>{notice}</span>
            </div>
          )}

          <div className="wiki-panel-body">
            {tab === 'docs' && (
              <div className="wiki-docs-layout">
                <nav className="wiki-catalog" aria-label={t('ProjectWiki.catalogLabel')}>
                  {(indexData?.entries.length ?? 0) >= 8 && (
                    <input
                      type="search"
                      className="wiki-catalog-search"
                      value={catalogQuery}
                      onChange={(e) => setCatalogQuery(e.target.value)}
                      placeholder={t('ProjectWiki.catalogFilterPlaceholder')}
                      aria-label={t('ProjectWiki.catalogFilterPlaceholder')}
                    />
                  )}
                  <button
                    type="button"
                    className="wiki-catalog-item wiki-catalog-overview"
                    data-active={selectedPageId === INDEX_VIEW || undefined}
                    onClick={() => selectPage(INDEX_VIEW)}
                  >
                    <BookIcon />
                    <span className="wiki-catalog-item-title">{t('ProjectWiki.indexViewTitle')}</span>
                  </button>
                  {trimmedQuery && filteredCatalog.totalMatches === 0 && (
                    <div className="wiki-catalog-filter-empty">{t('ProjectWiki.catalogFilterEmpty')}</div>
                  )}
                  {filteredCatalog.overview.length > 0 && (
                    <div className="wiki-catalog-section">
                      <div className="wiki-catalog-group-title">{sectionLabel('overview')}</div>
                      {filteredCatalog.overview.map((entry) => renderCatalogEntry(entry))}
                    </div>
                  )}
                  {(filteredCatalog.populatedTree.length > 0 || filteredCatalog.emptyCount > 0) && (
                    <div className="wiki-catalog-section">
                      <div className="wiki-catalog-group-title">{sectionLabel('modules')}</div>
                      {filteredCatalog.populatedTree.map((node) => renderModuleTreeNode(node, 'pop'))}
                      {filteredCatalog.emptyCount > 0 && (
                        <div className="wiki-tree-group wiki-tree-empty-group">
                          <button
                            type="button"
                            className="wiki-tree-folder"
                            aria-expanded={Boolean(trimmedQuery) || emptyModulesOpen}
                            onClick={() => setEmptyModulesOpen((open) => !open)}
                          >
                            <ChevronDownIcon />
                            <span className="wiki-tree-folder-label">{t('ProjectWiki.emptyModulesGroup', { count: filteredCatalog.emptyCount })}</span>
                          </button>
                          {(Boolean(trimmedQuery) || emptyModulesOpen) && (
                            <div className="wiki-tree-branch" data-depth={1}>
                              {filteredCatalog.emptyTree.map((node) => renderModuleTreeNode(node, 'empty'))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {(!trimmedQuery || filteredCatalog.topics.length > 0) && (
                    <div className="wiki-catalog-section">
                      <div className="wiki-catalog-group-title" title={t('ProjectWiki.topicsSectionTooltip')}>
                        <span>{sectionLabel('topics')}</span>
                        {filteredCatalog.topics.length > 0 && <span className="wiki-tree-count">{filteredCatalog.topics.length}</span>}
                      </div>
                      {filteredCatalog.topics.length === 0 ? (
                        <div className="wiki-catalog-empty-hint">{t('ProjectWiki.topicsEmptyHint')}</div>
                      ) : filteredCatalog.topicSubGroups ? (
                        filteredCatalog.topicSubGroups.map((sub) => (
                          <div key={`topic-${sub.kind}`} className="wiki-tree-subgroup">
                            <div className="wiki-tree-subgroup-head wiki-topic-subhead" title={sub.hint}>
                              <span className="wiki-catalog-tag" data-kind={sub.kind}>{sub.label}</span>
                              <span className="wiki-tree-count">{sub.items.length}</span>
                            </div>
                            {sub.items.map((entry) => renderCatalogEntry(entry, true, true))}
                          </div>
                        ))
                      ) : (
                        filteredCatalog.topics.map((entry) => renderCatalogEntry(entry))
                      )}
                    </div>
                  )}
                  {(!trimmedQuery || filteredCatalog.decisions.length > 0) && (
                    <div className="wiki-catalog-section">
                      <div className="wiki-catalog-group-title" title={t('ProjectWiki.decisionsSectionTooltip')}>
                        <span>{sectionLabel('decisions')}</span>
                        {filteredCatalog.decisions.length > 0 && <span className="wiki-tree-count">{filteredCatalog.decisions.length}</span>}
                      </div>
                      {filteredCatalog.decisions.length === 0 ? (
                        <div className="wiki-catalog-empty-hint">{t('ProjectWiki.decisionsEmptyHint')}</div>
                      ) : (
                        filteredCatalog.decisions.map((entry) => renderCatalogEntry(entry))
                      )}
                    </div>
                  )}
                  {filteredCatalog.archived.length > 0 && (
                    <div className="wiki-tree-group wiki-tree-empty-group">
                      <button
                        type="button"
                        className="wiki-tree-folder"
                        aria-expanded={Boolean(trimmedQuery) || archivedOpen}
                        onClick={() => setArchivedOpen((open) => !open)}
                      >
                        <ChevronDownIcon />
                        <span className="wiki-tree-folder-label">{t('ProjectWiki.archivedModulesGroup', { count: filteredCatalog.archived.length })}</span>
                      </button>
                      {(Boolean(trimmedQuery) || archivedOpen) && (
                        <div className="wiki-tree-children">
                          {filteredCatalog.archived.map((entry) => renderCatalogEntry(entry, true))}
                        </div>
                      )}
                    </div>
                  )}
                </nav>

                <div className="wiki-reader">
                  {selectedPageId === INDEX_VIEW ? (() => {
                    // Match exactly what agents see in wiki_index (populated active pages only).
                    const activeEntries = (indexData?.entries ?? []).filter((entry) => entry.status !== 'empty' && entry.status !== 'archived')
                    const emptyCount = (indexData?.entries ?? []).filter((entry) => entry.status === 'empty').length
                    const rawPreview = formatWikiIndexText({
                      headCommit: indexData?.headCommit ?? null,
                      entries: indexData?.entries ?? []
                    })
                    return (
                      <div className="wiki-reader-inner" style={readingStyle}>
                        <div className="wiki-reader-header">
                          <div className="wiki-reader-title-row">
                            <h3 className="wiki-reader-title">{t('ProjectWiki.indexViewTitle')}</h3>
                            <div className="wiki-meta-row">
                              <span className="wiki-pill">{t('ProjectWiki.indexViewCount', { count: activeEntries.length })}</span>
                              {emptyCount > 0 && (
                                <span className="wiki-pill">{t('ProjectWiki.indexViewEmptyCount', { count: emptyCount })}</span>
                              )}
                              <span className="wiki-pill">{t('ProjectWiki.indexReadCount', { count: indexData?.indexReadCount ?? 0 })}</span>
                              {indexData?.lastIndexReadAt != null && (
                                <span className="wiki-pill" title={new Date(indexData.lastIndexReadAt).toLocaleString()}>
                                  {t('ProjectWiki.lastIndexReadAt', { time: readTimeLabel(indexData.lastIndexReadAt) })}
                                </span>
                              )}
                              {indexData?.headCommit && (
                                <span className="wiki-pill mono" title={indexData.headCommit}>
                                  {indexData.headCommit.slice(0, 7)}
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="wiki-field-desc">{t('ProjectWiki.indexViewDesc')}</span>
                          <div className="wiki-tag-legend">
                            <span className="wiki-tag-legend-item" title={t('ProjectWiki.topicFlowHint')}>
                              <span className="wiki-catalog-tag" data-kind="flow">{t('ProjectWiki.topicFlow')}</span>
                              <span>{t('ProjectWiki.topicFlowHint')}</span>
                            </span>
                            <span className="wiki-tag-legend-item" title={t('ProjectWiki.topicConventionHint')}>
                              <span className="wiki-catalog-tag" data-kind="convention">{t('ProjectWiki.topicConvention')}</span>
                              <span>{t('ProjectWiki.topicConventionHint')}</span>
                            </span>
                            <span className="wiki-tag-legend-item" title={t('ProjectWiki.topicCompareHint')}>
                              <span className="wiki-catalog-tag" data-kind="compare">{t('ProjectWiki.topicCompare')}</span>
                              <span>{t('ProjectWiki.topicCompareHint')}</span>
                            </span>
                            <span className="wiki-tag-legend-item" title={t('ProjectWiki.decisionAdrHint')}>
                              <span className="wiki-catalog-tag" data-kind="adr">{t('ProjectWiki.decisionBadge')}</span>
                              <span>{t('ProjectWiki.decisionAdrHint')}</span>
                            </span>
                          </div>
                        </div>

                        {activeEntries.length === 0 ? (
                          <p className="wiki-empty-state">{t('ProjectWiki.indexViewEmpty')}</p>
                        ) : (
                          (['overview', 'modules', 'topics', 'decisions'] as const).map((sec) => {
                            const list = groupedSections[sec].filter((entry) => entry.status !== 'empty' && entry.status !== 'archived')
                            if (list.length === 0) return null
                            return (
                              <div key={sec} className="wiki-card wiki-index-group">
                                <div className="wiki-index-group-head">{sectionLabel(sec)}</div>
                                {list.map((entry) => {
                                  const scopeHint = sec === 'modules' ? formatModuleBreadcrumb(entry) : scopeHintOf(entry)
                                  const tKind = effectiveTopicKind(entry)
                                  const topicBadge = topicKindLabel(tKind)
                                  const span = sec === 'topics' || sec === 'decisions' ? wikiScopeSpanOf(entry.sources) : null
                                  const statusTone = statusPillTone(entry.status, entry.freshness)
                                  const deletedCount = entry.deletedSources?.length ?? 0
                                  return (
                                    <button
                                      key={entry.pageId}
                                      type="button"
                                      className="wiki-index-row"
                                      onClick={() => selectPage(entry.pageId)}
                                    >
                                      <div className="wiki-index-row-top">
                                        <span className="wiki-status-dot" data-status={statusDotAttr(entry.status, entry.freshness)} aria-hidden="true" />
                                        {sec === 'topics' && topicBadge && (
                                          <span className="wiki-catalog-tag" data-kind={tKind ?? 'flow'} title={topicKindHint(tKind)}>{topicBadge}</span>
                                        )}
                                        {sec === 'decisions' && (
                                          <span className="wiki-catalog-tag" data-kind="adr" title={t('ProjectWiki.decisionAdrHint')}>{t('ProjectWiki.decisionBadge')}</span>
                                        )}
                                        <span className="wiki-field-label">{entry.title}</span>
                                        {(span || scopeHint) && <span className="wiki-index-id mono">{span ?? scopeHint}</span>}
                                        {sec === 'decisions' && (
                                          <span className="wiki-index-id mono">{shortDateLabel(entry.updatedAt)}</span>
                                        )}
                                        <span className="wiki-pill" data-tone={statusTone}>
                                          {statusLabel(entry.status, entry.freshness)}
                                        </span>
                                        {deletedCount > 0 && (
                                          <span className="wiki-pill" data-tone="danger">
                                            {t('ProjectWiki.deletedFilesBadge', { count: deletedCount })}
                                          </span>
                                        )}
                                        {entry.changedSources.length > 0 && (
                                          <span className="wiki-pill" data-tone={entry.status === 'stale' ? 'stale' : 'minor'}>
                                            {entry.status === 'stale'
                                              ? t('ProjectWiki.changedFilesBadge', { count: entry.changedSources.length })
                                              : t('ProjectWiki.minorFilesBadge', { count: entry.changedSources.length })}
                                          </span>
                                        )}
                                        {entry.unverifiedSources.length > 0 && (
                                          <span className="wiki-pill" data-tone={entry.freshness === 'incomplete' ? 'incomplete' : 'stale'}>
                                            {t('ProjectWiki.unverifiedFilesBadge', { count: entry.unverifiedSources.length })}
                                          </span>
                                        )}
                                        <span className="wiki-pill">{t('ProjectWiki.readCount', { count: entry.readCount })}</span>
                                        {entry.lastReadAt !== null && (
                                          <span className="wiki-pill" title={new Date(entry.lastReadAt).toLocaleString()}>
                                            {t('ProjectWiki.lastReadAt', { time: readTimeLabel(entry.lastReadAt) })}
                                          </span>
                                        )}
                                      </div>
                                      <span className="wiki-field-desc">{entry.summary}</span>
                                    </button>
                                  )
                                })}
                              </div>
                            )
                          })
                        )}

                        <details className="wiki-card wiki-index-raw">
                          <summary className="wiki-field-label">{t('ProjectWiki.indexViewRawToggle')}</summary>
                          <pre className="wiki-path-box mono wiki-index-raw-pre">{rawPreview}</pre>
                        </details>
                      </div>
                    )
                  })() : !visiblePageData ? (
                    <p className="wiki-empty-state">{t('ProjectWiki.selectPageHint')}</p>
                  ) : (
                    <div className="wiki-reader-inner" style={readingStyle}>
                      <div className="wiki-reader-header">
                        {wikiSectionOf(visiblePageData.page) === 'modules' && (() => {
                          const crumb = formatModuleBreadcrumb(visiblePageData.page)
                          if (!crumb) return null
                          const kind: Exclude<WikiModuleNodeKind, 'folder'> = moduleNodeKindOf(visiblePageData.page)
                          const kindLabel = kind === 'cluster'
                            ? t('ProjectWiki.kindCluster')
                            : kind === 'dir'
                            ? t('ProjectWiki.kindDir')
                            : kind === 'src-root'
                            ? t('ProjectWiki.srcRootSub')
                            : kind === 'package'
                            ? t('ProjectWiki.packageEntrySub')
                            : null
                          return (
                            <div className="wiki-reader-breadcrumb-row">
                              {kindLabel && <span className="wiki-module-kind-tag" data-kind={kind}>{kindLabel}</span>}
                              <span className="wiki-reader-breadcrumb mono">{crumb}</span>
                            </div>
                          )
                        })()}
                        <div className="wiki-reader-title-row">
                          <h3 className="wiki-reader-title">{visiblePageData.page.title}</h3>
                          <div className="wiki-reader-actions">
                            {!editing && (
                              <>
                                <button
                                  type="button"
                                  className="wiki-btn-subtle"
                                  disabled={busy || activeJob?.running}
                                  data-tooltip={visiblePageData.page.status === 'empty' ? t('ProjectWiki.generatePageTooltip') : t('ProjectWiki.refreshPageTooltip')}
                                  onClick={() => void triggerRefresh({ pageId: visiblePageData.page.pageId })}
                                >
                                  {visiblePageData.page.status === 'empty' ? t('ProjectWiki.generatePage') : t('ProjectWiki.refreshPage')}
                                </button>
                                {v2Supported && visiblePageData.page.status !== 'empty' && visiblePageData.page.status !== 'archived' && visiblePageData.page.pageId !== WIKI_OVERVIEW_PAGE_ID && (
                                  <button
                                    type="button"
                                    className="wiki-btn-subtle"
                                    disabled={busy || activeJob?.running}
                                    data-tooltip={t('ProjectWiki.archivePageTooltip')}
                                    onClick={() => void triggerArchive()}
                                  >
                                    {t('ProjectWiki.archivePage')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="tool-button"
                                  aria-label={t('ProjectWiki.editPage')}
                                  data-tooltip={t('ProjectWiki.editPageTooltip')}
                                  onClick={startEdit}
                                >
                                  <PencilIcon />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="wiki-meta-row">
                          <span
                            className="wiki-pill"
                            data-tone={statusPillTone(visiblePageData.page.status, visiblePageData.page.freshness)}
                          >
                            <span
                              className="wiki-status-dot"
                              data-status={statusDotAttr(visiblePageData.page.status, visiblePageData.page.freshness)}
                              aria-hidden="true"
                            />
                            {statusLabel(visiblePageData.page.status, visiblePageData.page.freshness)}
                          </span>
                          {(visiblePageData.page.deletedSources?.length ?? 0) > 0 && (
                            <span className="wiki-pill" data-tone="danger">
                              {t('ProjectWiki.deletedFilesBadge', { count: visiblePageData.page.deletedSources.length })}
                            </span>
                          )}
                          {visiblePageData.page.changedSources.length > 0 && (
                            <span className="wiki-pill" data-tone={visiblePageData.page.status === 'stale' ? 'stale' : 'minor'}>
                              {visiblePageData.page.status === 'stale'
                                ? t('ProjectWiki.changedFilesBadge', { count: visiblePageData.page.changedSources.length })
                                : t('ProjectWiki.minorFilesBadge', { count: visiblePageData.page.changedSources.length })}
                            </span>
                          )}
                          {visiblePageData.page.unverifiedSources.length > 0 && (
                            <span className="wiki-pill" data-tone={visiblePageData.page.freshness === 'incomplete' ? 'incomplete' : 'stale'}>
                              {t('ProjectWiki.unverifiedFilesBadge', { count: visiblePageData.page.unverifiedSources.length })}
                            </span>
                          )}
                          <span className="wiki-pill">{visiblePageData.page.density === 'illustrated' ? t('ProjectWiki.densityIllustrated') : t('ProjectWiki.densityCompact')}</span>
                          {wikiSectionOf(visiblePageData.page) === 'topics' && (() => {
                            const kind = effectiveTopicKind(visiblePageData.page)
                            const label = topicKindLabel(kind)
                            return label ? <span className="wiki-catalog-tag" data-kind={kind ?? 'flow'} title={topicKindHint(kind)}>{label}</span> : null
                          })()}
                          {wikiSectionOf(visiblePageData.page) === 'decisions' && (
                            <span className="wiki-catalog-tag" data-kind="adr" title={t('ProjectWiki.decisionAdrHint')}>{t('ProjectWiki.decisionBadge')}</span>
                          )}
                          {(wikiSectionOf(visiblePageData.page) === 'topics' || wikiSectionOf(visiblePageData.page) === 'decisions') && (() => {
                            const span = wikiScopeSpanOf(visiblePageData.page.sources)
                            return span ? <span className="wiki-pill mono">{span}</span> : null
                          })()}
                          {visiblePageData.page.lastVerifiedCommit && (
                            <span className="wiki-pill mono" title={visiblePageData.page.lastVerifiedCommit}>
                              {visiblePageData.page.lastVerifiedCommit.slice(0, 7)}
                            </span>
                          )}
                          <span className="wiki-pill">{t('ProjectWiki.readCount', { count: visiblePageData.page.readCount })}</span>
                          {visiblePageData.page.status !== 'empty' && (
                            <span
                              className="wiki-pill mono"
                              data-tone={visiblePageData.markdown.trim().length > wikiTargetCharsFor(visiblePageData.page.density, visiblePageData.page.pageId) ? 'stale' : undefined}
                            >
                              {t('ProjectWiki.charCountBadge', { count: visiblePageData.markdown.trim().length })}
                            </span>
                          )}
                        </div>
                        {visiblePageData.page.sources.length > 0 && (() => {
                          const LIMIT = 6
                          const visible = sourcesExpanded ? visiblePageData.page.sources : visiblePageData.page.sources.slice(0, LIMIT)
                          const hidden = visiblePageData.page.sources.length - visible.length
                          return (
                            <div className="wiki-sources-row">
                              {visible.map((src) => (
                                <button key={src} type="button" className="wiki-source-chip" title={`${src} · ${t('ProjectWiki.sourceChipTooltip')}`} onClick={() => void revealSource(src)}>
                                  {src}
                                </button>
                              ))}
                              {hidden > 0 && (
                                <button type="button" className="wiki-source-chip wiki-source-toggle" onClick={() => setSourcesExpanded(true)}>
                                  {t('ProjectWiki.moreSources', { count: hidden })}
                                </button>
                              )}
                              {sourcesExpanded && visiblePageData.page.sources.length > LIMIT && (
                                <button type="button" className="wiki-source-chip wiki-source-toggle" onClick={() => setSourcesExpanded(false)}>
                                  {t('ProjectWiki.collapseSources')}
                                </button>
                              )}
                            </div>
                          )
                        })()}
                      </div>

                      {visiblePageData.staleWarning && (
                        <div className="wiki-stale-banner" data-tone={visiblePageData.page.freshness === 'incomplete' ? 'incomplete' : undefined}>
                          {visiblePageData.staleWarning}
                        </div>
                      )}
                      {v2Supported && !editing && revisions.length > 0 && (
                        <div className="wiki-revision-bar" role="status">
                          <span className="wiki-revision-text">
                            {t('ProjectWiki.autoUpdateBanner', { time: readTimeLabel(revisions[0]!.createdAt) })}
                          </span>
                          <div className="wiki-job-error-actions">
                            <button
                              type="button"
                              className="wiki-btn-primary"
                              disabled={busy || activeJob?.running}
                              data-tooltip={t('ProjectWiki.confirmCurrentVersionTooltip')}
                              onClick={() => void triggerConfirmVersion()}
                            >
                              {t('ProjectWiki.confirmCurrentVersion')}
                            </button>
                            <button
                              type="button"
                              className="wiki-btn-subtle"
                              disabled={busy || activeJob?.running}
                              data-tooltip={t('ProjectWiki.rollbackTooltip', { title: revisions[0]!.title })}
                              onClick={() => void triggerRollback()}
                            >
                              {t('ProjectWiki.rollbackLatest')}
                            </button>
                          </div>
                        </div>
                      )}
                      {!editing && visiblePageData.page.status !== 'empty' && visiblePageData.markdown.trim().length > wikiTargetCharsFor(visiblePageData.page.density, visiblePageData.page.pageId) && (
                        <div className="wiki-length-warn" role="status">
                          <span className="wiki-length-warn-text">
                            {t('ProjectWiki.lengthWarning', {
                              chars: visiblePageData.markdown.trim().length,
                              target: wikiTargetCharsFor(visiblePageData.page.density, visiblePageData.page.pageId)
                            })}
                          </span>
                          <button
                            type="button"
                            className="wiki-btn-subtle"
                            disabled={busy || activeJob?.running}
                            data-tooltip={t('ProjectWiki.aiOptimizeTooltip')}
                            onClick={() => void triggerRefresh({ pageId: visiblePageData.page.pageId, condense: true })}
                          >
                            {t('ProjectWiki.aiOptimize')}
                          </button>
                        </div>
                      )}

                      {editing ? (
                        <div className="wiki-editor-box">
                          <input className="wiki-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} placeholder={t('ProjectWiki.pageTitle')} />
                          <input className="wiki-input" value={editSummary} onChange={(e) => setEditSummary(e.target.value)} placeholder={t('ProjectWiki.pageSummary')} />
                          <textarea className="wiki-textarea" spellCheck={false} value={editMarkdown} onChange={(e) => setEditMarkdown(e.target.value)} />
                          <div className="wiki-reader-actions">
                            <button type="button" className="wiki-btn-primary" disabled={busy} onClick={() => void saveEdit()}>{t('ProjectWiki.save')}</button>
                            <button type="button" className="wiki-btn-subtle" onClick={() => setEditing(false)}>{t('ProjectWiki.cancel')}</button>
                          </div>
                        </div>
                      ) : (
                        <div className="wiki-markdown-body">
                          <ChatRoots.Provider value={[activeProject.projectPath]}>
                            <ChatMarkdown text={ensureWikiFileCodeSpans(visiblePageData.markdown, visiblePageData.page.sources)} />
                          </ChatRoots.Provider>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {tab === 'drafts' && (
              <div className="wiki-scroll-section">
                <div className="wiki-scroll-inner">
                {drafts.length === 0 ? (
                  <div className="wiki-empty-state">
                    <p className="wiki-empty-title">{t('ProjectWiki.noPendingDrafts')}</p>
                    <p className="wiki-field-desc">{t('ProjectWiki.noPendingDraftsHint')}</p>
                  </div>
                ) : (
                  drafts.map((draft) => {
                    const editEntry = draftEdits[draft.id]
                    const edited = editEntry && editEntry.baseCreatedAt === draft.createdAt && editEntry.baseMarkdown === draft.proposedMarkdown
                      ? editEntry.value
                      : draft.proposedMarkdown
                    const isExpanded = Boolean(expandedDraftIds[draft.id])
                    return (
                      <div key={draft.id} className="wiki-card wiki-draft-card">
                        <div className="wiki-card-head">
                          <div className="wiki-draft-title-group">
                            <strong>{draft.title}</strong>
                            <span className="wiki-index-id mono">{draft.targetPageId}</span>
                          </div>
                          <div className="wiki-meta-row">
                            <span className="wiki-pill">{draft.action === 'create' ? t('ProjectWiki.actionCreate') : t('ProjectWiki.actionUpdate')}</span>
                            <span className="wiki-pill">{draft.origin}</span>
                            {draft.modelUsed && <span className="wiki-pill mono">{draft.modelUsed}</span>}
                            <span
                              className="wiki-pill mono"
                              data-tone={edited.trim().length > wikiTargetCharsFor(draft.density, draft.targetPageId) ? 'stale' : undefined}
                            >
                              {t('ProjectWiki.charCountBadge', { count: edited.trim().length })}
                            </span>
                            {draft.tainted && <span className="wiki-pill" data-tone="stale">{t('ProjectWiki.taintedWarningBadge')}</span>}
                          </div>
                        </div>
                        {draft.summary && <p className="wiki-draft-summary">{draft.summary}</p>}
                        {draft.tainted && <div className="wiki-stale-banner">{t('ProjectWiki.taintedReviewNote')}</div>}
                        {edited.trim().length > wikiTargetCharsFor(draft.density, draft.targetPageId) && (
                          <div className="wiki-length-warn" role="status">
                            <span className="wiki-length-warn-text">
                              {t('ProjectWiki.lengthWarning', {
                                chars: edited.trim().length,
                                target: wikiTargetCharsFor(draft.density, draft.targetPageId)
                              })}
                            </span>
                            <button
                              type="button"
                              className="wiki-btn-subtle"
                              disabled={busy || activeJob?.running}
                              data-tooltip={t('ProjectWiki.aiOptimizeTooltip')}
                              onClick={() => void optimizeDraft(draft, edited)}
                            >
                              {optimizingDraftId === draft.id ? t('ProjectWiki.aiOptimizing') : t('ProjectWiki.aiOptimize')}
                            </button>
                          </div>
                        )}
                        {draft.changedSections.length > 0 && (
                          <ul className="wiki-draft-changes">
                            {draft.changedSections.map((sec) => (
                              <li key={sec}>{sec}</li>
                            ))}
                          </ul>
                        )}
                        {isExpanded && (
                          <div className="wiki-draft-editor-wrap">
                            <textarea
                              className="wiki-textarea"
                              spellCheck={false}
                              readOnly={optimizingDraftId === draft.id}
                              value={edited}
                              onChange={(e) => setDraftEdits((prev) => ({
                                ...prev,
                                [draft.id]: {
                                  baseCreatedAt: draft.createdAt,
                                  baseMarkdown: draft.proposedMarkdown,
                                  value: e.target.value
                                }
                              }))}
                            />
                            {draft.previousMarkdown && (
                              <details>
                                <summary className="wiki-override-label">{t('ProjectWiki.viewPreviousVersion')}</summary>
                                <pre className="wiki-textarea wiki-draft-prev-pre">{draft.previousMarkdown}</pre>
                              </details>
                            )}
                          </div>
                        )}
                        <div className="wiki-reader-actions wiki-draft-actions">
                          <button
                            type="button"
                            className="wiki-btn-primary"
                            disabled={busy}
                            data-tooltip={t('ProjectWiki.acceptDraftTooltip')}
                            onClick={async () => {
                              const targetRepoKey = activeProject.repoKey
                              await withRepoBusy(targetRepoKey, async () => {
                                const saved = await acceptWikiDraft({ draftId: draft.id, editedMarkdown: edited })
                                if (saved && activeRepoKeyRef.current === targetRepoKey) {
                                  setSelectedPageId(saved.page.pageId)
                                  setPageData(saved)
                                  setRevisions([])
                                  setTab('docs')
                                  setNotice(t('ProjectWiki.draftAcceptedNotice'))
                                }
                              })
                            }}
                          >
                            {t('ProjectWiki.acceptDraft')}
                          </button>
                          <button
                            type="button"
                            className="wiki-btn-subtle"
                            onClick={() => setExpandedDraftIds((prev) => ({ ...prev, [draft.id]: !prev[draft.id] }))}
                          >
                            {isExpanded ? t('ProjectWiki.draftCollapseEditor') : t('ProjectWiki.draftExpandEditor')}
                          </button>
                          <button
                            type="button"
                            className="wiki-btn-subtle"
                            disabled={busy || activeJob?.running}
                            data-tooltip={t('ProjectWiki.aiOptimizeTooltip')}
                            onClick={() => void optimizeDraft(draft, edited)}
                          >
                            {optimizingDraftId === draft.id ? t('ProjectWiki.aiOptimizing') : t('ProjectWiki.aiOptimize')}
                          </button>
                          <button
                            type="button"
                            className="wiki-btn-subtle"
                            disabled={busy}
                            data-tooltip={t('ProjectWiki.rejectDraftTooltip')}
                            onClick={async () => {
                              const targetRepoKey = activeProject.repoKey
                              await withRepoBusy(targetRepoKey, async () => {
                                await rejectWikiDraft(draft.id)
                              })
                            }}
                          >
                            {t('ProjectWiki.rejectDraftNeverRepeat')}
                          </button>
                        </div>
                      </div>
                    )
                  })
                )}
                </div>
              </div>
            )}

            {tab === 'stats' && (
              <div className="wiki-scroll-section">
                <div className="wiki-scroll-inner">
                {stats && (
                  <div className="wiki-stats-grid">
                    <div className="wiki-stat-tile">
                      <span className="wiki-stat-value">{stats.populatedPages} / {stats.totalPages}</span>
                      <span className="wiki-stat-label">{t('ProjectWiki.statPopulated')}</span>
                    </div>
                    <div className="wiki-stat-tile">
                      <span className="wiki-stat-value">{stats.stalePages}</span>
                      <span className="wiki-stat-label">{t('ProjectWiki.statStale')}</span>
                    </div>
                    <div className="wiki-stat-tile">
                      <span className="wiki-stat-value">{stats.fileReads} / {stats.totalReads}</span>
                      <span className="wiki-stat-label">{t('ProjectWiki.statFileReads')}</span>
                    </div>
                    <div className="wiki-stat-tile">
                      <span className="wiki-stat-value">
                        {stats.hintsShown > 0
                          ? `${Math.round((stats.hintsFollowed / stats.hintsShown) * 100)}% (${stats.hintsFollowed}/${stats.hintsShown})`
                          : '—'}
                      </span>
                      <span className="wiki-stat-label">{t('ProjectWiki.statHintFollowRate')}</span>
                    </div>
                    <div className="wiki-stat-tile">
                      <span className="wiki-stat-value">
                        {stats.acceptedDrafts + stats.rejectedDrafts > 0
                          ? `${Math.round((stats.acceptedDrafts / (stats.acceptedDrafts + stats.rejectedDrafts)) * 100)}%`
                          : '—'}
                      </span>
                      <span className="wiki-stat-label">{t('ProjectWiki.statAcceptance')}</span>
                    </div>
                    <div className="wiki-stat-tile">
                      <span className="wiki-stat-value">
                        {settings.dailyAutoLimit === 0
                          ? `${activeProject.autoRunsToday} / ${t('ProjectWiki.dailyAutoLimitUnlimited')}`
                          : `${activeProject.autoRunsToday} / ${settings.dailyAutoLimit}`}
                      </span>
                      <span className="wiki-stat-label">{t('ProjectWiki.statAutoRunsToday')}</span>
                    </div>
                  </div>
                )}

                <div className="wiki-card wiki-action-list">
                  <div className="wiki-action-row">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.captureActionTitle')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.captureActionDesc')}</span>
                    </div>
                    <button
                      type="button"
                      className="wiki-btn-subtle"
                      disabled={busy || activeJob?.running}
                      onClick={() => void triggerCapture()}
                    >
                      {t('ProjectWiki.captureActionButton')}
                    </button>
                  </div>
                  <div className="wiki-action-row">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.lintActionTitle')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.lintActionDesc')}</span>
                    </div>
                    <button
                      type="button"
                      className="wiki-btn-subtle"
                      disabled={busy}
                      onClick={() => void triggerLint()}
                    >
                      {t('ProjectWiki.lintActionButton')}
                    </button>
                  </div>
                  <div className="wiki-action-row">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.exportActionTitle')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.exportActionDesc')}</span>
                    </div>
                    <button
                      type="button"
                      className="wiki-btn-subtle"
                      disabled={busy}
                      onClick={() => void triggerExport()}
                    >
                      {t('ProjectWiki.exportActionButton')}
                    </button>
                  </div>
                </div>

                {stats && stats.heatCandidates.length > 0 && (
                  <div className="wiki-card">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.heatCandidatesTitle')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.heatCandidatesDesc')}</span>
                    </div>
                    <div className="wiki-action-list">
                      {stats.heatCandidates.map((cand) => (
                        <div key={cand.moduleDir} className="wiki-action-row">
                          <div className="wiki-action-text">
                            <span className="mono wiki-field-label">{cand.moduleDir}</span>
                            <span className="wiki-field-desc">
                              {t('ProjectWiki.heatCandidateMeta', { reads: cand.readSessions, edits: cand.editSessions, score: cand.score })}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="wiki-btn-subtle"
                            disabled={busy || activeJob?.running}
                            onClick={() => void triggerRefresh({ moduleDir: cand.moduleDir, files: cand.files })}
                          >
                            {t('ProjectWiki.generateModule')}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {lintReport && (
                  <div className="wiki-card">
                    <strong>{t('ProjectWiki.lintResultTitle', { pages: lintReport.checkedPages, issues: lintReport.issues.length })}</strong>
                    {(lintReport.addedPages > 0 || lintReport.addedFiles > 0) && (
                      <span className="wiki-override-label">
                        {t('ProjectWiki.lintSyncedSummary', { pages: lintReport.addedPages, files: lintReport.addedFiles })}
                      </span>
                    )}
                    {lintReport.issues.length === 0 ? (
                      <span className="wiki-override-label">{t('ProjectWiki.lintClean')}</span>
                    ) : (
                      lintReport.issues.map((issue, i) => (
                        <div key={`${issue.pageId}-${issue.kind}-${i}`} className="wiki-meta-row">
                          <span className="wiki-pill" data-tone={issue.detail.startsWith('待补充') ? 'incomplete' : 'stale'}>{issue.pageId}</span>
                          <span>{issue.detail}</span>
                        </div>
                      ))
                    )}
                  </div>
                )}
                </div>
              </div>
            )}

            {tab === 'settings' && (
              <div className="wiki-scroll-section">
                <div className="wiki-scroll-inner">
                <div className="wiki-card wiki-settings-list">
                  <div className="wiki-setting-row">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.enableForThisProject')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.enableForThisProjectDesc')}</span>
                    </div>
                    <Toggle
                      labelId="wiki-panel-enable"
                      checked={activeProject.enabled}
                      onChange={(next) => void setWikiProjectConfig({ projectPath: activeProject.projectPath, enabled: next })}
                    />
                  </div>
                  <div className="wiki-setting-field">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.summaryModel')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.summaryModelDesc')}</span>
                    </div>
                    <WikiModelPicker
                      value={activeProject.model}
                      allowInherit
                      onChange={(model) => void setWikiProjectConfig({ projectPath: activeProject.projectPath, model })}
                    />
                  </div>
                  <div className="wiki-setting-field">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.density')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.densityDesc')}</span>
                    </div>
                    <Segmented<'inherit' | WikiDensity>
                      labelId="wiki-panel-density"
                      value={activeProject.density ?? 'inherit'}
                      options={densityOptions}
                      onChange={(picked) => void setWikiProjectConfig({
                        projectPath: activeProject.projectPath,
                        density: picked === 'inherit' ? null : picked
                      })}
                    />
                  </div>
                  <div className="wiki-setting-field">
                    <div className="wiki-action-text">
                      <span className="wiki-field-label">{t('ProjectWiki.automationModeLabel')}</span>
                      <span className="wiki-field-desc">{t('ProjectWiki.automationModeDesc')}</span>
                    </div>
                    <Segmented<'inherit' | WikiAutomationMode>
                      labelId="wiki-panel-auto"
                      value={projectAutomationOverrideOf(activeProject)}
                      options={automationOptions}
                      onChange={(picked) => void setWikiProjectConfig({
                        projectPath: activeProject.projectPath,
                        automationMode: picked === 'inherit' ? null : picked,
                        writePolicy: picked === 'inherit' ? null : (picked === 'auto' ? 'auto-fact' : 'draft'),
                        autoMaintain: picked === 'inherit' ? null : (picked === 'manual' ? 'off' : 'on-edit')
                      })}
                    />
                  </div>
                </div>

                <div className="wiki-card">
                  <div className="wiki-action-text">
                    <span className="wiki-field-label">{t('ProjectWiki.storageGroupTitle')}</span>
                    <span className="wiki-field-desc">{t('ProjectWiki.storageGroupDesc')}</span>
                  </div>
                  {indexData?.storageDir && (
                    <div className="wiki-path-box mono" title={indexData.storageDir}>{indexData.storageDir}</div>
                  )}
                  <div className="wiki-button-bar">
                    {indexData?.storageDir && canRevealFile() && (
                      <button
                        type="button"
                        className="wiki-btn-subtle"
                        data-tooltip={t('ProjectWiki.openStorageFolderTooltip')}
                        onClick={() => void openStorageDir()}
                      >
                        <FolderIcon />
                        {t('ProjectWiki.openStorageFolder')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="wiki-btn-danger"
                      data-tooltip={t('ProjectWiki.clearProjectTooltip')}
                      onClick={() => void clearProject()}
                    >
                      {t('ProjectWiki.clearProject')}
                    </button>
                  </div>
                </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </aside>
  )
}
