import { SupportActions } from './ContactAuthor'
import { getLanguage, localized, t, tr } from '../i18n'
import { useEffect, useMemo, useState } from 'react'
import { perform, openTerminal, selectConversation, selectTask, useCore, useHostKey } from '../core-store'
import { HostAway, useHostAway } from './HostAway'
import { HostedTitle } from './HostPicker'
import { setWorktreesOpen, showError } from '../window-store'
import { timeAgo } from '../conversation-state'
import { canPickFolder, pickFolder, canRevealFile, revealFile } from '../desktop-bridge'
import { reasonText, STATUS_LABEL } from '../labels'
import { externalPicked, inventoryPath, formatBytes, sizeText, summarySize, groupWorktrees, pickedAtFirst, worktreeRows, worktreeState, worktreeSummary, type WorktreeGroupId, type WorktreeRow } from '../worktree-groups'
import { cleanWorktrees, continueSizes, forgetHistory, scanWorktrees, refreshWorktrees, useWorktrees, whileCleaning } from '../worktree-store'
import { cleanOneByOne, cleaningOf, type CleanProgress, type RowCleaning } from '../worktree-cleaning'
import { CheckIcon, CloseIcon, FolderIcon, GearIcon, TerminalIcon } from './icons'
import { openHostSettings } from '../front-host'
import { InfoTip } from './InfoTip'
import { Spinner } from './Spinner'
import { projectName, useProjectLocation } from './ProjectPicker'
import { checkCleanWorktree, type OutputPreview, type ManagedWorktree, type AgentTemp, type WorktreeBranchResult } from '@antumi/protocol'
import { askConfirm, askConfirmWithOption } from '../confirm-dialog'
import { joinSemicolons } from '../text-punctuation'
import { coreOf } from '../hosts'
import type { HostKey } from '../../../shared/backend-location'

const GROUP_TEXT: Record<WorktreeGroupId, { title: string; note: string }> = localized(() => ({
  cleanable: { title: t('WorktreeManager.cleanable'), note: t('WorktreeManager.taskCompletedOrCancelledWithNoUncommittedChanges') },
  orphaned: { title: t('WorktreeManager.taskOrConversationNotFound'), note: t('WorktreeManager.taskOrConversationDeletedWorktreeRemains') },
  attention: { title: t('WorktreeManager.needsYourAttention'), note: t('WorktreeManager.cleanupWouldLoseWorkCommitMoveOrDiscard') },
  active: { title: t('ChatTodos.inProgress'), note: t('WorktreeManager.taskUnfinishedOrConversationStillExistsShowingDisk') },
  elsewhere: { title: t('WorktreeManager.elsewhere'), note: t('WorktreeManager.elsewhereNote') },
  storage: { title: t('WorktreeManager.storage'), note: t('WorktreeManager.storageNote') },
  agent: { title: t('WorktreeManager.agentFolder'), note: t('WorktreeManager.agentFolderNote') },
  temp: { title: t('WorktreeManager.temp'), note: t('WorktreeManager.tempNote') }
}))

// How long to show the estimate for the folders just removed.
const FREED_SHOWN_MS = 6_000

const CLEAN_NOTE = () => t('WorktreeManager.branchesAndCommitsAreKeptWorktreesAreRecreated')

// Asks first, then says what was kept and why; what went needs no word. Null when the user declined.
export async function cleanWithConfirm(host: HostKey, paths: readonly string[], subject: string, targets: readonly ManagedWorktree[], onProgress?: (progress: CleanProgress) => void, offerBranchCleanup = false, caution?: string): Promise<CleanProgress | null> {
  if (!coreOf(host).getState().rpc?.features.includes('worktree-safe-clean')) return null
  const byPath = new Map(targets.map((row) => [row.path, row]))
  if (!paths.length || paths.some((path) => {
    const row = byPath.get(path)
    return !row || (row.place ? !row.externalId || !caution || paths.length !== 1 : !row.cleanId)
  })) return null
  const supportsBranches = offerBranchCleanup && coreOf(host).getState().rpc?.features.includes('worktree-branch-clean')
  const kept = supportsBranches ? t('WorktreeManager.branchCleanupConfirmation') : CLEAN_NOTE()
  const note = caution ? `${caution}\n\n${kept}` : kept
  const request = { message: t('WorktreeManager.clean', { subject, CLEAN_NOTE: note }), confirm: t('SettingsPage.cleanup'), danger: true }
  const choice = supportsBranches
    ? await askConfirmWithOption({ ...request, option: { label: t('WorktreeManager.deleteMergedLocalBranches'), checked: false } })
    : await askConfirm(request) ? { option: false } : null
  if (!choice) return null
  const progress = await whileCleaning(host, () => cleanOneByOne(paths, (path) => {
    const row = byPath.get(path)
    return cleanWorktrees(host, [path], choice.option, row?.externalId, row?.cleanId ? [row.cleanId] : undefined)
  }, onProgress))
  if (progress.failed.size > 0) {
    const reasons = [...new Set([...progress.failed.values()].map((reason) => reasonText(reason, reason)))]
    showError(t('WorktreeManager.worktreesWereNotCleaned', { value1: progress.failed.size, value2: joinSemicolons(reasons) }))
  }
  return progress
}

export async function cleanTaskWorktrees(host: HostKey, taskId: string, paths: string[], subject: string) {
  if (!coreOf(host).getState().rpc?.features.includes('worktree-safe-clean')) return
  const rows = await perform(host, (rpc) => rpc.call('worktrees.list', { paths }))
  const task = coreOf(host).getState().tasks[taskId]
  if (!rows || !task) return
  for (const path of paths) {
    const row = rows.find((item) => item.path === path && item.taskId === taskId && !item.place && item.cleanId)
    const blocker = row ? checkCleanWorktree(row, task) : 'worktree-unsafe'
    if (blocker) return showError(reasonText(blocker, blocker))
  }
  await cleanWithConfirm(host, paths, subject, rows)
}

function branchOutcome(branch: WorktreeBranchResult): string {
  switch (branch.reason) {
    case null: return t('WorktreeManager.branchDeleted')
    case 'no-base': return t('WorktreeManager.branchNoBase')
    case 'not-merged': return branch.base ? t('WorktreeManager.branchNotMergedInto', { base: branch.base }) : t('WorktreeManager.branchNotMerged')
    case 'task-active': return t('WorktreeManager.branchTaskActive')
    case 'task-dependency': return t('WorktreeManager.branchTaskDependency')
    case 'archived': return t('WorktreeManager.branchArchived')
    case 'checked-out': return t('WorktreeManager.branchCheckedOut')
    case 'branch-changed': return t('WorktreeManager.branchChanged')
    case 'branch-check-failed': return t('WorktreeManager.branchCheckFailed')
    // A reason from a newer core.
    default: return t('WorktreeManager.branchKept')
  }
}

function RowState({ row, cleaning, failure }: { row: WorktreeRow; cleaning: RowCleaning | undefined; failure: string | undefined }) {
  if (cleaning === 'current') return <span className="worktree-state" data-cleaning><Spinner />{t('WorktreeManager.cleaningRow')}</span>
  if (cleaning === 'removed') return <span className="worktree-state" data-cleaning><CheckIcon />{t('WorktreeManager.cleanedRow')}</span>
  if (failure) {
    const text = t('WorktreeManager.notCleaned', { reason: reasonText(failure, failure) })
    return <span className="worktree-state" data-failed title={text}>{text}<SupportActions error={text} /></span>
  }
  const { text, warn } = worktreeState(row)
  return <span className="worktree-state" title={text} data-warn={warn || undefined}>{text}</span>
}

function CountProgress({ item }: { item: AgentTemp | ManagedWorktree }) {
  if (item.measurementExpired) return <span className="worktree-meta">{t('Storage.expired')}</span>
  return item.measurementDeferred && item.scanned !== undefined
    ? <span className="worktree-meta">{t('Storage.scanned', { count: item.scanned })}</span> : null
}

function Resume({ item, locked }: { item: AgentTemp | ManagedWorktree; locked: boolean }) {
  const host = useHostKey()
  const supported = useCore((s) => s.rpc?.features.includes('storage-progress'))
  if (!item.measurementDeferred || item.counting) return null
  if (supported && (item.measurementId || item.measurementExpired)) return (
    <button type="button" className="button ghost worktree-open" disabled={locked} onClick={() => void continueSizes(host, item)}>{t('Storage.resume')}</button>
  )
  if ('agent' in item) return null
  return <button type="button" className="button ghost worktree-open" disabled={locked} onClick={() => void scanWorktrees(host, { recheck: item })}>{t('Storage.recheck')}</button>
}

function Row({ forget, preview, row, now, checked, onToggle, cleaning, failure, locked, cleanExternal }: { forget?: () => void; preview?: () => void; cleanExternal: () => void; row: WorktreeRow; now: number; checked: boolean | null; onToggle: () => void; cleaning?: RowCleaning; failure?: string; locked: boolean }) {
  const host = useHostKey()
  const { worktree, task, conversation } = row
  const project = projectName(host, worktree.repo ?? worktree.path)
  // A delegated member's worktree goes by the conversation that delegated, which may be gone.
  const parent = useCore((s) => (worktree.agentCall ? s.conversations[worktree.agentCall.parentId] : undefined) ?? null)
  const location = useProjectLocation()
  // One Antumi did not lay out goes by where it is, unless a conversation works in it.
  const title = worktree.place && !conversation ? `${location(worktree.path)}/${projectName(host, worktree.path)}` : task?.title ?? (worktree.agentCall ? (parent ? t('WorktreeManager.delegationOf', { title: parent.title }) : t('WorktreeManager.delegationParentDeleted'))
    : conversation?.title ?? (worktree.conversationId ? t('BrowserPanel.conversation') : t('WorktreeManager.taskOrConversationDeleted')))
  return (
    <li className="worktree-row" data-cleaning={cleaning}>
      <span className="worktree-check">
        {checked !== null && (
          <input type="checkbox" checked={checked} disabled={locked} onChange={onToggle} aria-label={t('WorktreeManager.clean_2235', { value1: title })} />
        )}
      </span>
      <span className="worktree-main">
        <span className="worktree-title" title={worktree.path}>{title}</span>
        <span className="worktree-meta mono" title={worktree.path}>{worktree.path}</span>
        <span className="worktree-meta">
          {[task && STATUS_LABEL[task.status], worktree.agentCall ? t('WorktreeManager.delegation') : worktree.conversationId && t('BrowserPanel.conversation'), worktree.conversationArchived && t('ConversationList.archived'), timeAgo(worktree.touchedAt, now), project, worktree.planning && t('WorktreeManager.planningCheckout')].filter(Boolean).join(' · ')}
        </span>
        <CountProgress item={worktree} />
        {worktree.ignoredPath && <span className="worktree-meta mono" title={worktree.ignoredPath}>{worktree.ignoredPath}</span>}
      </span>
      <span className="worktree-branch mono" title={worktree.path}>{worktree.branch ?? t('WorktreeManager.noBranch')}</span>
      <RowState row={row} cleaning={cleaning} failure={failure} />
      <span className="worktree-size">{sizeText(worktree)}</span>
      <span className="worktree-actions">
        <Resume item={worktree} locked={locked} />
        {forget && <button type="button" disabled={locked} className="button ghost worktree-open" onClick={forget}>{t('Storage.forget')}</button>}
        {preview && <button type="button" disabled={locked} className="button ghost worktree-open" onClick={preview}>{t('Storage.review')}</button>}
        {worktree.place && !row.blocker && (
          <button type="button" className="button ghost worktree-open" disabled={locked} onClick={cleanExternal}>{t('SettingsPage.cleanup')}</button>
        )}
        {task && (
          <button type="button" className="button ghost worktree-open" onClick={() => selectTask(task.id)}>{t('SourceInboxView.openTask')}</button>
        )}
        {worktree.agentCall && parent && (
          <button type="button" className="button ghost worktree-open" onClick={() => selectConversation(parent.id)}>{t('WorktreeManager.openParentConversation')}</button>
        )}
        {worktree.conversationId && !worktree.agentCall && (
          <button type="button" className="button ghost worktree-open" onClick={() => selectConversation(worktree.conversationId ?? null)}>{t('WorktreeManager.openConversation')}</button>
        )}
        <button type="button" className="tool-button" aria-label={t('WorktreeManager.openInTerminal')} data-tooltip={t('WorktreeManager.openInTerminal')} onClick={() => void openTerminal(host, worktree.path)}>
          <TerminalIcon />
        </button>
        {canRevealFile(host) && (
          <button type="button" className="tool-button" aria-label={t('ChatContextMenu.showInFileManager')} data-tooltip={t('ChatContextMenu.showInFileManager')} onClick={() => void revealFile(host, [worktree.path])}>
            <FolderIcon />
          </button>
        )}
      </span>
    </li>
  )
}

function TempGroup({ entries, locked, clean, forget }: { forget: (id: string) => void; entries: AgentTemp[]; locked: boolean; clean: (entry: AgentTemp) => void }) {
  const host = useHostKey()
  if (!entries.length) return null
  return (
    <section className="worktree-group">
      <h3 className="worktree-group-title">{t('Storage.temps')} · {entries.length}</h3>
      <ul className="worktree-list">
        {entries.map((entry) => {
          const state = entry.blocker ? reasonText('temp-' + entry.blocker, entry.blocker) : t('WorktreeManager.cleanable')
          return <li key={entry.id} className="worktree-row">
            <span className="worktree-main">
              <span className="worktree-title mono" title={entry.path}>{entry.path}</span>
              <span className="worktree-meta">{entry.agent ?? t('Storage.legacy')} · {timeAgo(entry.endedAt ?? entry.createdAt, Date.now())}</span>
              <CountProgress item={entry} />
            </span>
            <span className="worktree-branch mono" title={entry.owner ?? entry.sessionId ?? ''}>{entry.owner ?? entry.sessionId}</span>
            <span className="worktree-state" title={state}>{state}</span>
            <span className="worktree-size">{sizeText(entry)}</span>
            <span className="worktree-actions">
              <Resume item={entry} locked={locked} />
              {!entry.agent && <button type="button" disabled={locked} className="button ghost worktree-open" onClick={() => forget(entry.id)}>{t('Storage.forget')}</button>}
              {entry.agent && !entry.blocker && <button type="button" disabled={locked} className="button ghost worktree-open" onClick={() => clean(entry)}>{t('SettingsPage.cleanup')}</button>}
              {canRevealFile(host) && <button type="button" className="tool-button" aria-label={t('ChatContextMenu.showInFileManager')} onClick={() => void revealFile(host, [entry.path])}><FolderIcon /></button>}
            </span>
          </li>
        })}
      </ul>
    </section>
  )
}

// Every worktree Antumi laid out, by what can be done about each, then the projects' others by where
// they are. Nothing goes without asking, and only what loses nothing can be picked.
export function WorktreeManager() {
  const host = useHostKey()
  const { list, external, temps, scanning, stale, truncated, project, scope, after, next, full } = useWorktrees()
  const supported = useCore((s) => s.rpc?.features.includes('agent-temp'))
  const resumable = useCore((s) => s.rpc?.features.includes('storage-progress'))
  const outputs = useCore((s) => s.rpc?.features.includes('worktree-outputs'))
  const [review, setReview] = useState<{ items: OutputPreview[]; row: WorktreeRow } | null>(null)
  const safe = useCore((s) => s.rpc?.features.includes('worktree-safe-clean'))
  // Its computer is out of reach before it told of any: how it stands is all there is to say.
  const untold = useHostAway() !== null && list === null
  const tasks = useCore((s) => s.tasks)
  const conversations = useCore((s) => s.conversations)
  const live = useMemo(() => (list ? worktreeRows([...list, ...external], tasks, conversations) : []), [list, external, tasks, conversations, getLanguage()])
  // While a clean runs the page holds the rows it started from, so each one cleaned can fold away
  // in place even as the list reloads without it.
  const [cleaning, setCleaning] = useState<{ rows: readonly WorktreeRow[]; progress: CleanProgress } | null>(null)
  // Why the last clean left some behind, shown on their rows until the next clean.
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map())
  const [branchResults, setBranchResults] = useState<CleanProgress['branches']>()
  const [freed, setFreed] = useState<number | null>(null)
  const progress = cleaning?.progress
  const rows = cleaning ? cleaning.rows : live
  const remaining = progress ? rows.filter((row) => !progress.removed.has(row.worktree.path)) : rows
  const groups = groupWorktrees(rows)
  const paths = new Set(rows.map((row) => inventoryPath(row.worktree.path)))
  const history = new Map(temps.filter((entry) => !entry.agent).map((entry) => [inventoryPath(entry.path), entry.id]))
  const visible = temps.filter((entry) => entry.agent || !paths.has(inventoryPath(entry.path)))
  const loaded = worktreeSummary(remaining, visible)
  const summary = worktreeSummary(remaining.filter((row) => !row.worktree.place))
  const temporary = worktreeSummary([], visible)
  const others = worktreeSummary(remaining.filter((row) => row.worktree.place))
  // Paths picked or not against how each starts (pickedAtFirst).
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set())
  const [showActive, setShowActive] = useState(false)
  const [busy, setBusy] = useState(false)
  // An agent ending changes no task, so nothing else would say its worktree is free now.
  useEffect(() => refreshWorktrees(host, 0), [host])
  useEffect(() => {
    if (freed === null) return
    const timer = setTimeout(() => setFreed(null), FREED_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [freed])
  const isPicked = (row: WorktreeRow) => !!safe && !row.worktree.place && row.blocker === null && pickedAtFirst(row) !== toggled.has(row.worktree.path)
  const pickedRows = live.filter(isPicked)
  const picked = pickedRows.map((row) => row.worktree.path)
  const now = Date.now()
  const toggle = (worktreePath: string) =>
    setToggled((current) => {
      const next = new Set(current)
      if (!next.delete(worktreePath)) next.add(worktreePath)
      return next
    })
  const clean = async () => {
    const start = live
    setBusy(true)
    setFreed(null)
    const offerBranches = start.some((row) => row.task && row.worktree.branch && !row.worktree.planning && picked.includes(row.worktree.path))
    const done = await cleanWithConfirm(host, picked, t('WorktreeManager.worktrees', { value1: picked.length }), pickedRows.map((row) => row.worktree), (next) => setCleaning({ rows: start, progress: next }), offerBranches)
    setCleaning(null)
    setBusy(false)
    if (!done) return
    setFailures(done.failed)
    setBranchResults(done.branches)
    const bytes = start.reduce((sum, row) => sum + (done.removed.has(row.worktree.path) ? row.worktree.size ?? 0 : 0), 0)
    if (bytes > 0) setFreed(bytes)
  }

  const cleanExternal = async (row: WorktreeRow) => {
    setBusy(true)
    try {
      const { path } = row.worktree
      const caution = t('WorktreeManager.externalCaution', externalPicked([row], Date.now()))
      const done = await cleanWithConfirm(host, [path], path, [row.worktree], undefined, false, caution)
      if (done) setFailures(done.failed)
    } finally { setBusy(false) }
  }
  const preview = async (row: WorktreeRow) => {
    const ticket = row.worktree.externalId ?? row.worktree.cleanId
    if (!ticket) return
    setBusy(true)
    setReview(null)
    try {
      const items = await perform(host, (rpc) => rpc.call('worktrees.previewOutputs', { ticket }))
      if (items) setReview({ items, row })
    } finally { setBusy(false) }
  }
  const cleanOutput = async (item: OutputPreview, row: WorktreeRow) => {
    const { path, source, files, confirmation } = item
    if (!confirmation || !source || !files) return
    const caution = row.worktree.place ? t('WorktreeManager.externalCaution', externalPicked([row], Date.now())) + '\n\n' : ''
    setBusy(true)
    try {
      if (!await askConfirm({ message: caution + t('Storage.confirmOutput', { path, source, files }), confirm: t('SettingsPage.cleanup'), danger: true })) return
      setReview(null)
      const result = await whileCleaning(host, () => perform(host, (rpc) => rpc.call('worktrees.cleanOutput', { confirmation })))
      if (result?.reason) showError(reasonText(result.reason, result.reason))
    } finally { setBusy(false) }
  }
  const cleanTemp = async (entry: AgentTemp) => {
    setBusy(true)
    try {
      if (!await askConfirm({ message: t('Storage.confirm', { path: entry.path }), confirm: t('SettingsPage.cleanup'), danger: true })) return
      const result = await whileCleaning(host, () => perform(host, (rpc) => rpc.call('worktrees.cleanTemp', { id: entry.id })))
      if (result?.reason) showError(reasonText(result.reason, result.reason))
    } finally { setBusy(false) }
  }
  const discover = async (kind: 'project' | 'scope') => {
    const dir = await pickFolder(host, undefined, kind === 'project' ? t('Storage.project') : t('Storage.scope'))
    if (dir) await scanWorktrees(host, kind === 'project' ? { project: dir } : { scope: dir })
  }
  const locked = busy || scanning
  return (
    <section className="worktrees-page" aria-label={t('Storage.title')}>
      <header className="worktrees-header">
        <div className="worktrees-heading">
          <div className="worktree-manager-title">
            <HostedTitle>{t('Storage.title')}</HostedTitle>
            <InfoTip text={t('WorktreeManager.cleanupDeletesOnlyWorktreeDirectories', { CLEAN_NOTE: CLEAN_NOTE() })} />
          </div>
          {list !== null && (
            <p className="worktree-summary muted">
              <span>{tr('WorktreeManager.totalUsedCleanable', { value1: summary.count, value2: summarySize(summary), counting: summary.counting && summary.bytes ? 'yes' : 'no', value4: summary.cleanable })}</span>
              {others.count > 0 && <span>{t('WorktreeManager.othersTotal', { count: others.count, size: summarySize(others), counting: others.counting && others.bytes ? 'yes' : 'no' })}</span>}
              {temporary.count > 0 && <span>{t('Storage.temps')} · {temporary.count} · {summarySize(temporary)}</span>}
              <span>{t('Storage.loaded', { count: loaded.count })} · {summarySize(loaded)}</span>
              <span>{t('Storage.usage', { shared: (loaded.lowerBound ? '≥' : '') + formatBytes(loaded.sharedBytes ?? 0) })}</span>
              {loaded.unknown && <span>{t('Storage.partial')}</span>}
              {loaded.unfinished && <span>{t('Storage.unfinished', { count: loaded.unfinished })}</span>}
            </p>
          )}
        </div>
        {freed !== null && <span className="worktrees-freed" role="status"><CheckIcon />{t('WorktreeManager.freed', { size: formatBytes(freed) })}</span>}
        <button type="button" className="button primary worktrees-clean" data-cleaning={progress ? '' : undefined} disabled={!safe || locked || picked.length === 0} onClick={() => void clean()}>
          {progress
            ? <><Spinner />{t('WorktreeManager.cleaningProgress', { done: progress.removed.size + progress.failed.size, total: progress.total })}</>
            : tr('WorktreeManager.cleanSelected', { value1: picked.length })}
        </button>
        <button type="button" className="tool-button" aria-label={t('WorktreeManager.settings')} data-tooltip={t('WorktreeManager.settings')} onClick={() => openHostSettings(host, 'conversation')}>
          <GearIcon />
        </button>
        <button type="button" className="tool-button" aria-label={t('BackdropPicker.close')} data-tooltip={t('BackdropPicker.close')} onClick={() => setWorktreesOpen(false)}>
          <CloseIcon />
        </button>
      </header>
      <HostAway />
      <div className="worktrees-discovery">
        <button type="button" className="button" disabled={locked} onClick={() => void scanWorktrees(host, { project: null, refresh: true })}>{t('Storage.refresh')}</button>
        {safe && supported && canPickFolder() && <>
          <button type="button" className="button" disabled={locked} onClick={() => void discover('project')}>{t('Storage.project')}</button>
          <button type="button" className="button" disabled={locked} onClick={() => void discover('scope')}>{t('Storage.scope')}</button>
        </>}
        <span role="status">{scanning ? t('Storage.scanning') : stale ? t('Storage.stale') : null}</span>
        {resumable && loaded.unfinished && <button type="button" className="button" disabled={locked || loaded.counting} onClick={() => void continueSizes(host)}>{t('Storage.resumeAll')}</button>}
        {scope && <span className="mono">{t('Storage.legacy')} · {scope}</span>}
        {project && <span className="mono">{project}</span>}
        {!safe && <span>{t('Storage.oldCore')}</span>}
        {full && <span>{t('Storage.full')}</span>}
        {truncated && !full && safe && scope && <button type="button" className="button" disabled={locked} onClick={() => void scanWorktrees(host, { scope, resume: true })}>{t('Storage.truncated')}</button>}
        {after && resumable && <button type="button" className="button" disabled={locked} onClick={() => void scanWorktrees(host, { after })}>{t('Storage.nextTrees')}</button>}
        {next && safe && <button type="button" className="button" disabled={locked} onClick={() => void scanWorktrees(host, { before: next })}>{t('Storage.next')}</button>}
      </div>
      {review && outputs && (
        <section className="worktree-group" aria-live="polite">
          <h3 className="worktree-group-title">{t('Storage.review')} · {review.row.worktree.path}
            <button type="button" className="link-button" onClick={() => setReview(null)}>{t('BackdropPicker.close')}</button>
          </h3>
          <ul className="worktree-list">
            {review.items.map((item) => (
              <li key={item.path} className="worktree-row worktree-output">
                <span className="worktree-main">
                  <span className="mono">{item.path}</span>
                  {item.reason ? <span>{reasonText(item.reason, item.reason)} · {item.blocked}</span>
                    : item.source && item.files && <span>{t('Storage.verified', { source: item.source, files: item.files })}</span>}
                </span>
                {item.confirmation && <button type="button" className="button worktree-actions" disabled={locked || !safe} onClick={() => void cleanOutput(item, review.row)}>{t('SettingsPage.cleanup')}</button>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <TempGroup entries={visible} locked={locked || !safe} forget={(id) => void forgetHistory(host, id)} clean={(entry) => void cleanTemp(entry)} />
      {branchResults && (
        <section className="worktree-group" aria-live="polite" aria-label={t('WorktreeManager.branchResults')}>
          <h3 className="worktree-group-title">{t('WorktreeManager.branchResults')}</h3>
          <ul className="worktree-list">
            {[...branchResults].map(([dir, branch]) => (
              <li key={dir} className="worktree-branch-result" title={dir}>
                <span className="worktree-branch-result-name">{branch.name}</span>
                <span className="worktree-state" data-done={branch.deleted ? '' : undefined}>{branchOutcome(branch)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {list === null ? !untold && !stale && (
        <p className="worktrees-empty muted">{t('DashboardPanel.loading')}</p>
      ) : rows.length === 0 ? !temps.length && (
        <p className="worktrees-empty muted">{t('WorktreeManager.noAntumiWorktrees')}</p>
      ) : (
        groups.map((group) => {
          const collapsed = group.id === 'active' && !showActive
          return (
            <section key={group.id} className="worktree-group" data-place={group.id === 'elsewhere' ? 'elsewhere' : undefined} aria-label={GROUP_TEXT[group.id].title}>
              <h3 className="worktree-group-title">
                {GROUP_TEXT[group.id].title} · {group.rows.filter((row) => !progress?.removed.has(row.worktree.path)).length}
                <span className="muted"> · {GROUP_TEXT[group.id].note}</span>
                {group.id === 'active' && (
                  <button type="button" className="link-button" aria-expanded={!collapsed} onClick={() => setShowActive(!showActive)}>
                    {collapsed ? t('FileSource.expand') : t('ChatPlan.collapse')}
                  </button>
                )}
              </h3>
              {!collapsed && (
                <ul className="worktree-list">
                  {group.rows.map((row) => (
                    <Row
                      key={row.worktree.path}
                      row={row}
                      now={now}
                      checked={!row.worktree.place && row.blocker === null ? isPicked(row) : null}
                      onToggle={() => toggle(row.worktree.path)}
                      cleaning={cleaningOf(progress, row.worktree.path)}
                      failure={progress?.failed.get(row.worktree.path) ?? (progress ? undefined : failures.get(row.worktree.path))}
                      locked={locked}
                      forget={safe && history.has(inventoryPath(row.worktree.path)) ? () => void forgetHistory(host, history.get(inventoryPath(row.worktree.path))!) : undefined}
                      preview={safe && outputs && row.blocker === 'worktree-ignored' ? () => void preview(row) : undefined}
                      cleanExternal={() => void cleanExternal(row)}
                    />
                  ))}
                </ul>
              )}
            </section>
          )
        })
      )}
    </section>
  )
}
