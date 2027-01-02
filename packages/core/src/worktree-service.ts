import { randomUUID } from 'node:crypto'
import { StorageCounts, verifyCheckout } from './storage-count'
import { lstat, readdir, realpath, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { checkCleanWorktree, type OutputPreview, type StorageUpdate, type Conversation, type ManagedWorktree, type PullRequestLink, type Task, type WorktreeBranchKeep, type WorktreeCleanResult } from '@antumi/protocol'
import { gitBytesOrNull, gitOrNull } from './git-changes'
import { directoryIdentity } from './directory-identity'
import type { AgentTemps, TempPage } from './agent-temp'
import { Rejection } from './rejection'
import { originDefault } from './task-start'
import { inspectOutput, removeOutput } from './worktree-outputs'
import { keptLeftovers } from './worktree-leftovers'
import { gitWorkspaces, removeGitWorktree } from './git-workspaces'
import { externalWorktrees, systemTempDirs, type ExternalWorktree } from './external-worktrees'
import { realOrPlanned, within } from './delegation-scope'
import { gitTopLevel, registeredCheckout } from './workspace'
import { deleteProvenWorktreeBranch, proveWorktreeBranch, sameWorktreePath } from './worktree-branch-clean'
import type { CleanedWorktree } from './conversation-store'
import { SHORT_ID, worktreeRoots, type WorktreeRoots, type WorktreeRootsInput } from './worktree-roots'


// Sizes are counted again once this old: a worktree grows as its task builds and installs.
const SIZE_TTL_MS = 10 * 60 * 1000
// Ones Antumi did not lay out mostly lie untouched, and there may be dozens: hours will do.
const EXTERNAL_SIZE_TTL_MS = 6 * 60 * 60 * 1000
const PLANNING = '.planning'

// What cleaning needs of the tasks: who owns a worktree, and letting go of it.
export type WorktreeTasks = {
  list(): Task[]
  // Tasks whose agent is open in their worktrees: a terminal still running, or a chat mid-turn.
  inUse(): Promise<ReadonlySet<string>>
  // Stops the task's idle chat agent, whose folder is about to go; refuses one at work.
  releaseAgent(taskId: string): Promise<void>
  // The task no longer has the worktree; running it again lays it out anew from its branch.
  forgetWorktree(taskId: string, worktreePath: string): void
}

// The conversations outside any task, whose projects may be worktrees Antumi laid out for them;
// a delegated member's among them, whose worktree is the call's while that is open. Letting go of
// a call's worktree tells the call, which then knows not to look for it.
export type WorktreeConversations = {
  list(): Pick<Conversation, 'id' | 'taskId' | 'projectPaths' | 'referencePaths' | 'starting' | 'chat' | 'agentCallId' | 'parentConversationId' | 'archivedAt' | 'updatedAt'>[]
  // Each delegation's worktree as the call records it: the member's conversation may not exist yet.
  callWorktrees?(): CallWorktree[]
  // Refuses, in the call's own order, if it was taken up since the list was read.
  confirmCallClosed?(callId: string): Promise<void>
  // Told once the folder is actually gone, never before.
  worktreeRemoved?(callId: string): Promise<void>
  // Every conversation, group members and squads' included, by the folders it works in.
  all?(): Pick<Conversation, 'id' | 'taskId' | 'agentCallId' | 'squadRunId' | 'starting' | 'chat' | 'projectPaths' | 'referencePaths' | 'archivedAt'>[]
  // An archived conversation's worktree is gone; taking a conversation that worked there out lays it out again.
  worktreeCleaned?(worktree: CleanedWorktree): void
  // Whether an archived conversation would lay a worktree out again on this branch of `repo`.
  archivedWorktrees?(repo: string, branch: string): boolean
}

// endedAt: when the call last changed, once it is over.
export type CallWorktree = { dir: string; id: string; parentId: string; conversationId: string; open: boolean; endedAt: number }

// The projects whose repositories are looked through for worktrees Antumi did not lay out.
export type WorktreeProjects = {
  recent(): readonly string[]
  tempDirs?: readonly string[]
  active?: () => readonly string[]
  activityVersion?: () => number
}

type Page = { pageSize: number; after?: string }
type Snapshot = { identity: string; key: string; afterDelete?: string; repo: string | null; ticket: string; external: boolean; folder: Folder }
type Inspected = ManagedWorktree & { identity?: string; oid?: string; gitDir?: string; gitIdentity?: string }
const keyOf = (row: Inspected) => JSON.stringify([row.identity, row.gitDir, row.gitIdentity, row.repo, row.branch, row.oid, row.taskId, row.conversationId, row.agentCall?.id, row.place])

type Folder = { dir: string; planning: boolean; external?: ExternalWorktree; endingPlan?: boolean }

// A linked worktree has a .git file pointing into its repo, where a repo has a .git folder.
async function isWorktree(dir: string): Promise<boolean> {
  try {
    return (await lstat(path.join(dir, '.git'))).isFile() && !!await directoryIdentity(dir)
  } catch {
    return false
  }
}

async function entries(dir: string): Promise<string[]> {
  return await directoryIdentity(dir) ? readdir(dir).catch(() => []) : []
}

// Layout narrows discovery only. Ownership comes from exact records below.
async function folders(root: string, strict: boolean): Promise<Folder[]> {
  const found: Folder[] = []
  for (const shortId of await entries(root)) {
    if (strict && !SHORT_ID.test(shortId)) continue
    const taskDir = path.join(root, shortId)
    if (await isWorktree(taskDir)) {
      found.push({ dir: taskDir, planning: false })
      continue
    }
    for (const name of await entries(taskDir)) {
      const dir = path.join(taskDir, name)
      if (name !== PLANNING) {
        if (await isWorktree(dir)) found.push({ dir, planning: false })
        continue
      }
      for (const project of await entries(dir)) {
        if (await isWorktree(path.join(dir, project))) found.push({ dir: path.join(dir, project), planning: true })
      }
    }
  }
  return found
}

async function mtime(file: string): Promise<number | null> {
  try {
    return (await stat(file)).mtimeMs
  } catch {
    return null
  }
}

const WORKTREE_LIMIT = 16_384

// Whether a branch other than the worktree's own, here or on a remote, has the commit it has out:
// the caller merged it, or there was nothing to merge.
async function heldElsewhere({ path: dir, branch }: ManagedWorktree): Promise<boolean> {
  const refs = await gitOrNull(dir, ['for-each-ref', '--contains', 'HEAD', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
  return refs?.split('\n').some((ref) => !branch || (ref !== `refs/heads/${branch}` && ref.replace(/^refs\/remotes\/[^/]+\//, '') !== branch)) ?? false
}

// Status can be clean even when these index flags hide changes. Refuse
// sparse or assumed-clean entries instead of modifying the user's index.
async function visibleIndex(dir: string): Promise<boolean> {
  const entries = await gitBytesOrNull(dir, ['ls-files', '-v', '-z'], 16 * 1024 * 1024)
  if (!entries) return false
  for (let i = 0; i < entries.length;) {
    if (entries[i] !== 72 || entries[i + 1] !== 32) return false // H = ordinary cached entry
    const end = entries.indexOf(0, i + 2)
    if (end === -1) return false
    i = end + 1
  }
  return true
}

function retainedHead(dir: string): Promise<string | null> {
  return gitOrNull(dir, ['for-each-ref', '--contains', 'HEAD', '--count=1', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])
}

export class WorktreeService {
  private readonly listing = new Map<string, { rows: Promise<ManagedWorktree[]>; next?: Promise<ManagedWorktree[]> }>()
  private readonly confirmations = new Map<string, { snapshot: Snapshot; relative: string; fingerprint: string; expires: number }>()
  private readonly counts: StorageCounts
  private readonly seen = new Map<string, Snapshot>()
  private readonly idleCandidates = new Map<string, string>()
  private gitRemoval: (<T>(dirs: readonly string[], run: () => Promise<T>) => Promise<T>) | null = null
  setGitRemoval(remove: <T>(dirs: readonly string[], run: () => Promise<T>) => Promise<T>): void { this.gitRemoval = remove }

  private readonly roots: WorktreeRoots

  constructor(
    root: WorktreeRootsInput,
    private readonly tasks: WorktreeTasks,
    private readonly changed: (sizes?: StorageUpdate[]) => void,
    private readonly conversations: WorktreeConversations = { list: () => [] },
    private readonly now: () => number = Date.now,
    // The task's pull requests, for a worktree whose branch was merged on the host.
    private readonly pullRequests: (taskId: string) => readonly PullRequestLink[] = () => [],
    private readonly projects: WorktreeProjects = { recent: () => [] },
    readonly temps?: AgentTemps,
    private readonly sizeBudget = WORKTREE_LIMIT
  ) {
    this.roots = worktreeRoots(root)
    this.counts = new StorageCounts(changed, now)
    if (temps) temps.onRemoved = (dir, history) => {
      if (!history) this.counts.invalidate(dir)
      else if (![...this.seen.keys()].some((known) => sameWorktreePath(known, dir))) this.counts.forget(dir)
    }
  }

  close(): Promise<void> { return this.counts.close() }

  continueSizes(ids: string[]): Promise<StorageUpdate[]> {
    return this.counts.run(new Set(ids), this.sizeBudget, true)
  }

  // Where worktrees go while the user has picked no folder.
  defaultRoot(): string {
    return this.roots.defaultRoot
  }

  async listTemps(scope?: string, resume = false, before?: number, refresh = false, id?: string): Promise<TempPage> {
    if (!this.temps) throw new Rejection('worktree-root-unsupported')
    const result = await this.temps.list(scope, resume, before, id)
    const batch = new Set<string>()
    for (const entry of result.entries) {
      entry.counting = false
      if (entry.size !== null || entry.blocker === 'changed' || entry.blocker === 'unavailable') {
        if (entry.agent) this.counts.forget(entry.path)
        continue
      }
      const identity = this.temps.identity(entry.id) ?? ''
      this.counts.request(entry, identity, SIZE_TTL_MS, refresh || (!!scope && path.dirname(entry.path) === scope), batch)
    }
    void this.counts.run(batch, Math.min(this.sizeBudget, 100_000))
    return result
  }

  // What git says of each worktree now; sizes are the last counted, and any missing or stale are
  // counted in the background, which says when it is done. With `conversationIds`, only theirs,
  // and no count is started: that is a quick look before archiving or deleting them. With
  // `external`, those of the user's projects that Antumi did not lay out as well.
  async list(conversationIds?: readonly string[], external = false, project?: string, refresh = false, paths?: readonly string[], page?: Page): Promise<ManagedWorktree[]> {
    if (conversationIds || paths) return this.readList(conversationIds, external, project, refresh, paths)
    const key = JSON.stringify([external, project, refresh, page?.after, page?.pageSize])
    const current = this.listing.get(key)
    const again = () => this.list(undefined, external, project, refresh, undefined, page)
    // All callers arriving mid-read share one fresh follow-up for this scope.
    if (current) return current.next ??= current.rows.then(again, again)
    const listing = { rows: this.readList(undefined, external, project, refresh, undefined, page)
      .then((rows): ManagedWorktree[] | Promise<ManagedWorktree[]> =>
        this.listing.get(key) === listing ? rows : this.listing.get(key)?.rows ?? again())
      .finally(() => {
        if (this.listing.get(key) === listing) this.listing.delete(key)
      }) }
    this.listing.set(key, listing)
    return listing.rows
  }

  private async readList(conversationIds: readonly string[] | undefined, external: boolean, project: string | undefined, refresh: boolean, paths?: readonly string[], page?: Page): Promise<ManagedWorktree[]> {
    const recheck = refresh && paths?.length === 1
    const prior = recheck ? this.seen.get(paths[0]!) : undefined
    const own = prior || project ? [] : await this.allFolders()
    if (project && !await directoryIdentity(project)) throw new Rejection('worktree-root-not-directory', project)
    const selected = project && !recheck ? await gitOrNull(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']) : null
    const folders = prior ? [prior.folder] : project ? await this.projectFolders(project, external)
      : external ? [...own, ...await this.externalFolders(own)] : own
    // Git lists paths cheaply. Inspect status, refs and disk usage only for the loaded page.
    const ordered = page ? folders.filter(({ dir }) => !page.after || dir > page.after)
      .sort((a, b) => a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0) : folders
    const selectedFolders = page ? ordered.slice(0, page.pageSize) : ordered
    const byPath = new Map(selectedFolders.map((folder) => [folder.dir, folder]))
    const worktrees = await this.inspectAll(({ dir, conversationId }) =>
      (!paths || paths.includes(dir)) && (!conversationIds || (conversationId !== null && conversationIds.includes(conversationId))), selectedFolders)
    const last = worktrees.at(-1)
    if (page && last && ordered.length > page.pageSize) last.nextPath = last.path
    // A squash changes commit IDs. Compare snapshots only for display, once per repo per list.
    const batch = new Set<string>()
    const checks = { left: this.sizeBudget }
    const histories = new Map<string, Promise<string | null>>()
    for (const worktree of worktrees) {
      if (conversationIds || paths) break
      const { unmerged, repo, path: dir } = worktree
      if (!unmerged?.count || !repo || worktree.changes !== 0 || worktree.planning || worktree.locked ||
          worktree.inUse || worktree.alone || worktree.pullRequest?.state === 'merged') continue
      const history = histories.get(repo) ?? gitOrNull(dir, [
        'log', '--first-parent', '-128', '--no-show-signature', '--format=%T %H', `refs/remotes/${unmerged.into}`, '--'
      ])
      histories.set(repo, history)
      const tree = await gitOrNull(dir, ['rev-parse', 'HEAD^{tree}'])
      if (!tree) continue
      const match = (await history)?.split('\n').find((line) => line.startsWith(tree + ' '))
      if (match) unmerged.matchingCommit = match.slice(tree.length + 1)
    }
    for (const worktree of worktrees) {
      const { path: dir, repo, place, identity } = worktree
      if (!identity || await directoryIdentity(dir) !== identity) {
        this.counts.forget(dir)
        worktree.counting = false
        worktree.protected = 'worktree-unsafe'
        continue
      }
      const previous = this.seen.get(dir)
      const key = keyOf(worktree)
      if (previous && previous.identity !== identity) this.counts.forget(dir)
      const ticket = previous?.key === key ? previous.ticket : randomUUID()
      if (place) worktree.externalId = ticket
      else worktree.cleanId = ticket
      // Deleting a conversation drops its exact project record between the
      // confirmation and the RPC. Only that snapshot can authorize its removal.
      const afterDelete = conversationIds && worktree.conversationId && !place && !worktree.agentCall && !worktree.taskId
        ? keyOf({ ...worktree, conversationId: null, place: 'storage' }) : undefined
      this.seen.set(dir, { identity, repo, key, ticket, external: !!place, afterDelete, folder: byPath.get(dir)! })
      if (!recheck && (conversationIds || paths)) {
        if (!worktree.protected && !worktree.changes) {
          await verifyCheckout(dir, identity, checks).catch((error) => {
            if (error instanceof Rejection && error.reason === 'worktree-unmeasured') worktree.measurementDeferred = true
            else worktree.protected = 'worktree-unsafe'
          })
        }
        continue
      }
      const recount = recheck || (project ? !!selected && !!repo && (sameWorktreePath(selected, repo) || sameWorktreePath(selected, path.join(repo, '.git'))) : refresh)
      this.counts.request(worktree, identity, place ? EXTERNAL_SIZE_TTL_MS : SIZE_TTL_MS, recount, batch)
    }
    const counting = this.counts.run(batch, recheck ? WORKTREE_LIMIT : this.sizeBudget)
    if (recheck && worktrees[0]) {
      const [update] = await counting
      if (update) this.counts.apply(worktrees[0], update)
    }
    return worktrees.map(({ identity: _identity, oid: _oid, gitDir: _gitDir, gitIdentity: _gitIdentity, ...row }) => row)
  }

  private async outputOwner(snapshot: Snapshot) {
    const { folder, identity, key, ticket, repo } = snapshot
    if (!repo || this.seen.get(folder.dir)?.ticket !== ticket || await directoryIdentity(folder.dir) !== identity) throw new Rejection('worktree-unsafe')
    const [row] = await this.inspectAll(undefined, [folder])
    if (!row || keyOf(row) !== key || row.protected !== 'worktree-ignored') throw new Rejection('worktree-unsafe')
    const task = this.tasks.list().find((each) => each.id === row.taskId) ?? null
    const blocker = checkCleanWorktree({ ...row, protected: undefined }, task)
    if (blocker) throw new Rejection(blocker)
    if (row.agentCall) await this.conversations.confirmCallClosed?.(row.agentCall.id)
    return row
  }

  async previewOutputs(ticket: string): Promise<OutputPreview[]> {
    const snapshot = [...this.seen.values()].find((entry) => entry.ticket === ticket)
    if (!snapshot?.repo) throw new Rejection('worktree-not-found')
    const row = await this.outputOwner(snapshot)
    const ignored = await keptLeftovers(row.path, snapshot.repo)
    if (!ignored) throw new Rejection('worktree-unsafe')
    try {
      await verifyCheckout(row.path, snapshot.identity)
    } catch (error) {
      const reason = error instanceof Rejection ? error.reason : 'worktree-unsafe'
      const blocked = error instanceof Rejection && path.isAbsolute(error.message) ? error.message : row.path
      return ignored.slice(0, 128).map((item) => ({ path: path.resolve(row.path, item), reason, blocked }))
    }
    const results: OutputPreview[] = []
    const budget = { left: 50000 }
    for (const relative of ignored.slice(0, 128)) {
      try {
        const output = await inspectOutput(row.path, snapshot.repo, relative, budget)
        const confirmation = randomUUID()
        if (this.confirmations.size >= 256) this.confirmations.delete(this.confirmations.keys().next().value!)
        this.confirmations.set(confirmation, { snapshot, relative, fingerprint: output.fingerprint, expires: this.now() + 300000 })
        results.push({ path: output.path, source: output.source, files: output.files, confirmation })
      } catch (error) {
        results.push({ path: path.resolve(row.path, relative), blocked: error instanceof Rejection ? path.resolve(row.path, error.message) : path.resolve(row.path, relative),
          reason: error instanceof Rejection ? error.reason : 'worktree-unsafe' })
      }
    }
    if (ignored.length > 128) results.push({ path: row.path, reason: 'output-limit' })
    return results
  }

  async cleanOutput(confirmation: string): Promise<WorktreeCleanResult> {
    const saved = this.confirmations.get(confirmation)
    this.confirmations.delete(confirmation)
    if (!saved || saved.expires < this.now()) return { path: '', removed: false, reason: 'worktree-unsafe' }
    const { snapshot, relative, fingerprint } = saved
    const dir = snapshot.folder.dir
    let removing = false
    const run = async () => {
      await this.outputOwner(snapshot)
      await verifyCheckout(dir, snapshot.identity)
      const ignored = await keptLeftovers(dir, snapshot.repo)
      if (!snapshot.repo || !ignored?.includes(relative)) throw new Rejection('worktree-unsafe')
      const output = await inspectOutput(dir, snapshot.repo, relative, { left: 50000 })
      if (output.fingerprint !== fingerprint) throw new Rejection('worktree-unsafe')
      const fresh = await this.outputOwner(snapshot)
      if (!(await keptLeftovers(dir, snapshot.repo))?.includes(relative)) throw new Rejection('worktree-unsafe')
      // Capture before resolving aliases. A new path has no verified resolution,
      // even if its spelling looks unrelated to this checkout.
      const version = this.projects.activityVersion?.()
      const active = version === undefined ? new Set(this.projects.active?.()) : undefined
      const [last] = await this.owners([snapshot.folder], snapshot.identity)
      const task = this.tasks.list().find((entry) => entry.id === last?.taskId) ?? null
      if (!last || last.taskId !== fresh.taskId || last.owner.conversationId !== fresh.conversationId ||
          last.owner.agentCall?.id !== fresh.agentCall?.id) throw new Rejection('worktree-unsafe')
      const blocked = checkCleanWorktree({ ...fresh, ...last.owner, protected: undefined }, task)
      if (blocked) throw new Rejection(blocked)
      await removeOutput(output, () => {
        if (this.temps?.protects(dir) || this.projects.activityVersion?.() !== version ||
            (active && this.projects.active?.().some((cwd) => !active.has(cwd)))) throw new Rejection('worktree-in-use')
        removing = true
      })
      return { path: output.path, removed: true, reason: null }
    }
    try {
      return this.gitRemoval ? await this.gitRemoval([dir], run) : await run()
    } catch (error) {
      return { path: path.resolve(dir, relative), removed: false, reason: error instanceof Rejection ? error.reason : 'worktree-unsafe' }
    } finally {
      this.listing.clear()
      if (removing) this.counts.invalidate(path.resolve(dir, relative))
      this.changed()
    }
  }

  cleanIdle(paths: readonly string[], cutoff: () => number | null): Promise<WorktreeCleanResult[]> {
    return this.clean(paths, false, undefined, undefined, cutoff)
  }

  async cleanPlanning(dir: string, identity: string, repo: string): Promise<boolean> {
    const folder = { dir, planning: true, endingPlan: true }
    const [row] = await this.inspectAll(undefined, [folder])
    const receipt = this.roots.checkouts.get(dir)
    if (!row || receipt?.kind !== 'planning' || row.identity !== identity || row.branch || row.taskId || row.agentCall ||
        !sameWorktreePath(receipt.source, repo) || row.oid !== receipt.head || checkCleanWorktree(row, null)) return false
    const run = () => this.remove(row, null, false, folder, identity)
    const result = this.gitRemoval ? await this.gitRemoval([dir], run) : await run()
    return result.removed
  }

  // Each is looked at again as it stands, so nothing that changed since the list was read goes.
  async clean(paths: readonly string[], deleteBranch = false, externalId?: string, cleanIds?: readonly string[], cutoff?: () => number | null): Promise<WorktreeCleanResult[]> {
    if (!cutoff && !externalId && !cleanIds?.length) {
      // Protocol 20 desktops already translate this app/core version mismatch.
      const reason = cleanIds === undefined ? 'browser-app-outdated' : 'worktree-cleanup-credentials-missing'
      return paths.map((path) => ({ path, removed: false, reason }))
    }
    const asked = new Set(paths)
    const expected = paths.map((dir, i) => {
      if (cutoff) return { key: this.idleCandidates.get(dir), afterDelete: undefined }
      const seen = this.seen.get(dir)
      if (!seen || (seen.external ? paths.length !== 1 || externalId !== seen.ticket : externalId || cleanIds?.[i] !== seen.ticket)) return undefined
      return seen
    })
    const own = await this.allFolders()
    const candidates = new Map(own.map((folder) => [folder.dir, folder]))
    const repo = paths[0] && this.seen.get(paths[0])?.repo
    if (expected[0] && externalId && repo && !candidates.has(paths[0]!)) {
      for (const folder of await this.externalFolders(own, [repo])) candidates.set(folder.dir, folder)
    }
    const found = await this.inspectAll(({ dir }) => asked.has(dir), [...candidates.values()])
    const current = new Map(found.map((worktree) => [worktree.path, worktree]))
    const tasks = new Map(this.tasks.list().map((task) => [task.id, task]))
    const results: WorktreeCleanResult[] = []
    for (const [index, requested] of paths.entries()) {
      // Only a linked worktree the list gives, Antumi's or one of the user's projects', is ever removed.
      const worktree = current.get(requested)
      const folder = candidates.get(requested)
      const intended = expected[index]
      const deleted = !!worktree && intended?.afterDelete === keyOf(worktree)
      if (!worktree || !folder || !intended?.key || (!deleted && !!worktree.place !== !!externalId)) {
        results.push({ path: requested, removed: false, reason: 'worktree-not-found' })
        continue
      }
      const task = worktree.taskId ? (tasks.get(worktree.taskId) ?? null) : null
      const blocker = checkCleanWorktree(worktree, task)
      if (blocker) {
        results.push({ path: worktree.path, removed: false, reason: blocker })
        continue
      }
      try {
        // The call is asked once more, in its own order, in case it was taken up since the list was read.
        if (worktree.agentCall && this.conversations.confirmCallClosed) await this.conversations.confirmCallClosed(worktree.agentCall.id)
        const identity = worktree.identity
        if (!identity || (!deleted && intended.key !== keyOf(worktree))) throw new Rejection('worktree-unsafe')
        const remove = () => this.remove(worktree, task, deleteBranch && !worktree.place, folder, identity, cutoff)
        results.push(this.gitRemoval ? await this.gitRemoval([requested], remove) : await remove())
      } catch (error) {
        results.push({ path: worktree.path, removed: false, reason: error instanceof Rejection ? error.reason : 'worktree-failed' })
      }
    }
    this.changed()
    return results
  }

  private async remove(worktree: Inspected, task: Task | null, deleteBranch: boolean, folder: Folder, identity: string, cutoff?: () => number | null): Promise<WorktreeCleanResult> {
    // Where an archived conversation's worktree stood and what it had out, read before it goes.
    const kept = !worktree.place && worktree.conversationArchived && worktree.conversationId && !worktree.agentCall && worktree.repo
      ? await this.cleanedRecord(worktree, worktree.repo) : null
    const { branch, repo } = worktree
    // Only a finished task's own branch, in the repo the task works in, is ever a candidate.
    const project = deleteBranch && branch && repo && task && !worktree.planning && !worktree.agentCall
      ? task.repos.find((p) => !p.reference && p.branch === branch && p.worktreePath && sameWorktreePath(p.worktreePath, worktree.path)) : undefined
    const realWorktree = project ? await realpath(worktree.path).catch(() => worktree.path) : worktree.path
    const retain = (): WorktreeBranchKeep | null => {
      if (!task || !project || !branch || !repo) return null
      if (this.conversations.archivedWorktrees?.(repo, branch) ||
        (this.conversations.all?.() ?? this.conversations.list()).some((c) => c.archivedAt != null && c.projectPaths.some((dir) => sameWorktreePath(dir, realWorktree)))) return 'archived'
      const latest = this.tasks.list()
      const owner = latest.find((entry) => entry.id === task.id)
      if (owner?.status !== 'done' && owner?.status !== 'abandoned') return 'task-active'
      return latest.some((entry) => entry.id !== task.id && entry.status !== 'done' && entry.status !== 'abandoned' &&
        entry.repos.some((member) => !member.reference && sameWorktreePath(member.path, project.path) &&
          (member.startRef === `refs/heads/${branch}` || (member.startRef == null && entry.dependsOn.includes(task.id)))))
        ? 'task-dependency' : null
    }
    let proof: Awaited<ReturnType<typeof proveWorktreeBranch>> | undefined
    let removing: string | undefined
    try {
      if (task) await this.tasks.releaseAgent(task.id)
      if (task && project && branch && repo) {
        // A project may be a folder inside the repo, so its top level is what the worktree's repo is.
        const top = await gitTopLevel(project.path)
        const retained = retain()
        proof = !top || !sameWorktreePath(await realpath(repo).catch(() => repo), await realpath(top).catch(() => top))
          ? { name: branch, deleted: false, reason: 'branch-check-failed' }
          : retained ? { name: branch, deleted: false, reason: retained }
          : await proveWorktreeBranch(worktree.path, branch, project.start, project.startRef,
            this.pullRequests(task.id).filter((link) => sameWorktreePath(link.repoPath, project.path)))
      }
      // The repository lock, releasing an agent and proving a branch can all take time.
      if (await directoryIdentity(worktree.path) !== identity || !await isWorktree(worktree.path)) throw new Rejection('worktree-unsafe')
      await verifyCheckout(worktree.path, identity, cutoff || folder.endingPlan ? { left: WORKTREE_LIMIT } : undefined)
      const [fresh] = await this.inspectAll(undefined, [folder])
      if (!fresh || !repo || !fresh.oid || keyOf(fresh) !== keyOf(worktree)) throw new Rejection('worktree-unsafe')
      const latest = this.tasks.list().find((each) => each.id === fresh.taskId) ?? null
      const blocker = checkCleanWorktree(fresh, latest)
      if (blocker) throw new Rejection(blocker)
      if (fresh.agentCall) await this.conversations.confirmCallClosed?.(fresh.agentCall.id)
      await removeGitWorktree(worktree.path, async () => {
        if (cutoff && !await this.eligible(fresh, cutoff())) throw new Rejection('worktree-in-use')
        if (await directoryIdentity(worktree.path) !== identity || !await isWorktree(worktree.path) ||
            !fresh.gitDir || !fresh.gitIdentity || await directoryIdentity(fresh.gitDir) !== fresh.gitIdentity ||
            !await registeredCheckout(worktree.path, fresh.gitDir) || !await visibleIndex(worktree.path) ||
            (!fresh.branch && !await retainedHead(worktree.path)) ||
            (await keptLeftovers(worktree.path, repo))?.length !== 0 ||
            await gitOrNull(worktree.path, ['rev-parse', '--verify', 'HEAD']) !== fresh.oid) throw new Rejection('worktree-unsafe')
        const [last] = await this.owners([folder], identity)
        const current = this.tasks.list().find((each) => each.id === fresh.taskId) ?? null
        if (!last || last.taskId !== fresh.taskId || last.owner.conversationId !== fresh.conversationId ||
            last.owner.agentCall?.id !== fresh.agentCall?.id || (task && !current)) throw new Rejection('worktree-unsafe')
        const blocked = checkCleanWorktree({ ...fresh, ...last.owner }, current)
        if (blocked) throw new Rejection(blocked)
        if (cutoff && !this.idleSince(fresh, cutoff())) throw new Rejection('worktree-in-use')
        removing = fresh.gitDir
      })
    } catch (error) {
      const reason = error instanceof Rejection ? error.reason : 'worktree-failed'
      return { path: worktree.path, removed: false, reason }
    } finally {
      if (removing) {
        this.listing.clear()
        this.counts.invalidate(worktree.path, removing)
      }
    }
    this.seen.delete(worktree.path)
    if (task) this.tasks.forgetWorktree(task.id, worktree.path)
    if (worktree.agentCall) await this.conversations.worktreeRemoved?.(worktree.agentCall.id).catch(() => {})
    if (kept) this.conversations.worktreeCleaned?.(kept)
    const receipt = this.roots.checkouts.get(worktree.path)
    if (receipt?.identity === identity) {
      this.roots.checkouts.forget(worktree.path)
      const planning = folder.planning && receipt.kind === 'planning'
      let parent = worktree.path
      let ancestor = identity
      const count = planning ? receipt.madeParents : worktree.place ? 0 : Math.min(1, receipt.madeParents)
      for (let i = 0; i < count; i++) {
        parent = path.dirname(parent)
        ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'))
        if (this.roots.all().some((root) => sameWorktreePath(root, parent)) ||
            await directoryIdentity(parent) !== ancestor || this.temps?.protects(parent) || !await rmdir(parent).then(() => true, () => false)) break
      }
    }
    const result: WorktreeCleanResult = { path: worktree.path, removed: true, reason: null }
    if (proof && branch && repo) {
      result.branch = 'deleted' in proof ? proof : await deleteProvenWorktreeBranch(repo, branch, proof, retain)
        .catch(() => ({ name: branch, deleted: false, reason: 'branch-check-failed' }))
    }
    return result
  }

  // By the real path, as the conversation keeps its projects.
  private async cleanedRecord(worktree: ManagedWorktree, repo: string): Promise<CleanedWorktree | null> {
    const head = await gitOrNull(worktree.path, ['rev-parse', 'HEAD'])
    return head ? { dir: await realpath(worktree.path).catch(() => worktree.path), repo, branch: worktree.branch, head } : null
  }

  private idleRecords() {
    const tasks = this.tasks.list()
    return {
      tasks: new Map(tasks.map((task) => [task.id, task])),
      dependedOn: new Set(tasks.flatMap((task) => task.status === 'done' || task.status === 'abandoned' ? [] : task.dependsOn)),
      calls: new Map(this.conversations.callWorktrees?.().map((call) => [call.id, call])),
      archived: new Map(this.conversations.list().map((each) => [each.id, each.archivedAt]))
    }
  }

  private idleSince(row: ManagedWorktree, before: number | null, records = this.idleRecords()): boolean {
    if (before === null || row.place || row.planning) return false
    const task = row.taskId && records.tasks.get(row.taskId)
    const call = row.agentCall && records.calls.get(row.agentCall.id)
    if (task) {
      if (records.dependedOn.has(task.id)) return false
      return Math.max(task.updatedAt, row.touchedAt) <= before
    }
    if (call) return !call.open && Math.max(call.endedAt, row.touchedAt) <= before
    if (row.agentCall || row.taskId || !row.conversationArchived) return false
    const archived = row.conversationId ? records.archived.get(row.conversationId) : null
    return archived != null && Math.max(archived, row.touchedAt) <= before
  }

  private async eligible(row: ManagedWorktree, before: number | null, records = this.idleRecords()): Promise<boolean> {
    const task = row.taskId ? records.tasks.get(row.taskId) ?? null : null
    if (!this.idleSince(row, before, records) || checkCleanWorktree(row, task)) return false
    if (task) return this.taskMerged(row, task)
    return !row.agentCall || heldElsewhere(row)
  }

  async idle(before: number): Promise<string[]> {
    this.idleCandidates.clear()
    const records = this.idleRecords()
    // Discard folders that cannot qualify before running any Git reads.
    const candidates = (await this.allFolders()).filter(({ dir, planning }) => {
      const receipt = this.roots.checkouts.get(dir)
      if (!receipt || planning || receipt.cleanup === false) return false
      if (receipt.kind === 'conversation') return (records.archived.get(receipt.owner) ?? Infinity) <= before
      if (receipt.kind !== 'task') return receipt.kind === 'delegation'
      const task = records.tasks.get(receipt.owner)
      return task && (task.status === 'done' || task.status === 'abandoned') &&
        task.updatedAt <= before && !records.dependedOn.has(task.id)
    })
    for (const row of await this.inspectAll(undefined, candidates)) {
      if (row.identity && await this.eligible(row, before, records)) this.idleCandidates.set(row.path, keyOf(row))
    }
    return [...this.idleCandidates.keys()]
  }

  // Whether a finished task's work in this worktree went in: into the branch it started from, by its
  // pull request, or into origin's default branch. Not while a pull request of it is open, or a task
  // still to do builds on it.
  private async taskMerged(worktree: ManagedWorktree, task: Task): Promise<boolean> {
    const { branch } = worktree
    const project = task.repos.find((repo) => !repo.reference && repo.branch === branch && repo.worktreePath && sameWorktreePath(repo.worktreePath, worktree.path))
    if (!branch || !project) return false
    const links = this.pullRequests(task.id).filter((link) => sameWorktreePath(link.repoPath, project.path) && link.headBranch === branch)
    if (links.some((link) => link.status?.state !== 'merged' && link.status?.state !== 'closed')) return false
    if (worktree.unmerged?.count === 0) return true
    return !('deleted' in await proveWorktreeBranch(worktree.path, branch, project.start, project.startRef, links))
  }

  private async owners(found: readonly Folder[], finalIdentity?: string) {
    if (!found.length) return []
    const aliases = new Map<string, string>()
    const references = (tasks: Task[], busy: ReadonlySet<string>) => tasks.flatMap((task) =>
      task.status === 'running' || busy.has(task.id) ? task.repos.flatMap((repo) => repo.reference ? [repo.path] : []) : [])
    const paths = new Set([...(this.projects.active?.() ?? []), ...references(this.tasks.list(), await this.tasks.inUse())])
    for (const row of this.conversations.all?.() ?? this.conversations.list()) {
      if (row.archivedAt == null || row.starting || row.chat?.turn === 'running') {
        for (const dir of row.projectPaths) paths.add(dir)
        // A read-only reference can be the worktree being inspected, including while its
        // conversation is still starting and before the first writable project is recorded.
        for (const dir of row.referencePaths ?? []) paths.add(dir)
      }
    }
    for (const dir of paths) {
      const resolved = await realOrPlanned(dir).catch(() => null)
      if (resolved) aliases.set(dir, resolved)
    }
    if (finalIdentity && await directoryIdentity(found[0]!.dir) !== finalIdentity) throw new Rejection('worktree-unsafe')
    // Read the live state after resolving aliases. Newly opened paths without
    // a resolution keep the checkout until the next attempt.
    const busy = await this.tasks.inUse()
    const tasks = this.tasks.list()
    const listing = tasks.flatMap((task) => task.repos.flatMap((repo) => repo.worktreePath && !repo.reference
      ? [{ taskId: task.id, repoPath: repo.path, dir: repo.worktreePath, branch: repo.branch }] : []))
    const conversations = this.conversations.list()
    const all = this.conversations.all?.() ?? conversations
    const calls = this.conversations.callWorktrees?.() ?? []
    const active = [...(this.projects.active?.() ?? []), ...references(tasks, busy)]
    const open = all.filter((each) => each.archivedAt == null || each.starting || each.chat?.turn === 'running')
    for (const each of open) active.push(...each.referencePaths ?? [])
    const occupied = (root: string, dir: string) => !aliases.has(dir) || within(root, dir) || within(root, aliases.get(dir) ?? dir)
    return found.map((folder) => {
      const real = folder.external?.real ?? folder.dir
      const entries = listing.filter((entry) => sameWorktreePath(entry.dir, real))
      const entry = entries.length === 1 ? entries[0] : undefined
      const taskId = entry?.taskId ?? null
      const matching = calls.filter((each) => sameWorktreePath(each.dir, real))
      const call = matching[0]
      const receipt = this.roots.checkouts.get(folder.dir)
      const conversation = !taskId && !call && receipt?.kind === 'conversation'
        ? conversations.find((each) => each.id === receipt.owner && each.projectPaths.some((dir) => sameWorktreePath(dir, real)))
        : undefined
      const planningTask = folder.endingPlan && receipt?.kind === 'planning' ? receipt.owner : null
      const agentCall = call ? { id: call.id, parentId: call.parentId, open: call.open } : null
      const inUse = !!this.temps?.protects(real) || entries.length > 1 || matching.length > 1 || !!(taskId && (busy.has(taskId) || call || this.roots.checkouts.redo(taskId))) ||
        !!agentCall?.open || active.some((dir) => occupied(real, dir)) ||
        open.some((each) => (each.starting || each.chat?.turn === 'running' ||
          (each.id !== (conversation?.id ?? call?.conversationId) && !(each.taskId && (each.taskId === taskId || each.taskId === planningTask)))) &&
          each.projectPaths.some((dir) => occupied(real, dir)))
      const conversationArchived = !agentCall && conversation?.archivedAt != null
      return { folder, receipt, taskId, repoPath: entry?.repoPath, branch: entry?.branch, real,
        owner: { conversationId: conversation?.id ?? call?.conversationId ?? null, conversationArchived, agentCall, inUse } }
    })
  }

  private async inspectAll(wanted?: (owned: { dir: string; real: string; conversationId: string | null }) => boolean, folders?: readonly Folder[]): Promise<Inspected[]> {
    const owned = await this.owners(folders ?? await this.allFolders())
    // The worktrees there are of each repository, asked once for them all.
    const listed = new Map<string, Promise<string[]>>()
    const linked = (repo: string) => {
      const known = listed.get(repo) ?? gitWorkspaces(repo).then((entries) =>
        Promise.all(entries.slice(1).filter((entry) => !entry.missing).map((entry) => realpath(entry.path).catch(() => entry.path))), () => [])
      listed.set(repo, known)
      return known
    }
    // Read one checkout at a time to leave slots in the shared Git queue.
    const results: Inspected[] = []
    for (const { folder, real, taskId, repoPath, branch, owner, receipt } of owned.filter(({ folder, real, owner }) => !wanted || wanted({ dir: folder.dir, real, conversationId: owner.conversationId }))) {
      const identity = await directoryIdentity(folder.dir)
      const worktree = await this.inspect(folder, taskId, repoPath)
      const creator = taskId ? receipt?.kind === 'task' && receipt.owner === taskId
        : receipt?.kind === (owner.agentCall ? 'delegation' : 'conversation') && receipt.owner === owner.conversationId
      if (!receipt || !creator) worktree.place ??= 'storage'
      if (receipt?.cleanup === false) {
        // Legacy task rows can resume and hand off this checkout, but never become a cleanup
        // credential merely because the current core reconstructed its receipt.
        worktree.place ??= 'storage'
        worktree.protected = 'worktree-unsafe'
      }
      if (receipt && (receipt.identity !== identity || receipt.gitDir !== worktree.gitDir ||
          receipt.gitIdentity !== worktree.gitIdentity || receipt.branch !== worktree.branch ||
          (receipt.branch === null && receipt.head !== worktree.oid))) {
        worktree.place ??= 'storage'
        worktree.protected = 'worktree-unsafe'
      }
      if (taskId && repoPath) {
        const top = await gitTopLevel(repoPath)
        if (!top || !worktree.repo || !sameWorktreePath(top, worktree.repo) || worktree.branch !== branch) worktree.protected = 'worktree-unsafe'
      }
      if (identity) worktree.identity = identity
      const entries = worktree.repo ? await linked(worktree.repo) : []
      const nested = entries.filter((dir) => !sameWorktreePath(dir, real) && within(real, dir)).length
      if (!entries.some((dir) => sameWorktreePath(dir, real))) worktree.protected = 'worktree-unsafe'
      results.push({ ...worktree, ...(nested ? { nested } : {}), ...owner })
    }
    return results
  }

  // Filter before pagination. A project listing never needs to walk the
  // storage roots of every other repository.
  private async projectFolders(project: string, external: boolean): Promise<Folder[]> {
    const found: Folder[] = []
    for (const folder of await this.externalFolders([], [project])) {
      const { dir } = folder
      const local = this.roots.all().some((root) => {
        const parts = path.relative(root, dir).split(path.sep)
        return within(root, dir) && (!this.roots.strict(root) || SHORT_ID.test(parts[0]!)) &&
          (parts.length <= 2 || (parts.length === 3 && parts[1] === PLANNING))
      })
      if (local) found.push({ dir, planning: path.basename(path.dirname(dir)) === PLANNING })
      else if (external) found.push(folder)
    }
    return found
  }

  private async externalFolders(own: readonly Folder[], projects = this.projects.recent()): Promise<Folder[]> {
    const known = new Set(await Promise.all(own.map(({ dir }) => realpath(dir).catch(() => dir))))
    const found = await externalWorktrees(projects, known, this.roots.all(), this.projects.tempDirs ?? await systemTempDirs())
    return found.map((external) => ({ dir: external.dir, planning: false, external }))
  }

  // Every root's, each looked in once however it is reached; one that is missing or unreadable, as
  // on a disk not mounted, shows nothing and loses nothing.
  private async allFolders(): Promise<Folder[]> {
    const seen = new Set<string>()
    const found: Folder[] = []
    for (const root of this.roots.all()) {
      const real = await realpath(root).catch(() => null)
      if (real === null || seen.has(real)) continue
      seen.add(real)
      found.push(...await folders(root, this.roots.strict(root)))
    }
    return found
  }

  private async inspect({ dir, planning, external }: Folder, taskId: string | null, repoPath: string | undefined): Promise<Inspected> {
    if (!await isWorktree(dir)) return {
      path: dir, place: external?.place, repo: null, branch: null, taskId, planning,
      changes: null, unmerged: null, alone: false, inUse: false, locked: false, touchedAt: 0, size: null, protected: 'worktree-unsafe'
    }
    const [status, commonDir, gitDir] = await Promise.all([
      gitOrNull(dir, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=none']),
      gitOrNull(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      gitOrNull(dir, ['rev-parse', '--absolute-git-dir'])
    ])
    const lines = status?.split('\n') ?? []
    const head = lines.find((line) => line.startsWith('# branch.head '))?.slice('# branch.head '.length) ?? null
    const branch = head === '(detached)' ? null : head
    const [into, contained, locked, index, folder] = await Promise.all([
      external ? null : originDefault(dir),
      branch ? Promise.resolve('branch') : retainedHead(dir),
      gitDir ? mtime(path.join(gitDir, 'locked')).then((at) => at !== null) : Promise.resolve(false),
      gitDir ? mtime(path.join(gitDir, 'index')) : Promise.resolve(null),
      mtime(dir)
    ])
    const count = into ? await gitOrNull(dir, ['rev-list', '--count', `${into}..HEAD`]) : null
    const repo = commonDir ? path.normalize(path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir) : null
    const receipt = this.roots.checkouts.get(dir)
    const gitIdentity = gitDir ? await directoryIdentity(path.normalize(gitDir)) : null
    const registered = commonDir && gitDir && gitIdentity && (!receipt || sameWorktreePath(commonDir, receipt.common)) && await registeredCheckout(dir, gitDir)
    const leftovers = status !== null ? await keptLeftovers(dir, external ? null : repo) : null
    const oid = lines.find((line) => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length)
    const pull = taskId && branch ? this.pullRequests(taskId).find((link) => link.repoPath === (repoPath ?? repo) &&
      link.headBranch === branch && link.status &&
      (link.status.state !== 'merged' || link.status.headSha === oid)) : undefined
    return {
      path: dir, oid, gitIdentity: gitIdentity ?? undefined, gitDir: gitDir ? path.normalize(gitDir) : undefined,
      ...(external ? { place: external.place } : {}),
      ignoredPath: leftovers?.[0],
      protected: !oid || !registered || leftovers === null || !await visibleIndex(dir) ? 'worktree-unsafe' : leftovers.length ? 'worktree-ignored' : undefined,
      repo,
      branch,
      taskId,
      planning,
      changes: status === null ? null : lines.filter((line) => line && !line.startsWith('#')).length,
      unmerged: into && count !== null ? { count: Number(count), into: into.replace(/^refs\/remotes\//, '') } : null,
      pullRequest: pull?.status ? { number: pull.number, url: pull.url, state: pull.status.state } : null,
      alone: status !== null && contained === null,
      inUse: false,
      locked,
      touchedAt: Math.max(index ?? 0, folder ?? 0) || this.now(),
      size: null
    }
  }

}
