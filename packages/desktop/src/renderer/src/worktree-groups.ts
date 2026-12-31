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

export type WorktreeSummary = { count: number; bytes: number; counting: boolean; cleanable: number; unknown?: boolean }

// A nested checkout is a separate item, but its parent already includes its bytes.
export function worktreeSummary(rows: readonly WorktreeRow[], temps: readonly AgentTemp[] = []): WorktreeSummary {
  const items = [...rows.map(({ worktree }) => worktree), ...temps]
  const paths = new Set(items.filter((item) => item.size !== null).map((item) => item.path))
  const included = items.filter(({ path }) => {
    const parts = path.split(/(?=[\\/])/)
    let parent = ''
    for (const part of parts.slice(0, -1)) {
      parent += part
      if (paths.has(parent)) return false
    }
    return true
  })
  return {
    count: items.length,
    bytes: included.reduce((sum, item) => sum + (item.size ?? 0), 0),
    counting: items.some((item) => item.counting ?? item.size === null),
    ...(items.some((item) => item.size === null && item.counting === false) ? { unknown: true } : {}),
    cleanable: rows.filter((row) => row.blocker === null).length + temps.filter((item) => item.blocker === null).length
  }
}

export function summarySize(summary: WorktreeSummary): string {
  if (summary.bytes || (!summary.counting && !summary.unknown)) return formatBytes(summary.bytes)
  return summary.counting ? t('Storage.counting') : t('Storage.unknown')
}

export function sizeText(item: Pick<ManagedWorktree, 'size' | 'counting'>): string {
  if (item.counting ?? item.size === null) return t('Storage.counting')
  return item.size === null ? t('Storage.unknown') : formatBytes(item.size)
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
  if (worktree.planning) return state(t('worktreeGroups.readOnlyPlanningCheckout'))
  // Merged on the host, by squash or rebase, its commits still read as unmerged below.
  if (worktree.pullRequest?.state === 'merged') return state(t('PullRequest.worktreeMerged', { number: worktree.pullRequest.number }))
  if (!worktree.unmerged) return state(t('ConversationInspector.noUncommittedChanges'))
  const { count, into, matchingCommit } = worktree.unmerged
  if (matchingCommit) return state(t('worktreeGroups.sameTree', { into, commit: matchingCommit.slice(0, 8) }))
  return state(count > 0 ? t('worktreeGroups.commitsNotMergedInto', { count, into }) : t('worktreeGroups.mergedInto', { into }))
}
