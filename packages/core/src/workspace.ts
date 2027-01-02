import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isFinished, shortTaskId, type AgentCallWorktree, type RepoStartOptions, type Task, type TaskRepo, type TaskStart } from '@antumi/protocol'
import { Rejection } from './rejection'
import { repoStartOptions, resolveStart } from './task-start'
import { readSlot } from './git-changes'
import { execFileAsync } from './hidden-exec'
import { keptLeftovers } from './worktree-leftovers'
import { checkoutRoot, type CheckoutRoot, type CheckoutStore, type Receipt, type Redo } from './checkout-store'
import { gitWorktreeFields, worktreeFieldPath } from './git-workspaces'
import { directoryIdentity } from './directory-identity'


export type WorkspaceEntry = {
  // Folder name under the task directory; unique within the task.
  name: string
  source: string
  // Where the agent works on this repo: its worktree, or the folder itself.
  dir: string
  branch: string | null
  // The dependency branch a new worktree was started from, if any.
  base: string | null
  startRef: string | null
  start: TaskStart | null
  topLevel: string | null
  // Setup may still be pending on a checkout created by an earlier partial start.
  created: boolean
  // A project the agent only reads (TaskRepo.reference), where it is.
  reference: boolean
}

// extraDirs: the other folders the agent may edit; referenceDirs: those it may only read.
export type Workspace = { cwd: string; extraDirs: string[]; referenceDirs: string[]; multi: boolean; entries: WorkspaceEntry[]; repos: TaskRepo[] }

export function normalizeRepoPath(input: string): string {
  const expanded = input === '~' || /^~[\\/]/.test(input) ? path.join(os.homedir(), input.slice(1)) : input
  if (!path.isAbsolute(expanded)) {
    throw new Rejection('repo-path-not-absolute', `repo path must be absolute: ${input}`)
  }
  return path.normalize(expanded)
}

// Keeps what earlier runs recorded for repos that stay on the list.
export function withKnownWorktrees(current: readonly TaskRepo[], paths: readonly string[]): TaskRepo[] {
  const known = new Map(current.map((repo) => [repo.path, repo]))
  // The primary is where the agent works, so it is never only read.
  return [...new Set(paths)].map((repoPath, index) => {
    const repo = known.get(repoPath) ?? { path: repoPath, worktreePath: null, branch: null, startRef: null, start: null }
    return index === 0 && repo.reference ? { ...repo, reference: false } : repo
  })
}

// Keys are checked on import, but a branch name gets only what git and every shell take plainly.
export function branchKey(key: string): string {
  return key
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

export function branchSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '')
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory()
  } catch {
    return false
  }
}

export async function gitTopLevel(dir: string): Promise<string | null> {
  try {
    const { stdout } = await readSlot(() => execFileAsync('git', ['-C', dir, 'rev-parse', '--show-toplevel']))
    return path.normalize(stdout.trim())
  } catch {
    return null
  }
}

export type ProjectStatus = {
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  changes: number
}

export type ProjectHeadDetails = ProjectStatus & {
  ok: boolean
  head: string | null
  hasConflicts: boolean
}

const NOT_A_REPO: ProjectStatus = { branch: null, detached: false, upstream: null, ahead: 0, behind: 0, changes: 0 }

// One status call gives the branch, HEAD commit, upstream, conflict flag and uncommitted count.
// --no-optional-locks keeps it off index.lock, which the agent's own git commands in the same folder would trip on.
export async function projectHeadDetails(dir: string): Promise<ProjectHeadDetails> {
  let stdout: string
  try {
    ({ stdout } = await readSlot(() => execFileAsync('git', ['--no-optional-locks', '-C', dir, 'status', '--porcelain=v2', '--branch'])))
  } catch {
    return { ...NOT_A_REPO, ok: false, head: null, hasConflicts: false }
  }
  const lines = stdout.split('\n').filter(Boolean)
  const header = (key: string) => lines.find((line) => line.startsWith(`# branch.${key} `))?.slice(`# branch.${key} `.length) ?? null
  const oid = header('oid')
  const head = oid && oid !== '(initial)' ? oid : null
  const rawHead = header('head')
  const detached = rawHead === '(detached)'
  const counts = header('ab')?.match(/^\+(\d+) -(\d+)$/)
  let changes = 0
  let hasConflicts = false
  for (const line of lines) {
    if (line.startsWith('#')) continue
    changes++
    if (line.startsWith('u ')) hasConflicts = true
  }
  return {
    ok: true,
    branch: detached ? head?.slice(0, 7) ?? null : rawHead,
    detached,
    upstream: header('upstream'),
    ahead: Number(counts?.[1] ?? 0),
    behind: Number(counts?.[2] ?? 0),
    changes,
    head,
    hasConflicts
  }
}

export async function projectHead(dir: string): Promise<ProjectStatus> {
  const { ok: _ok, head: _head, hasConflicts: _hasConflicts, ...status } = await projectHeadDetails(dir)
  return status
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await readSlot(() => execFileAsync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]))
    return true
  } catch {
    return false
  }
}

function uniqueName(base: string, taken: Set<string>): string {
  let name = base
  for (let n = 2; taken.has(name); n++) {
    name = `${base}-${n}`
  }
  taken.add(name)
  return name
}

// Branches that dependencies left in each repo, keyed by the repo's top level.
async function dependencyBranches(dependencies: readonly Pick<Task, 'repos'>[]): Promise<Map<string, string[]>> {
  const branches = new Map<string, string[]>()
  for (const repo of dependencies.flatMap((dependency) => dependency.repos)) {
    const topLevel = repo.branch ? await gitTopLevel(repo.path) : null
    if (topLevel && repo.branch && (await branchExists(topLevel, repo.branch))) {
      branches.set(topLevel, [...new Set([...(branches.get(topLevel) ?? []), repo.branch])])
    }
  }
  return branches
}

async function worktreeGit(dir: string, args: readonly string[]): Promise<void> {
  try {
    await execFileAsync('git', ['-C', dir, ...args])
  } catch (error) {
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr).trim() : ''
    throw new Rejection('worktree-failed', stderr || `git ${args.join(' ')} failed`)
  }
}

type Creator = Pick<Receipt, 'owner' | 'kind' | 'branch' | 'source'>

export async function registeredCheckout(dir: string, gitDir: string): Promise<boolean> {
  const file = path.join(gitDir, 'gitdir')
  if (!await lstat(file).then((entry) => entry.isFile(), () => false)) return false
  const target = await readFile(file, 'utf8').catch(() => '')
  return !!target && !path.relative(path.join(dir, '.git'), path.resolve(gitDir, target.trim()))
}

async function inspectCheckout(dir: string, creator: Creator, start: TaskStart | null): Promise<Receipt> {
  const identity = await directoryIdentity(dir)
  if (!identity || !await lstat(path.join(dir, '.git')).then((file) => file.isFile(), () => false)) throw new Rejection('worktree-unsafe')
  const source = creator.source
  const [common, gitDir, top, head] = (await worktreeOutput(dir, [
    'rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir', '--show-toplevel', 'HEAD^{commit}'
  ])).split(/\r?\n/)
  const gitIdentity = gitDir && await directoryIdentity(path.normalize(gitDir))
  if (!common || !gitDir || !gitIdentity || !top || !head || path.relative(dir, top) ||
      path.relative(common, await worktreeOutput(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) ||
      !await registeredCheckout(dir, gitDir)) {
    throw new Rejection('worktree-unsafe')
  }
  // A branch may have advanced. Its current tip must still be the registered HEAD.
  const fields = await gitWorktreeFields(source)
  const index = fields.findIndex((field) => {
    const target = worktreeFieldPath(field)
    return target && !path.relative(target, dir)
  })
  const end = fields.indexOf('', index)
  const record = fields.slice(index + 1, end < 0 ? undefined : end)
  if (index <= 0 || !record.includes(`HEAD ${head}`) ||
      !record.includes(creator.branch ? `branch refs/heads/${creator.branch}` : 'detached') ||
      record.some((field) => /^(locked|prunable)( |$)/.test(field)) ||
      await directoryIdentity(dir) !== identity) throw new Rejection('worktree-unsafe')
  return { ...creator, identity, common: path.normalize(common), gitDir: path.normalize(gitDir), gitIdentity, head, start, madeParents: 0 }
}

async function reuseCheckout(checkouts: CheckoutStore, dir: string, creator: Creator, currentBranch = creator.branch): Promise<Receipt> {
  const saved = checkouts.get(dir)
  if (!saved) throw new Rejection('worktree-failed', dir)
  if (saved.owner !== creator.owner || saved.kind !== creator.kind || saved.branch !== creator.branch ||
      path.relative(saved.source, creator.source) || saved.identity !== await directoryIdentity(dir)) throw new Rejection('worktree-unsafe')
  const current = await inspectCheckout(dir, { ...creator, branch: currentBranch }, saved.start)
  if (current.identity !== saved.identity || current.gitIdentity !== saved.gitIdentity ||
      current.gitDir !== saved.gitDir || current.common !== saved.common ||
      (creator.branch === null && current.head !== saved.head)) throw new Rejection('worktree-unsafe')
  if (saved.cleanup === false) await verifyLegacyRegistration(checkouts, dir, saved)
  return saved
}

// Older cores could save a recovery receipt on the strength of a task edit.
// Check those receipts too, including while a redo is on its temporary branch.
async function verifyLegacyRegistration(checkouts: CheckoutStore, dir: string, receipt: Receipt): Promise<void> {
  const use = checkouts.firstTaskUse(receipt.owner, dir)
  if (!use) throw new Rejection('worktree-recovery-failed')
  const folder = await lstat(dir, { bigint: true })
  const registration = await lstat(receipt.gitDir, { bigint: true })
  if (folder.birthtimeNs < use.created || registration.birthtimeNs < use.created) throw new Rejection('worktree-recovery-failed')
  // A copied pointer or a newly registered worktree can still round-trip. File
  // creation times alone can also survive replacement on Windows.
  for (const file of [path.join(dir, '.git'), path.join(receipt.gitDir, 'gitdir'), path.join(receipt.gitDir, 'commondir')]) {
    const link = await lstat(file, { bigint: true })
    if (!link.isFile() || link.birthtimeNs < use.created || link.birthtimeNs >= use.started || link.mtimeNs >= use.started ||
        folder.birthtimeNs > link.mtimeNs || registration.birthtimeNs > link.mtimeNs) throw new Rejection('worktree-recovery-failed')
  }
}

// A pre-receipt task can resume only its persisted checkout. This never proves who created it.
async function taskCheckout(checkouts: CheckoutStore, repo: TaskRepo, dir: string, creator: Creator, retryBranch?: string): Promise<Receipt> {
  const saved = checkouts.get(dir)
  if (saved && saved.cleanup !== false) return reuseCheckout(checkouts, dir, creator, retryBranch)
  if (!repo.worktreePath) throw new Rejection('worktree-failed', dir)
  if (repo.worktreePath !== dir || !repo.start || repo.branch !== creator.branch || !checkouts.matchesTask(creator.owner, repo)) {
    throw new Rejection('worktree-recovery-failed')
  }
  try {
    if (saved) return await reuseCheckout(checkouts, dir, creator, retryBranch)
    if (retryBranch !== undefined) throw new Rejection('worktree-recovery-failed')
    const receipt = await inspectCheckout(dir, creator, repo.start)
    await verifyLegacyRegistration(checkouts, dir, receipt)
    await worktreeGit(dir, ['merge-base', '--is-ancestor', repo.start.commit, receipt.head])
    if (receipt.head !== await worktreeOutput(dir, ['rev-parse', `refs/heads/${repo.branch}`]) ||
        await directoryIdentity(dir) !== receipt.identity || await directoryIdentity(receipt.gitDir) !== receipt.gitIdentity ||
        checkouts.get(dir) || !checkouts.matchesTask(creator.owner, repo)) throw new Rejection('worktree-unsafe')
    const recovered = { ...receipt, cleanup: false }
    checkouts.save(dir, recovered)
    return recovered
  } catch {
    throw new Rejection('worktree-recovery-failed')
  }
}

// `args` add the worktree at `worktreePath`.
async function addWorktree(checkouts: CheckoutStore, creator: Creator, worktreePath: string, args: readonly string[], start: TaskStart | null = null): Promise<Receipt> {
  let parent = path.dirname(worktreePath)
  while (await lstat(parent).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT')) {
    if (parent === path.dirname(parent)) throw new Rejection('worktree-unsafe')
    parent = path.dirname(parent)
  }
  if (!await directoryIdentity(parent)) throw new Rejection('worktree-unsafe')
  const parentDir = path.dirname(worktreePath)
  const firstMade = await mkdir(parentDir, { recursive: true })
  const madeParents = !firstMade ? 0 : creator.kind === 'planning' && path.relative(firstMade, parentDir) ? 2 : 1
  const parentIdentity = await directoryIdentity(parentDir)
  // Even an empty directory can belong to someone else. Let Git reject stale registrations.
  if (!parentIdentity ||
      !await lstat(worktreePath).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT')) {
    throw new Rejection('worktree-failed', worktreePath)
  }
  await worktreeGit(creator.source, ['worktree', 'add', ...args])
  const receipt = await inspectCheckout(worktreePath, creator, start)
  if (!receipt.identity.startsWith(parentIdentity + '/')) throw new Rejection('worktree-unsafe')
  checkouts.save(worktreePath, { ...receipt, madeParents, setupPending: creator.kind === 'task' || creator.kind === 'conversation' })
  return receipt
}

// Each git repo gets its own worktree on the task's branch, under one task directory.
// The agent works in the primary worktree and gets the others as additional directories. A
// reference project is read where it is, git repo or not. Any other plain folder runs in place, so
// it can only be a task's sole repo.
const isReference = (repo: TaskRepo, index: number) => index > 0 && Boolean(repo.reference)

export async function prepareWorkspace(
  task: Pick<Task, 'id' | 'title' | 'repos' | 'source'> & Partial<Pick<Task, 'slug'>>,
  dependencies: readonly Pick<Task, 'repos'>[],
  location: string | CheckoutRoot,
  at = Date.now(),
  pinnedStarts: ReadonlyMap<string, string> = new Map()
): Promise<Workspace> {
  const { root: worktreesRoot, checkouts } = checkoutRoot(location)
  const shortId = shortTaskId(task.id)
  // An issue key in the branch name is how Jira links the branch to the issue.
  const slug = task.slug ?? branchSlug(task.title)
  const key = task.source ? branchKey(task.source.key) : ''
  const branch = `antumi/${key ? `${key}-` : ''}${shortId}${slug ? `-${slug}` : ''}`
  if (checkouts.redo(task.id)) throw new Rejection('worktree-redo-pending')
  const taskDir = path.join(worktreesRoot, shortId)
  const multi = task.repos.length > 1

  const resolved: { repo: TaskRepo; topLevel: string | null; reference: boolean }[] = []
  for (const [index, repo] of task.repos.entries()) {
    if (!(await isDirectory(repo.path))) {
      throw new Rejection('repo-not-found', `repo path does not exist: ${repo.path}`)
    }
    const topLevel = await gitTopLevel(repo.path)
    const reference = isReference(repo, index)
    if (multi && !topLevel && !reference) {
      throw new Rejection('repo-not-git', `every repo of a multi-repo task must be a git repo: ${repo.path}`)
    }
    resolved.push({ repo, topLevel, reference })
  }
  // Reading a folder of a repo the task also edits is no clash.
  const topLevels = resolved.flatMap(({ topLevel, reference }) => (topLevel && !reference ? [topLevel] : []))
  if (new Set(topLevels).size !== topLevels.length) {
    throw new Rejection('repo-duplicate', 'two entries point into the same git repo')
  }

  const stackable = await dependencyBranches(dependencies)
  // Reordering must not let a newly added repo claim a retained worktree's name.
  const taken = new Set(task.repos.flatMap((repo) => repo.worktreePath ? [path.basename(repo.worktreePath)] : []))
  const entries: WorkspaceEntry[] = []
  for (const { repo, topLevel, reference } of resolved) {
    const name = repo.worktreePath ? path.basename(repo.worktreePath) : uniqueName(path.basename(topLevel ?? repo.path), taken)
    const { startRef } = repo
    if (reference) {
      entries.push({ name, source: repo.path, dir: repo.path, branch: null, base: null, startRef: null, start: null, topLevel, created: false, reference })
    } else if (repo.worktreePath === repo.path && repo.branch === null && topLevel === repo.path) {
      // A task already working in its main project has no linked checkout to adopt.
      if (!await directoryIdentity(repo.path) || !await directoryIdentity(path.join(repo.path, '.git'))) throw new Rejection('worktree-unsafe')
      entries.push({ name, source: repo.path, dir: repo.path, branch: null, base: null, startRef, start: repo.start, topLevel, created: false, reference })
    } else if (!topLevel) {
      if (repo.worktreePath) throw new Rejection('worktree-unsafe')
      entries.push({ name, source: repo.path, dir: repo.path, branch: null, base: null, startRef, start: null, topLevel, created: false, reference })
    } else {
      // A start the task picked wins over a dependency's branch.
      const base = startRef === null ? onlyBranch(stackable, topLevel) : null
      const worktreePath = repo.worktreePath ?? path.join(taskDir, name)
      const repoBranch = repo.branch ?? branch
      let start = repo.start
      const created = !(await isDirectory(worktreePath))
      const creator: Creator = { owner: task.id, kind: 'task', branch: repoBranch, source: topLevel }
      if (created && repo.worktreePath) {
        const saved = checkouts.get(worktreePath)
        if (!saved || saved.cleanup === false) throw new Rejection('worktree-recovery-failed')
      }
      if (!created) {
        const receipt = await taskCheckout(checkouts, repo, worktreePath, creator)
        start = receipt.start
      } else if (await branchExists(topLevel, repoBranch)) {
        await addWorktree(checkouts, creator, worktreePath, [worktreePath, repoBranch], start)
      } else {
        const pinned = pinnedStarts.get(repo.path)
        const resolved = pinned ? { commit: pinned, start: { ref: 'HEAD', commit: pinned, note: null, at } } : await resolveStart(topLevel, startRef, base, at)
        // --no-track: the branch is the task's own, not a copy of the one it started from.
        await addWorktree(checkouts, creator, worktreePath, ['--no-track', '-b', repoBranch, worktreePath, resolved.commit], resolved.start)
        start = resolved.start
      }
      entries.push({ name, source: repo.path, dir: worktreePath, branch: repoBranch, base, startRef, start, topLevel, created, reference })
    }
  }

  if (multi) {
    await mkdir(taskDir, { recursive: true })
  }
  const first = entries[0]
  if (!first) {
    throw new Rejection('missing-repo')
  }
  const others = entries.slice(1)
  return {
    cwd: first.dir,
    extraDirs: others.filter((entry) => !entry.reference).map((entry) => entry.dir),
    referenceDirs: others.filter((entry) => entry.reference).map((entry) => entry.dir),
    multi,
    entries,
    repos: entries.map((entry, index) => ({
      path: entry.source,
      worktreePath: entry.dir === entry.source ? (entry.reference ? null : task.repos[index]?.worktreePath ?? null) : entry.dir,
      branch: entry.branch,
      startRef: entry.startRef,
      start: entry.start,
      ...(entry.reference ? { reference: true } : {})
    }))
  }
}

export async function verifyConversationCheckout(checkouts: CheckoutStore, owner: string, dir: string, source: string): Promise<void> {
  const saved = checkouts.get(dir)
  if (!saved) throw new Rejection('worktree-unsafe')
  await reuseCheckout(checkouts, dir, { kind: 'conversation', owner, source, branch: saved.branch })
}

export async function verifyDelegationCheckout(checkouts: CheckoutStore, owner: string, tree: Pick<AgentCallWorktree, 'dir' | 'source' | 'branch' | 'base'>): Promise<void> {
  const source = await gitTopLevel(tree.source)
  if (!source) throw new Rejection('worktree-unsafe')
  const saved = await reuseCheckout(checkouts, tree.dir, { kind: 'delegation', owner, source, branch: tree.branch })
  if (saved.head !== tree.base) throw new Rejection('worktree-unsafe')
}

// Lays out again a worktree cleaned while its conversation was archived, where it stood: on its
// branch while git still has that branch free, else detached at the commit it had out. False when
// neither can be, as when the repo or the commit is gone.
export async function restoreWorktree(repo: string, dir: string, branch: string | null, head: string, owner: string, checkouts: CheckoutStore): Promise<boolean> {
  const restore = (branch: string | null) => addWorktree(checkouts, { owner, kind: 'conversation', source: repo, branch }, dir,
    branch ? ['--quiet', dir, branch] : ['--quiet', '--detach', dir, head]).then(() => true, () => false)
  if (branch && await branchExists(repo, branch) && await restore(branch)) return true
  return restore(null)
}

// A conversation started in worktrees: each project's repo gets one under the conversation's
// directory, on a branch of its own from what the project has checked out. Uncommitted changes
// stay behind in the project.
// primaryStart: the commit the first project's branch starts from, where the user picked one;
// every other one starts from its project's HEAD.
export type ConversationWorktree = { dir: string; topLevel: string; created: boolean; head: string }

export async function prepareConversationWorktrees(conversationId: string, projects: readonly string[], location: string | CheckoutRoot, primaryStart?: string, kind: 'conversation' | 'delegation' = 'conversation'): Promise<ConversationWorktree[]> {
  const { root: worktreesRoot, checkouts } = checkoutRoot(location)
  const shortId = shortTaskId(conversationId)
  const branch = `antumi/${shortId}`
  const topLevels: string[] = []
  for (const project of projects) {
    const topLevel = await gitTopLevel(project)
    if (!topLevel) throw new Rejection('worktree-not-git', `not a git repo: ${project}`)
    if (topLevels.includes(topLevel)) throw new Rejection('repo-duplicate', 'two entries point into the same git repo')
    topLevels.push(topLevel)
  }
  const taken = new Set<string>()
  // Keep partial starts and their branches for explicit review. A hook may already
  // have written ignored data or launched a process in an earlier checkout.
  const made: ConversationWorktree[] = []
  for (const topLevel of topLevels) {
    const dir = path.join(worktreesRoot, shortId, uniqueName(path.basename(topLevel), taken))
    const creator = { owner: conversationId, kind, branch, source: topLevel }
    if (await isDirectory(dir)) {
      const { head } = await reuseCheckout(checkouts, dir, creator)
      made.push({ topLevel, dir, created: false, head })
      continue
    }
    const branched = !(await branchExists(topLevel, branch))
    const base = topLevel === topLevels[0] && primaryStart ? primaryStart : 'HEAD'
    const { head } = await addWorktree(checkouts, creator, dir, branched ? ['--quiet', '--no-track', '-b', branch, dir, base] : ['--quiet', dir, branch])
    made.push({ topLevel, dir, created: true, head })
  }
  return made
}

async function worktreeOutput(dir: string, args: readonly string[]): Promise<string> {
  try {
    return (await readSlot(() => execFileAsync('git', ['--no-optional-locks', '-C', dir, ...args]))).stdout.trim()
  } catch (error) {
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr).trim() : ''
    throw new Rejection('worktree-failed', stderr || `git ${args.join(' ')} failed`)
  }
}

// What a redo keeps of an attempt in one repo: everything it left, uncommitted work committed on
// top, on a branch of its own, so the task's branch can start again with nothing lost. Hooks are
// skipped and a missing identity filled in, as this commit is Antumi's keeping, not the user's.
async function saveAttemptWork(dir: string, attempt: number, verify: () => Promise<Receipt>): Promise<void> {
  if (await worktreeOutput(dir, ['status', '--porcelain'])) {
    const named = (await gitConfig(dir, 'user.name')) && (await gitConfig(dir, 'user.email'))
    const identity = named ? [] : ['-c', 'user.name=Antumi', '-c', 'user.email=antumi@localhost']
    await verify()
    await worktreeGit(dir, ['add', '-A'])
    await verify()
    await worktreeGit(dir, [...identity, 'commit', '--no-verify', '-q', '-m', `Antumi：第 ${attempt} 次尝试里没提交的改动`])
  }
}

async function gitConfig(dir: string, key: string): Promise<string | null> {
  try {
    return (await readSlot(() => execFileAsync('git', ['-C', dir, 'config', key]))).stdout.trim() || null
  } catch {
    return null
  }
}

// Starts each of a task's branches over for a redo, from what it would start from now. A worktree
// stays where it is, so what git ignores there (installed dependencies, local settings) is kept;
// one the user removed is laid out again at the next start. Returns the repos as they now stand
// and the branches the attempt's work was kept on.
export async function restartBranches(
  task: Pick<Task, 'repos' | 'id'>,
  dependencies: readonly Pick<Task, 'repos'>[],
  attempt: number,
  checkouts: CheckoutStore,
  at = Date.now()
): Promise<{ repos: TaskRepo[]; kept: { path: string; branch: string }[] }> {
  const editable = task.repos.filter((repo) => !repo.reference && repo.branch)
  let plan = checkouts.redo(task.id)
  if (plan) {
    if (plan.attempt !== attempt || plan.repos.length !== editable.length) throw new Rejection('worktree-unsafe')
    // A retry may find a checkout on the kept branch. Never adopt a missing
    // receipt here, even when the path and branch still match the plan.
    for (const [index, { path, source, dir, branch, kept, start }] of plan.repos.entries()) {
      const repo = editable[index]
      if (!repo || repo.path !== path || repo.branch !== branch || repo.worktreePath !== dir ||
          !!dir !== !!start || await gitTopLevel(path) !== source) throw new Rejection('worktree-unsafe')
      if (!dir) continue
      const current = await worktreeOutput(dir, ['branch', '--show-current'])
      if (current !== branch && current !== kept) throw new Rejection('worktree-unsafe')
      await taskCheckout(checkouts, repo, dir, { owner: task.id, kind: 'task', source, branch }, current)
    }
  } else {
    const repos: Redo['repos'] = []
    // Resolving a remote start may fetch, so verify all checkouts first.
    for (const repo of editable) {
      const source = await gitTopLevel(repo.path)
      const branch = repo.branch
      if (!source || !branch) throw new Rejection('worktree-unsafe')
      const dir = repo.worktreePath
      if (dir) await taskCheckout(checkouts, repo, dir, { owner: task.id, kind: 'task', source, branch })
      repos.push({ path: repo.path, source, dir, branch, head: null, kept: null, start: null, done: false })
    }
    const stackable = await dependencyBranches(dependencies)
    for (const [index, entry] of repos.entries()) {
      if (!entry.dir) continue
      const { startRef } = editable[index]!
      const base = startRef === null ? onlyBranch(stackable, entry.source) : null
      entry.start = (await resolveStart(entry.source, startRef, base, at)).start
    }
    for (const [index, entry] of repos.entries()) {
      const { source, dir, branch, start } = entry
      if (dir) {
        await saveAttemptWork(dir, attempt, () => reuseCheckout(checkouts, dir, { owner: task.id, kind: 'task', source, branch }))
      }
      if (!dir && !await branchExists(source, branch)) { entry.done = true; continue }
      entry.head = await worktreeOutput(source, ['rev-parse', `refs/heads/${branch}`])
      if (entry.head === editable[index]?.start?.commit && (!start || entry.head === start.commit)) continue
      let kept = `${branch}-try${attempt}`
      for (let n = 2; await branchExists(source, kept); n++) kept = `${branch}-try${attempt}-${n}`
      entry.kept = kept
    }
    plan = { attempt, repos }
    checkouts.saveRedo(task.id, plan)
  }
  for (const entry of plan.repos) {
    const { source, dir, branch, head, kept, start } = entry
    const tip = (name: string) => worktreeOutput(source, ['rev-parse', '--verify', `refs/heads/${name}`])
    const renamed = kept && await branchExists(source, kept)
    if (renamed && await tip(kept) !== head) throw new Rejection('worktree-unsafe')
    if (entry.done && kept && !renamed) throw new Rejection('worktree-unsafe')
    if (dir && start) {
      const creator: Creator = { owner: task.id, kind: 'task', source, branch }
      const current = await worktreeOutput(dir, ['branch', '--show-current'])
      if (current !== branch && (!renamed || current !== kept)) throw new Rejection('worktree-unsafe')
      const saved = await reuseCheckout(checkouts, dir, creator, current)
      const finished = current === branch && (!kept || renamed)
      if (await tip(current) !== (finished ? start.commit : head)) throw new Rejection('worktree-unsafe')
      if (!finished) {
        if (entry.done || !kept || await worktreeOutput(dir, ['status', '--porcelain'])) throw new Rejection('worktree-unsafe')
        if (renamed && await branchExists(source, branch)) throw new Rejection('worktree-unsafe')
        if (!renamed) {
          await reuseCheckout(checkouts, dir, creator)
          await worktreeGit(dir, ['branch', '-m', branch, kept])
        }
        // Neither a newly created branch nor ignored files may be overwritten on retry.
        await reuseCheckout(checkouts, dir, creator, kept)
        await worktreeGit(dir, ['checkout', '-q', '--no-overwrite-ignore', '--no-track', '-b', branch, start.commit])
        await reuseCheckout(checkouts, dir, creator)
        if (await tip(branch) !== start.commit) throw new Rejection('worktree-unsafe')
      }
      if (!entry.done) checkouts.save(dir, { ...saved, head: start.commit, start })
    } else if (renamed || !head) {
      if (await branchExists(source, branch)) throw new Rejection('worktree-unsafe')
    } else if (kept) {
      if (await tip(branch) !== head || (await gitWorktreeFields(source)).includes(`branch refs/heads/${branch}`)) {
        throw new Rejection('worktree-unsafe')
      }
      await worktreeGit(source, ['branch', '-m', branch, kept])
    }
    if (!entry.done) {
      entry.done = true
      checkouts.saveRedo(task.id, plan)
    }
  }
  const byPath = new Map(plan.repos.map((entry) => [entry.path, entry]))
  const repos = task.repos.map((repo) => {
    const entry = byPath.get(repo.path)
    return entry && !repo.reference ? { ...repo, start: entry.start } : repo
  })
  const kept = plan.repos.flatMap((entry) => entry.kept ? [{ path: entry.path, branch: entry.kept }] : [])
  return { repos, kept }
}

// Stack on a dependency's branch only when exactly one dependency left one in the repo; with
// several there is no single right base.
function onlyBranch(stackable: ReadonlyMap<string, string[]>, topLevel: string): string | null {
  const candidates = stackable.get(topLevel) ?? []
  return candidates.length === 1 ? (candidates[0] ?? null) : null
}

export async function startOptions(task: Pick<Task, 'repos'>, dependencies: readonly Pick<Task, 'repos'>[]): Promise<RepoStartOptions[]> {
  const stackable = await dependencyBranches(dependencies)
  return Promise.all(task.repos.map(async (repo) => {
    const topLevel = await gitTopLevel(repo.path)
    return repoStartOptions(repo.path, topLevel, topLevel ? onlyBranch(stackable, topLevel) : null)
  }))
}

export type RefineWorkspace = {
  cwd: string
  dirs: string[]
  // Dependency branches already contained in the code the agent reads.
  landed: ReadonlySet<string>
  // What each planning checkout holds, by its folder; a repo read where it is has none.
  starts: ReadonlyMap<string, TaskStart>
  // The reference projects among dirs, which execution reads where they are too.
  references: ReadonlySet<string>
}

// Planning checkouts: the code a task's branch would start from, checked out with no branch, apart
// from the task's worktrees, which only execution lays out.
function planningRoot(worktreesRoot: string, taskId: string): string {
  return path.join(worktreesRoot, shortTaskId(taskId), '.planning')
}

async function isAncestor(dir: string, branch: string): Promise<boolean> {
  try {
    await readSlot(() => execFileAsync('git', ['-C', dir, 'merge-base', '--is-ancestor', `refs/heads/${branch}`, 'HEAD']))
    return true
  } catch {
    return false
  }
}

// Planning only reads, and only tasks that never ran plan, so it makes no branch: each git repo is
// read at the commit the task's branch would start from, in a planning checkout, or where it is
// when that start is what the project has checked out. `refresh` moves an existing checkout to
// the start as it is now; a planning conversation picked up again keeps reading what it read.
export async function prepareRefineWorkspace(
  task: Pick<Task, 'id' | 'repos'>,
  dependencies: readonly Pick<Task, 'status' | 'repos'>[],
  location: string | CheckoutRoot,
  { refresh = true, at = Date.now() }: { refresh?: boolean; at?: number } = {}
): Promise<RefineWorkspace> {
  const stackable = await dependencyBranches(dependencies)
  const { root: worktreesRoot, checkouts } = checkoutRoot(location)
  const root = planningRoot(worktreesRoot, task.id)
  const previous = new Map<string, string>()
  for (const dir of checkouts.owned(task.id)) {
    const saved = checkouts.get(dir)
    if (saved?.kind === 'planning' && path.dirname(dir) === root && !previous.has(saved.source)) previous.set(saved.source, dir)
  }
  const taken = new Set<string>()
  const dirs: string[] = []
  const starts = new Map<string, TaskStart>()
  const references = new Set<string>()
  for (const [index, repo] of task.repos.entries()) {
    if (!(await isDirectory(repo.path))) {
      throw new Rejection('repo-not-found', `repo path does not exist: ${repo.path}`)
    }
    if (isReference(repo, index)) {
      dirs.push(repo.path)
      references.add(repo.path)
      continue
    }
    const topLevel = await gitTopLevel(repo.path)
    if (!topLevel) {
      dirs.push(repo.path)
      continue
    }
    const name = uniqueName(path.basename(topLevel), taken)
    let checkout = previous.get(topLevel) ?? path.join(root, name)
    const creator: Creator = { kind: 'planning', owner: task.id, branch: null, source: topLevel }
    let receipt: Receipt | undefined
    if (previous.has(topLevel) || await lstat(checkout).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) {
      // A resume must find the original checkout. Replanning can leave a replacement untouched.
      try {
        receipt = await reuseCheckout(checkouts, checkout, creator)
      } catch (error) {
        if (!refresh) throw error
        checkout = path.join(root, randomUUID())
      }
    }
    if (receipt && !refresh) {
      dirs.push(checkout)
      if (receipt.start) starts.set(checkout, receipt.start)
      continue
    }
    const resolved = await resolveStart(topLevel, repo.startRef, repo.startRef === null ? onlyBranch(stackable, topLevel) : null, at)
    if (resolved.head) {
      dirs.push(repo.path)
      continue
    }
    if (receipt) {
      const held = await worktreeOutput(checkout, ['for-each-ref', '--contains', 'HEAD', '--count=1', '--format=%(refname)'])
      if (!held || await worktreeOutput(checkout, ['status', '--porcelain', '--ignore-submodules=none']) ||
          (await keptLeftovers(checkout, topLevel))?.length !== 0 ||
          (await reuseCheckout(checkouts, checkout, creator)).head !== receipt.head) throw new Rejection('worktree-unsafe')
      await worktreeGit(checkout, ['checkout', '--quiet', '--no-overwrite-ignore', '--detach', resolved.commit])
      checkouts.save(checkout, { ...receipt, head: resolved.commit, start: resolved.start })
    } else {
      await addWorktree(checkouts, creator, checkout, ['--quiet', '--detach', checkout, resolved.commit], resolved.start)
    }
    dirs.push(checkout)
    starts.set(checkout, resolved.start)
  }
  const first = dirs[0]
  if (!first) {
    throw new Rejection('missing-repo')
  }
  const landed = new Set<string>()
  const branches = dependencies
    .filter((dependency) => isFinished(dependency.status))
    .flatMap((dependency) => dependency.repos.flatMap((repo) => (repo.branch ? [repo.branch] : [])))
  for (const branch of new Set(branches)) {
    for (const dir of dirs) {
      if (await isAncestor(dir, branch)) {
        landed.add(branch)
        break
      }
    }
  }
  return { cwd: first, dirs, landed, starts, references }
}

export async function removePlanningCheckouts(taskId: string, location: string | CheckoutRoot,
  remove: (dir: string, identity: string, repo: string) => Promise<boolean>): Promise<void> {
  const { root, checkouts } = checkoutRoot(location)
  for (const dir of checkouts.owned(taskId)) {
    const receipt = checkouts.get(dir)
    if (receipt?.kind !== 'planning' || path.dirname(dir) !== planningRoot(root, taskId)) continue
    if (await directoryIdentity(dir) === receipt.identity) await remove(dir, receipt.identity, receipt.source).catch(() => false)
  }
}
