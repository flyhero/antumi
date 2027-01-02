import { t } from './i18n'
import { reasonText } from './labels'
import { checkCleanWorktree, type AgentTemp, type Conversation, type ManagedWorktree, type Task, type WorktreeCleanBlocker, type WorktreePlace } from '@antumi/protocol'

export type WorktreeRow = { worktree: ManagedWorktree; task: Task | null; conversation: Conversation | null; blocker: WorktreeCleanBlocker | null }

// Cleanable: a finished task's or an archived conversation's, safe to go. Orphaned: its task or
// conversation was deleted, the easiest to forget. Attention: holds something only the user can
// decide on. Active: its task is under way, or its conversation is in use. The rest hold what
// Antumi did not lay out, by where it is.
export type WorktreeGroupId = 'cleanable' | 'orphaned' | 'attention' | 'active' | WorktreePlace
export type WorktreeGroup = { id: WorktreeGroupId; rows: WorktreeRow[] }

export const GROUP_ORDER: readonly WorktreeGroupId[] = ['cleanable', 'orphaned', 'attention', 'active', 'elsewhere', 'storage', 'agent', 'temp']

export function worktreeRows(
  worktrees: readonly ManagedWorktree[],
  tasks: Readonly<Record<string, Task>>,
  conversations: Readonly<Record<string, Conversation>> = {}
): WorktreeRow[] {
  return worktrees.map((worktree) => {
    const task = worktree.taskId ? (tasks[worktree.taskId] ?? null) : null
    const conversation = worktree.conversationId ? (conversations[worktree.conversationId] ?? null) : null
    return { worktree, task, conversation, blocker: checkCleanWorktree(worktree, task) }
  })
}

function groupOf(row: WorktreeRow): WorktreeGroupId {
  if (row.worktree.place) return row.worktree.place
  if (row.blocker === 'conversation-open' || row.blocker === 'delegation-open') return 'active'
  // A delegation's worktree is its call's, cleanable once that ended, whether or not the caller is still there.
  if (!row.task && !row.worktree.agentCall && !row.worktree.conversationArchived) return 'orphaned'
  if (row.blocker === 'task-active') return 'active'
  return row.blocker ? 'attention' : 'cleanable'
}

// Oldest first within each: the longer one has lain untouched, the likelier it is forgotten.
export function groupWorktrees(rows: readonly WorktreeRow[]): WorktreeGroup[] {
  const sorted = [...rows].sort((a, b) => a.worktree.touchedAt - b.worktree.touchedAt)
  return GROUP_ORDER.map((id) => ({ id, rows: sorted.filter((row) => groupOf(row) === id) })).filter((group) => group.rows.length > 0)
}

export type WorktreeSummary = { count: number; bytes: number; sharedBytes?: number; lowerBound?: boolean; counting: boolean; cleanable: number; unknown?: boolean; unfinished?: number }

// Interpret paths on the host that owns them, including a Windows core used from macOS.
export function inventoryPath(value: string): string {
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value)) return value.replace(/\/+$/, '') || '/'
  return value.replaceAll('\\', '/').replace(/([^/])\/+/g, '$1/').replace(/\/+$/, '').toLowerCase()
}

// A nested checkout is a separate item, but its parent already includes its bytes.
export function worktreeSummary(rows: readonly WorktreeRow[], temps: readonly AgentTemp[] = []): WorktreeSummary {
  const items = new Map<string, Pick<ManagedWorktree, 'sharedBytes' | 'sharedLinks'> & {
    size: number | null; cleanable: boolean; counting: boolean; deferred: boolean; incomplete: boolean
  }>()
  const add = (item: AgentTemp | ManagedWorktree, cleanable: boolean) => {
    const key = inventoryPath(item.path)
    const previous = items.get(key)
    if (previous && 'agent' in item && item.agent === null) return
    items.set(key, {
      sharedBytes: item.sharedBytes, sharedLinks: item.sharedLinks,
      size: item.measurementDeferred ? null : item.size ?? previous?.size ?? null,
      deferred: !!item.measurementDeferred,
      incomplete: item.measurementIncomplete ?? !!item.measurementUnsafe,
      cleanable: !previous && cleanable,
      counting: !!previous?.counting || (item.counting ?? item.size === null)
    })
  }
  for (const row of rows) add(row.worktree, !row.blocker)
  for (const temp of temps) add(temp, !!temp.agent && !temp.blocker)
  let unfinished = 0
  let bytes = 0
  const shared = new Map<string, number>()
  let largest = 0
  let lowerBound = false
  let cleanable = 0
  let counting = false
  let unknown = false
  for (const [key, item] of items) {
    if (item.deferred) unfinished++
    if (item.cleanable) cleanable++
    if (item.counting) counting = true
    if (item.size === null && !item.counting) unknown = true
    let nested = false
    for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) {
      if (items.get(key.slice(0, i))?.size != null) { nested = true; break }
    }
    if (nested || item.size === null) continue
    if (item.incomplete) lowerBound = true
    bytes += item.size
    if (item.sharedBytes) {
      largest = Math.max(largest, item.sharedBytes)
      let indexed = 0
      for (const [id, amount] of item.sharedLinks ?? []) {
        indexed += amount
        shared.set(id, amount)
      }
      if (indexed < item.sharedBytes) lowerBound = true
    }
  }
  // The largest shared set and the union of identified files are both
  // lower bounds when a checkout exceeds the per-row wire budget.
  const sharedBytes = Math.max(largest, [...shared.values()].reduce((sum, value) => sum + value, 0))
  return { count: items.size, bytes: bytes + sharedBytes, counting, cleanable,
    ...(sharedBytes ? { sharedBytes } : {}), ...(lowerBound ? { lowerBound } : {}), ...(unknown ? { unknown } : {}), ...(unfinished ? { unfinished } : {}) }
}

export function summarySize(summary: WorktreeSummary): string {
  if (summary.bytes || (!summary.counting && !summary.unknown)) {
    return (summary.lowerBound || summary.unknown || summary.counting ? '≥' : '') + formatBytes(summary.bytes)
  }
  return summary.counting ? t('Storage.counting') : t('Storage.unknown')
}

export function sizeText(item: Pick<ManagedWorktree, 'size' | 'sharedBytes' | 'counting' | 'partialBytes' | 'measurementDeferred' | 'measurementUnsafe' | 'measurementIncomplete'>): string {
  if (item.measurementDeferred && item.partialBytes !== undefined) return '≥' + formatBytes(item.partialBytes)
  if (item.counting ?? item.size === null) return t('Storage.counting')
  const incomplete = item.measurementIncomplete ?? item.measurementUnsafe
  return item.size === null ? t('Storage.unknown') : (incomplete ? '≥' : '') + formatBytes(item.size + (item.sharedBytes ?? 0))
}

// Whether cleaning takes it unless the user says otherwise. Not one Antumi did not lay out: an
// agent may be at work in it from a conversation elsewhere, which Antumi cannot tell.
export function pickedAtFirst(row: WorktreeRow): boolean {
  return row.blocker === null && !row.worktree.place
}

const RECENT_MS = 24 * 60 * 60 * 1000

// Of the worktrees picked, how many Antumi did not lay out, and how many of those were touched lately.
export function externalPicked(rows: readonly WorktreeRow[], now: number): { count: number; recent: number } {
  const external = rows.filter((row) => row.worktree.place)
  return { count: external.length, recent: external.filter((row) => now - row.worktree.touchedAt < RECENT_MS).length }
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 KB'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

// What stands out about a worktree, in a few words: why it is kept, or how its commits stand.
export function worktreeState({ worktree, blocker }: Pick<WorktreeRow, 'worktree' | 'blocker'>): { text: string; warn: boolean } {
  const state = (text: string, reason?: WorktreeCleanBlocker) => ({
    text: blocker && blocker !== reason ? `${reasonText(blocker, blocker)} · ${text}` : text,
    warn: reason !== undefined
  })
  if (worktree.changes === null) return state(worktree.repo === null ? t('worktreeGroups.itsRepositoryCannotBeFound') : t('labels.cannotReadItsGitStatus'), 'worktree-unreadable')
  if (worktree.inUse) return state(t('worktreeGroups.agentIsStillOpen'), 'worktree-in-use')
  if (worktree.changes > 0) return state(t('worktreeGroups.uncommittedFiles', { value1: worktree.changes }), 'worktree-dirty')
  if (worktree.alone) return state(t('worktreeGroups.hasCommitsThatExistOnlyHere'), 'worktree-alone')
  if (worktree.locked) return state(t('labels.lockedWithGitWorktreeLock'), 'worktree-locked')
  if (worktree.nested) return state(t('worktreeGroups.holdsOtherWorktrees', { count: worktree.nested }), 'worktree-nested')
  if (worktree.protected) return state(reasonText(worktree.protected, worktree.protected), worktree.protected)
  if (worktree.counting) return { text: t('Storage.checking'), warn: false }
  if (worktree.measurementDeferred) return state(t('Storage.deferred'), 'worktree-unmeasured')
  if (worktree.measurementUnsafe) return state(t('Storage.unsafe'), 'worktree-unsafe')
  if (worktree.planning) return state(t('worktreeGroups.readOnlyPlanningCheckout'))
  // Merged on the host, by squash or rebase, its commits still read as unmerged below.
  if (worktree.pullRequest?.state === 'merged') return state(t('PullRequest.worktreeMerged', { number: worktree.pullRequest.number }))
  if (!worktree.unmerged) return state(t('ConversationInspector.noUncommittedChanges'))
  const { count, into, matchingCommit } = worktree.unmerged
  if (matchingCommit) return state(t('worktreeGroups.sameTree', { into, commit: matchingCommit.slice(0, 8) }))
  return state(count > 0 ? t('worktreeGroups.commitsNotMergedInto', { count, into }) : t('worktreeGroups.mergedInto', { into }))
}
