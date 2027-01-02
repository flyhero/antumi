import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as gitReads from './git-changes'
import { checkCleanWorktree, rpcSchemas, Task, type PullRequestLink, type PullRequestStatus, type TaskStatus } from '@antumi/protocol'
import { WorktreeService, type WorktreeConversations, type WorktreeTasks } from './worktree-service'
import { deleteProvenWorktreeBranch } from './worktree-branch-clean'
import { directoryIdentity } from './directory-identity'
import { WorktreeRoots } from './worktree-roots'
import { TaskStore } from './task-store'
import { TerminalService } from './terminal-service'
import { daemonSchemas } from '@antumi/protocol/node'

describe('WorktreeService', () => {
  let dir: string
  let root: string
  let app: string
  let tasks: Task[]
  let released: string[]
  let forgotten: string[]
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
  const id = (prefix: string) => `${prefix.padEnd(8, '0')}-0000-4000-8000-000000000000`
  // A worktree where Antumi lays one out, on a branch or, for planning, at a commit with none.
  const record = async (at: string, prefix: string, kind: 'task' | 'conversation' | 'delegation' = 'task') => {
    const gitDir = path.normalize(git(at, 'rev-parse', '--absolute-git-dir'))
    new WorktreeRoots(root).checkouts.save(at, {
      kind, owner: id(prefix), source: app, identity: (await directoryIdentity(at))!, madeParents: 1,
      common: path.join(app, '.git'), gitDir, gitIdentity: (await directoryIdentity(gitDir))!,
      head: git(at, 'rev-parse', 'HEAD'), branch: `antumi/${prefix}`, start: null
    })
  }
  const worktree = async (prefix: string, { planning = false, kind = 'task' }: {
    planning?: boolean; kind?: 'task' | 'conversation' | 'delegation'
  } = {}) => {
    const at = planning ? path.join(root, id(prefix).slice(0, 8), '.planning', 'app') : path.join(root, id(prefix).slice(0, 8), 'app')
    if (planning) git(app, 'worktree', 'add', '-q', '--detach', at, 'origin/main')
    else git(app, 'worktree', 'add', '-q', '--no-track', '-b', `antumi/${prefix}`, at, 'origin/main')
    if (!planning) await record(at, prefix, kind)
    return at
  }
  const task = (prefix: string, status: TaskStatus, worktreePath: string | null) => {
    const made = Task.parse({
      id: id(prefix), title: prefix, details: '', status, dependsOn: [], agent: 'claude', sessionId: null, createdAt: 0, updatedAt: 0,
      repos: [{ path: app, worktreePath, branch: worktreePath ? `antumi/${prefix}` : null }]
    })
    tasks.push(made)
    return made
  }
  let busy: Set<string>
  const hooks: WorktreeTasks = {
    list: () => tasks,
    inUse: async () => busy,
    releaseAgent: async (taskId) => {
      released.push(taskId)
    },
    forgetWorktree: (_taskId, worktreePath) => {
      forgotten.push(worktreePath)
    }
  }
  // Each counts its own notices: a count a finished test left running must not land in the next.
  const counted = () => {
    let changes = 0
    return { worktrees: new WorktreeService(root, hooks, () => changes++), changes: () => changes }
  }
  const service = () => counted().worktrees
  const cleanListed = async (service: WorktreeService, paths: string[], branches = false) => {
    const list = await service.list(undefined, false, undefined, false, paths)
    return service.clean(paths, branches, undefined, paths.map((dir) => list.find((row) => row.path === dir)?.cleanId ?? ''))
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-worktrees-'))
    root = path.join(dir, 'worktrees')
    const origin = path.join(dir, 'origin.git')
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin)
    const seed = path.join(dir, 'seed')
    git(dir, 'init', '-q', '-b', 'main', seed)
    git(seed, 'commit', '-q', '--allow-empty', '-m', 'init')
    git(seed, 'push', '-q', origin, 'main')
    app = path.join(dir, 'app')
    git(dir, 'clone', '-q', origin, app)
    tasks = []
    released = []
    forgotten = []
    busy = new Set()
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('同一范围的多次刷新最多再补扫一轮，定向查询与下一轮刷新独立执行', async () => {
    await worktree('d')
    const list = vi.fn(() => [])
    const worktrees = new WorktreeService(root, hooks, () => {}, { all: () => [], list })
    await Promise.all([worktrees.list(), worktrees.list(), worktrees.list(), worktrees.list(), worktrees.list(undefined, true), worktrees.list([])])
    expect(list).toHaveBeenCalledTimes(4)
    list.mockImplementationOnce(() => { throw new Error('读取失败') })
    await expect(worktrees.list()).rejects.toThrow('读取失败')
    await expect(worktrees.list()).resolves.toHaveLength(1)
    expect(list).toHaveBeenCalledTimes(6)
    await worktrees.close()
  })

  it('清理后不复用清理前开始的扫描，晚到的旧结果也不再显示已删除的工作树', async () => {
    const at = await worktree('d')
    task('d', 'done', at)
    let release = () => {}
    const pending = new Promise<void>((resolve) => { release = resolve })
    const inUse = vi.fn(hooks.inUse).mockImplementationOnce(async () => { await pending; return busy })
    const worktrees = new WorktreeService(root, { ...hooks, inUse }, () => {})
    const before = worktrees.list()
    const joined = worktrees.list()
    try {
      await vi.waitFor(() => expect(inUse).toHaveBeenCalledOnce())
      expect(await cleanListed(worktrees, [at])).toMatchObject([{ removed: true }])
      await expect(worktrees.list()).resolves.toEqual([])
    } finally {
      release()
    }
    expect(await Promise.all([before, joined])).toEqual([[], []])
  })

  it('扫描期间状态有变时，之后的刷新拿到新状态，且多次刷新只补扫一轮', async () => {
    const at = await worktree('d')
    task('d', 'running', at)
    busy = new Set([id('d')])
    let release = () => {}
    const pending = new Promise<void>((resolve) => { release = resolve })
    // Pause the live read after the initial reference-path lookup.
    const inUse = vi.fn(hooks.inUse).mockImplementationOnce(hooks.inUse)
      .mockImplementationOnce(async () => { const then = busy; await pending; return then })
    const worktrees = new WorktreeService(root, { ...hooks, inUse }, () => {})
    const before = worktrees.list()
    await vi.waitFor(() => expect(inUse).toHaveBeenCalledTimes(2))
    busy = new Set()
    const after = [worktrees.list(), worktrees.list(), worktrees.list()]
    release()
    expect(await before).toMatchObject([{ path: at, inUse: true }])
    for (const list of await Promise.all(after)) expect(list).toMatchObject([{ path: at, inUse: false }])
    expect(inUse).toHaveBeenCalledTimes(4)
    await worktrees.close()
  })

  it('大量工作树不会同时向共享队列提交全部 Git 检查', async () => {
    for (let i = 0; i < 12; i++) {
      const folder = path.join(root, i.toString(16).padStart(8, '0'))
      mkdirSync(folder, { recursive: true })
      writeFileSync(path.join(folder, '.git'), '')
    }
    let active = 0
    let peak = 0
    const read = vi.spyOn(gitReads, 'gitOrNull').mockImplementation(async () => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      return null
    })
    try {
      const list = await service().list()
      expect(list).toHaveLength(12)
      expect(peak).toBeLessThanOrEqual(6)
    } finally {
      read.mockRestore()
    }
  })

  it('finds an external squash after main advances, until the branch changes', async () => {
    const at = await worktree('d')
    task('d', 'done', at)
    for (const content of ['first', 'second']) {
      writeFileSync(path.join(at, 'file'), content)
      git(at, 'add', 'file')
      git(at, 'commit', '-qm', content)
    }
    git(app, 'merge', '--squash', 'antumi/d')
    git(app, 'commit', '-qm', 'squash')
    const squash = git(app, 'rev-parse', 'HEAD')
    writeFileSync(path.join(app, 'other'), 'later')
    git(app, 'add', 'other')
    git(app, 'commit', '-qm', 'advance main')
    git(app, 'push', '-q', 'origin', 'main')
    const worktrees = service()
    expect((await worktrees.list())[0]).toMatchObject({
      pullRequest: null, unmerged: { count: 2, into: 'origin/main', matchingCommit: squash }
    })
    writeFileSync(path.join(at, 'file'), 'third')
    git(at, 'commit', '-qam', 'more work')
    expect((await worktrees.list())[0]?.unmerged).toEqual({ count: 3, into: 'origin/main' })
  })

  it('only describes a merged PR for its own repository and head', async () => {
    const at = await worktree('d')
    const done = task('d', 'done', at)
    const otherRepo = path.join(dir, 'other')
    const otherAt = path.join(path.dirname(at), 'other')
    git(dir, 'clone', '-q', app, otherRepo)
    git(otherRepo, 'worktree', 'add', '-q', '-b', 'antumi/d', otherAt, 'origin/main')
    done.repos.push({ path: otherRepo, worktreePath: otherAt, branch: 'antumi/d', startRef: null, start: null })
    const headSha = git(at, 'rev-parse', 'HEAD')
    const status: PullRequestStatus = { state: 'merged', headSha, base: 'main', draft: false, title: 'work', mergeable: 'unknown',
      checks: [], reviews: [], comments: [], mergedAt: 1, updatedAt: 1 }
    const merged: PullRequestLink = {
      taskId: done.id, repoPath: app, repo: { host: 'github', owner: 'o', name: 'r' },
      headBranch: 'antumi/d', base: 'main', number: 7, url: 'https://github.com/o/r/pull/7',
      status, problem: null, fetchedAt: 1, refreshing: false
    }
    const open: PullRequestLink = {
      ...merged, repoPath: otherRepo, repo: { host: 'github', owner: 'o', name: 'other' },
      number: 8, url: 'https://github.com/o/other/pull/8',
      status: { ...status, state: 'open', mergedAt: null }
    }
    const worktrees = new WorktreeService(root, hooks, () => {}, undefined, undefined, () => [merged, open])
    const listed = await worktrees.list()
    expect(listed.find((row) => row.path === at)?.pullRequest).toMatchObject({ number: 7, state: 'merged' })
    expect(listed.find((row) => row.path === otherAt)?.pullRequest).toMatchObject({ number: 8, state: 'open' })
    git(at, 'commit', '-q', '--allow-empty', '-m', 'later')
    expect((await worktrees.list()).find((row) => row.path === at)?.pullRequest).toBeNull()
  })

  async function completed(prefix: string) {
    const at = await worktree(prefix)
    const done = task(prefix, 'done', at)
    const member = done.repos[0]!
    member.start = { ref: 'origin/main', commit: git(at, 'rev-parse', 'HEAD'), note: null, at: 0 }
    return { at, done, member }
  }

  const hasBranch = (prefix: string) => git(app, 'branch', '--list', `antumi/${prefix}`) !== ''

  it('never offers a recovered task receipt for automatic or explicit cleanup', async () => {
    const { at } = await completed('ab')
    const checkouts = new WorktreeRoots(root).checkouts
    checkouts.save(at, { ...checkouts.get(at)!, cleanup: false })
    const worktrees = service()
    const [row] = await worktrees.list()
    expect(row).toMatchObject({ path: at, place: 'storage', protected: 'worktree-unsafe' })
    expect(await worktrees.idle(later())).toEqual([])
    expect(await worktrees.clean([at], false, row?.externalId)).toMatchObject([{ removed: false, reason: 'worktree-unsafe' }])
    expect(existsSync(at)).toBe(true)
  })

  it('only deletes local task branches when opted in and proven against their recorded base', async () => {
    const keep = (await completed('aa')).at
    const gone = (await completed('bb')).at
    git(app, 'update-ref', 'refs/remotes/origin/antumi/bb', 'HEAD')
    const worktrees = service()
    expect(await cleanListed(worktrees, [keep])).toEqual([{ path: keep, removed: true, reason: null }])
    expect(hasBranch('aa')).toBe(true)
    expect(await cleanListed(worktrees, [gone], true)).toMatchObject([
      { removed: true, branch: { name: 'antumi/bb', deleted: true, base: 'origin/main' } }
    ])
    expect(hasBranch('bb')).toBe(false)
    expect(git(app, 'rev-parse', 'refs/remotes/origin/antumi/bb')).toBe(git(app, 'rev-parse', 'HEAD'))
  })

  it('keeps the branch for an unmerged commit or an unknown base and keeps a dirty checkout', async () => {
    const pending = (await completed('aa')).at
    git(pending, 'commit', '--allow-empty', '-qm', 'unmerged but same tree')
    const missing = await completed('bb')
    missing.member.start = null
    const dirty = (await completed('cc')).at
    writeFileSync(path.join(dirty, 'draft'), 'keep this')
    const results = await cleanListed(service(), [pending, missing.at, dirty], true)
    expect(results).toMatchObject([
      { removed: true, branch: { deleted: false, reason: 'not-merged', base: 'origin/main' } },
      { removed: true, branch: { deleted: false, reason: 'no-base' } },
      { removed: false, reason: 'worktree-dirty' }
    ])
    expect(['aa', 'bb', 'cc'].every(hasBranch)).toBe(true)
    expect(existsSync(path.join(dirty, 'draft'))).toBe(true)
  })

  it('does not substitute an edited start choice or the default branch for a recorded base', async () => {
    const { at, member } = await completed('aa')
    git(at, 'commit', '--allow-empty', '-qm', 'unmerged on release')
    git(app, 'branch', 'release', 'HEAD')
    git(app, 'merge', '--ff-only', 'antumi/aa')
    git(app, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    member.start = { ref: 'release', commit: git(app, 'rev-parse', 'release'), note: null, at: 0 }
    member.startRef = 'refs/heads/main'
    expect(await cleanListed(service(), [at], true)).toMatchObject([
      { removed: true, branch: { deleted: false, reason: 'not-merged', base: 'release' } }
    ])
    expect(hasBranch('aa')).toBe(true)
  })

  it('rechecks ancestry when the base changes after proof', async () => {
    const { at } = await completed('aa')
    const old = git(at, 'rev-parse', 'HEAD')
    git(at, 'commit', '--allow-empty', '-qm', 'can be merged')
    const oid = git(at, 'rev-parse', 'HEAD')
    const baseRef = 'refs/heads/release'
    git(app, 'update-ref', baseRef, oid)
    git(app, 'worktree', 'remove', at)
    git(app, 'update-ref', baseRef, old)
    const proof = { ref: 'refs/heads/antumi/aa', oid, base: 'release', baseRef }
    expect(await deleteProvenWorktreeBranch(app, 'antumi/aa', proof, () => null)).toMatchObject({ deleted: false, reason: 'not-merged' })
    expect(hasBranch('aa')).toBe(true)
  })

  it('trusts the exact merged PR head, but not a branch advanced after squash or used by an archive', async () => {
    for (const prefix of ['aa', 'bb', 'cc']) {
      const { at, done } = await completed(prefix)
      git(at, 'commit', '--allow-empty', '-qm', 'unmerged by ancestry')
      const headSha = git(at, 'rev-parse', 'HEAD')
      if (prefix === 'bb') git(at, 'commit', '--allow-empty', '-qm', 'later')
      const link: PullRequestLink = {
        taskId: done.id, repoPath: app, repo: { host: 'github', owner: 'o', name: 'r' },
        headBranch: `antumi/${prefix}`, base: 'release', number: 7, url: 'https://github.com/o/r/pull/7',
        status: { state: 'merged', headSha, base: 'release', draft: false, title: 'work', mergeable: 'unknown',
          checks: [], reviews: [], comments: [], mergedAt: 1, updatedAt: 1 },
        problem: null, fetchedAt: 1, refreshing: false
      }
      const worktrees = new WorktreeService(root, hooks, () => {},
        { list: () => [], archivedWorktrees: (_repo, branch) => branch === 'antumi/cc' },
        undefined, (taskId) => taskId === done.id ? [link] : [])
      const result = (await cleanListed(worktrees, [at], true))[0]
      expect(result).toMatchObject({ removed: true, branch: prefix === 'aa' ? { deleted: true, base: 'release' }
        : { deleted: false, reason: prefix === 'bb' ? 'not-merged' : 'archived' } })
      expect(hasBranch(prefix)).toBe(prefix !== 'aa')
    }
  })

  it('deletes the branch of a task on a folder inside the repo, and reports nothing for a branch no task owns', async () => {
    const { at, member } = await completed('aa')
    member.path = path.join(app, 'sub')
    mkdirSync(member.path)
    const orphan = await worktree('bb')
    const [inside, other] = await cleanListed(service(), [at, orphan], true)
    expect(inside).toMatchObject({ removed: true, branch: { deleted: true, base: 'origin/main' } })
    expect(other).toEqual({ path: orphan, removed: false, reason: 'worktree-not-found' })
    expect(hasBranch('aa')).toBe(false)
    expect(hasBranch('bb')).toBe(true)
  })

  it('keeps a completed branch when a pending task will start from it', async () => {
    const { at, done } = await completed('aa')
    const next = task('bb', 'pending', null)
    next.dependsOn = [done.id]
    expect(await cleanListed(service(), [at], true)).toMatchObject([
      { removed: true, branch: { deleted: false, reason: 'task-dependency' } }
    ])
    expect(hasBranch('aa')).toBe(true)
  })

  it('rechecks other checkouts and requires the checked OID when deleting a ref', async () => {
    const at = (await completed('aa')).at
    const oid = git(at, 'rev-parse', 'HEAD')
    const proof = { ref: 'refs/heads/antumi/aa', oid, base: 'main' }
    expect(await deleteProvenWorktreeBranch(app, 'antumi/aa', proof, () => null)).toMatchObject({ deleted: false, reason: 'checked-out' })
    git(at, 'commit', '--allow-empty', '-qm', 'concurrent')
    const newOid = git(at, 'rev-parse', 'HEAD')
    git(app, 'worktree', 'remove', at)
    expect(await deleteProvenWorktreeBranch(app, 'antumi/aa', proof, () => null)).toMatchObject({ deleted: false, reason: 'branch-changed' })
    expect(git(app, 'rev-parse', proof.ref)).toBe(newOid)
  })

  it('lists every worktree Antumi laid out, with its task and what git says of it', async () => {
    const done = await worktree('d')
    git(done, 'commit', '-q', '--allow-empty', '-m', 'work')
    task('d', 'done', done)
    const review = await worktree('r')
    writeFileSync(path.join(review, 'new.txt'), 'x')
    task('r', 'review', review)
    const orphan = await worktree('e')
    const planning = await worktree('p', { planning: true })
    task('p', 'pending', null)
    const alone = await worktree('a', { planning: true })
    git(alone, 'commit', '-q', '--allow-empty', '-m', 'only here')
    const locked = await worktree('l')
    git(app, 'worktree', 'lock', locked)
    task('l', 'done', locked)
    busy.add(id('l'))

    const listed = new Map((await service().list()).map((each) => [each.path, each]))
    expect([...listed.keys()].sort()).toEqual([done, review, orphan, planning, alone, locked].sort())
    expect(listed.get(done)).toMatchObject({
      repo: realpathSync(app), branch: 'antumi/d', taskId: id('d'), planning: false, changes: 0,
      unmerged: { count: 1, into: 'origin/main' }, alone: false, locked: false, size: null
    })
    expect(listed.get(review)).toMatchObject({ taskId: id('r'), changes: 1, unmerged: { count: 0, into: 'origin/main' } })
    expect(listed.get(orphan)).toMatchObject({ taskId: null, branch: 'antumi/e', changes: 0 })
    expect(listed.get(planning)).toMatchObject({ taskId: null, place: 'storage', planning: true, branch: null, alone: false })
    expect(listed.get(alone)).toMatchObject({ taskId: null, planning: true, alone: true })
    expect(listed.get(locked)).toMatchObject({ locked: true, inUse: true })
    expect(listed.get(done)?.inUse).toBe(false)
  })

  it('filters managed checkouts by repository before taking the first page', async () => {
    const { at } = await completed('aa')
    const seed = path.join(dir, 'seed')
    const other = path.join(dir, 'zz-other')
    git(seed, 'worktree', 'add', '-q', '-b', 'other', other)
    const w = service()
    try {
      const page = { pageSize: 1 }
      const [own, found] = await Promise.all([app, seed].map((project) => w.list(undefined, true, project, false, undefined, page)))
      expect(own).toMatchObject([{ path: at, cleanId: expect.any(String) }])
      expect(found).toMatchObject([{ path: other, externalId: expect.any(String) }])
      expect(found?.[0]?.nextPath).toBeUndefined()
    } finally { await w.close() }
  })

  it('shares a follow-up per project and invalidates reads that predate cleanup', async () => {
    const { at } = await completed('ac')
    const w = service()
    const [row] = await w.list(undefined, false, undefined, false, [at])
    const recent = vi.spyOn(hooks, 'inUse')
    let release = () => {}
    const waiting = new Promise<void>((resolve) => { release = resolve })
    recent.mockImplementationOnce(async () => { await waiting; return busy })
    const before = w.list()
    const joined = w.list()
    try {
      await vi.waitFor(() => expect(recent).toHaveBeenCalled())
      expect((await w.clean([at], false, undefined, [row!.cleanId!]))[0]?.removed).toBe(true)
    } finally {
      release()
      recent.mockRestore()
    }
    expect(await Promise.all([before, joined])).toEqual([[], []])
    const projects: string[] = []
    const calls = vi.spyOn(w, 'list')
    const other = path.join(dir, 'seed')
    const reads = [app, app, app, other].map((project) => w.list(undefined, true, project))
    await Promise.all(reads)
    for (const call of calls.mock.calls.slice(4)) projects.push(call[2]!)
    expect(projects).toEqual([app])
    await w.close()
  })

  it('lets a skipped checkout use its own budget without bypassing the removal walk', async () => {
    const large = await completed('aa')
    const small = await completed('bb')
    writeFileSync(path.join(large.at, 'more'), 'data')
    let notices = 0
    const w = new WorktreeService(root, hooks, () => notices++, undefined, undefined, undefined, undefined, undefined, 1)
    await w.list()
    await expect.poll(() => notices).toBe(1)
    const skipped = (await w.list()).find((item) => item.path === small.at)!
    expect(skipped).toMatchObject({ size: null, counting: false, measurementDeferred: true })
    expect(skipped.measurementUnsafe).not.toBe(true)
    expect(checkCleanWorktree(skipped, small.done)).toBe('worktree-unmeasured')
    const [checked] = await w.list(undefined, false, undefined, true, [small.at])
    expect(checked?.size).not.toBeNull()
    expect(checkCleanWorktree(checked!, small.done)).toBeNull()
    const link = path.join(small.at, 'redirect')
    w.setGitRemoval((_dirs, run) => {
      symlinkSync(app, link, process.platform === 'win32' ? 'junction' : 'dir')
      return run()
    })
    expect((await w.clean([small.at], false, undefined, [checked!.cleanId!]))[0]?.reason).toBe('worktree-unsafe')
    expect(existsSync(small.at)).toBe(true)
    rmSync(link, { recursive: true })
    w.setGitRemoval((_dirs, run) => run())
    expect((await w.clean([small.at], false, undefined, [checked!.cleanId!]))[0]?.removed).toBe(true)
  })

  it('counts sizes in the background and says when they are in', async () => {
    const done = await worktree('d')
    writeFileSync(path.join(done, 'big.bin'), Buffer.alloc(64 * 1024))
    const { worktrees, changes } = counted()
    expect((await worktrees.list())[0]?.size).toBeNull()
    await expect.poll(changes).toBe(1)
    expect((await worktrees.list())[0]?.size).toBeGreaterThanOrEqual(64 * 1024)
    // Nothing was stale, so no second count, and no second word.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(changes()).toBe(1)
    writeFileSync(path.join(done, 'big.bin'), Buffer.alloc(128 * 1024))
    expect((await worktrees.list(undefined, false, undefined, true))[0]?.counting).toBe(true)
    await expect.poll(changes).toBe(2)
    expect((await worktrees.list())[0]?.size).toBeGreaterThanOrEqual(128 * 1024)
  })

  it('excludes external hardlinks and symlinks from size, while counting internal hardlinks once', async () => {
    const done = await worktree('d')
    const store = path.join(dir, 'pnpm-store')
    mkdirSync(store)
    const external = path.join(store, 'shared.bin')
    writeFileSync(external, Buffer.alloc(256 * 1024))
    // External hardlink (like pnpm's store): deleting the worktree frees none of it.
    mkdirSync(path.join(done, 'node_modules', 'pkg'), { recursive: true })
    linkSync(external, path.join(done, 'node_modules', 'pkg', 'shared.bin'))
    // Symlink / junction to an external folder: never followed or counted.
    symlinkSync(store, path.join(done, 'node_modules', 'linked-store'), process.platform === 'win32' ? 'junction' : 'dir')
    try {
      symlinkSync(external, path.join(done, 'linked-file.bin'), 'file')
    } catch {
      // File symlinks on Windows require Developer Mode or elevated privileges.
    }
    // Internal hardlink (both links live in this worktree): counted once, not dropped and not doubled.
    const internal = path.join(done, 'only-here.bin')
    writeFileSync(internal, Buffer.alloc(64 * 1024))
    linkSync(internal, path.join(done, 'only-here-copy.bin'))
    // Regular exclusive file and an empty directory.
    writeFileSync(path.join(done, 'own.bin'), Buffer.alloc(16 * 1024))
    mkdirSync(path.join(done, 'empty'))

    const { worktrees, changes } = counted()
    await worktrees.list()
    await expect.poll(changes).toBe(1)
    const [entry] = await worktrees.list()
    expect(entry?.measurementUnsafe).toBe(true)
    expect(entry?.counting).toBe(false)
    const size = entry?.size ?? 0
    expect(size).toBeGreaterThanOrEqual(80 * 1024)
    expect(size).toBeLessThan(128 * 1024)
    expect(changes()).toBe(1)
    rmSync(path.join(done, 'node_modules', 'linked-store'), { recursive: true })
    if (existsSync(path.join(done, 'linked-file.bin'))) rmSync(path.join(done, 'linked-file.bin'))
    await worktrees.list(undefined, false, undefined, true)
    await expect.poll(changes).toBe(2)
    expect((await worktrees.list())[0]?.measurementUnsafe).toBe(false)
  })

  it('cleans what loses nothing, keeping branches, and says why it kept the rest', async () => {
    const done = await worktree('d')
    git(done, 'commit', '-q', '--allow-empty', '-m', 'work')
    task('d', 'done', done)
    const orphan = await worktree('e')
    const dirty = await worktree('x')
    writeFileSync(path.join(dirty, 'draft.md'), 'x')
    task('x', 'done', dirty)
    const review = await worktree('r')
    task('r', 'review', review)
    const alone = await worktree('a', { planning: true })
    git(alone, 'commit', '-q', '--allow-empty', '-m', 'only here')
    const locked = await worktree('l')
    git(app, 'worktree', 'lock', locked)
    const outside = path.join(dir, 'app')

    const { worktrees, changes } = counted()
    const results = await cleanListed(worktrees, [done, orphan, dirty, review, alone, locked, outside])
    expect(results.map((result) => [result.path, result.removed, result.reason])).toEqual([
      [done, true, null],
      [orphan, false, 'worktree-not-found'],
      [dirty, false, 'worktree-dirty'],
      [review, false, 'task-active'],
      [alone, false, 'worktree-not-found'],
      [locked, false, 'worktree-not-found'],
      [outside, false, 'worktree-not-found']
    ])
    expect([done, orphan].map(existsSync)).toEqual([false, true])
    expect([dirty, review, alone, locked, outside].map(existsSync)).toEqual([true, true, true, true, true])
    // The task's folder went with its only worktree; the branch and its commit stay.
    expect(existsSync(path.dirname(done))).toBe(false)
    expect(git(app, 'log', '-1', '--format=%s', 'antumi/d')).toBe('work')
    expect(released).toEqual([id('d')])
    expect(forgotten).toEqual([done])
    expect(changes()).toBe(1)
  })

  it('keeps a worktree whose task\'s agent is at work', async () => {
    const done = await worktree('d')
    task('d', 'done', done)
    const refusing = new WorktreeService(root, { ...hooks, releaseAgent: async () => Promise.reject(new (await import('./rejection')).Rejection('worktree-in-use')) }, () => {})
    expect(await cleanListed(refusing, [done])).toEqual([{ path: done, removed: false, reason: 'worktree-in-use' }])
    expect(existsSync(done)).toBe(true)
  })

  it('keeps a conversation\'s worktree while the conversation is there, and says when its agent is at work', async () => {
    const held = await worktree('c', { kind: 'conversation' })
    const left = await worktree('f')
    // An archived one working there too gives way, though it was active since.
    const conversations = [
      { id: id('x'), projectPaths: [realpathSync(held)], archivedAt: 9, updatedAt: 9 },
      { id: id('c'), projectPaths: [realpathSync(held)], chat: { turn: 'running' as const }, updatedAt: 1 }
    ]
    const worktrees = new WorktreeService(root, hooks, () => {}, { list: () => conversations })
    const listed = new Map((await worktrees.list()).map((each) => [each.path, each]))
    expect(listed.get(held)).toMatchObject({ taskId: null, conversationId: id('c'), inUse: true })
    expect(listed.get(left)).toMatchObject({ conversationId: null, inUse: false })
    expect(await cleanListed(worktrees, [held, left])).toEqual([
      { path: held, removed: false, reason: 'conversation-open' },
      { path: left, removed: false, reason: 'worktree-not-found' }
    ])
    expect(existsSync(held)).toBe(true)
  })

  it('lists only the asked conversations\' worktrees, and cleans by the paths asked', async () => {
    const mine = await worktree('c', { kind: 'conversation' })
    const other = await worktree('o', { kind: 'conversation' })
    const left = await worktree('f')
    const conversations = [
      { id: id('c'), projectPaths: [realpathSync(mine)], updatedAt: 1 },
      { id: id('o'), projectPaths: [realpathSync(other)], updatedAt: 1 }
    ]
    const worktrees = new WorktreeService(root, hooks, () => {}, { list: () => conversations })
    expect((await worktrees.list([id('c')])).map((each) => [each.path, each.conversationId])).toEqual([[mine, id('c')]])
    expect(await worktrees.list([id('x')])).toEqual([])
    expect((await worktrees.list()).map((each) => each.path).sort()).toEqual([mine, other, left].sort())
    // Asked by its real path, through the link a temporary folder goes by on macOS.
    expect(await cleanListed(worktrees, [realpathSync(other), left])).toEqual([
      { path: other, removed: false, reason: 'conversation-open' },
      { path: left, removed: false, reason: 'worktree-not-found' }
    ])
    expect([existsSync(mine), existsSync(other)]).toEqual([true, true])
  })

  it('cleans an archived conversation\'s worktree, recording where it stood and what it had out', async () => {
    const archived = await worktree('c', { kind: 'conversation' })
    git(archived, 'commit', '-q', '--allow-empty', '-m', 'work')
    const head = git(archived, 'rev-parse', 'HEAD')
    const real = realpathSync(archived)
    const cleaned: unknown[] = []
    const conversations = [{ id: id('c'), projectPaths: [real], archivedAt: 5, updatedAt: 5 }]
    const worktrees = new WorktreeService(root, hooks, () => {}, { list: () => conversations, worktreeCleaned: (each) => { cleaned.push(each) } })
    expect((await worktrees.list())[0]).toMatchObject({ conversationId: id('c'), conversationArchived: true })
    writeFileSync(path.join(archived, 'draft.txt'), 'x')
    expect(await cleanListed(worktrees, [archived])).toEqual([{ path: archived, removed: false, reason: 'worktree-dirty' }])
    rmSync(path.join(archived, 'draft.txt'))
    expect(await cleanListed(worktrees, [archived])).toEqual([{ path: archived, removed: true, reason: null }])
    expect(cleaned).toEqual([{ dir: real, repo: realpathSync(app), branch: 'antumi/c', head }])
    expect(git(app, 'rev-parse', 'antumi/c')).toBe(head)
  })

  it('finds what to clean on its own: archived long enough, or left behind, holding nothing at all', async () => {
    const old = await worktree('o', { kind: 'conversation' })
    const recent = await worktree('r', { kind: 'conversation' })
    const open = await worktree('a', { kind: 'conversation' })
    const orphan = await worktree('e')
    const kept = await worktree('k')
    writeFileSync(path.join(app, '.gitignore'), 'node_modules/\nnotes.md\n')
    git(app, 'add', '.gitignore')
    git(app, 'commit', '-q', '-m', 'ignore')
    for (const each of [old, orphan, kept]) git(each, 'merge', '-q', '--ff-only', 'main')
    // Installed packages come back with setup; a note the user left does not.
    mkdirSync(path.join(orphan, 'node_modules', 'x'), { recursive: true })
    writeFileSync(path.join(kept, 'notes.md'), 'mine')
    const conversations = [
      { id: id('o'), projectPaths: [realpathSync(old)], archivedAt: 100, updatedAt: 100 },
      { id: id('r'), projectPaths: [realpathSync(recent)], archivedAt: Date.now() + 30_000, updatedAt: 900 },
      { id: id('a'), projectPaths: [realpathSync(open)], archivedAt: null, updatedAt: 1 }
    ]
    // A group chat member the list leaves out still works in the one left behind by its own name.
    let memberArchivedAt: number | null = null
    const all = () => [...conversations, { id: id('9'), projectPaths: [realpathSync(kept)], archivedAt: memberArchivedAt }]
    const worktrees = new WorktreeService(root, hooks, () => {}, { list: () => conversations, all })
    expect(await worktrees.idle(Date.now() + 1000)).toEqual([old])
    expect((await worktrees.idle(Date.now() + 60_000)).sort()).toEqual([old, recent].sort())
    // Kept for the note even once that member is put away.
    memberArchivedAt = 1
    expect(await worktrees.idle(Date.now() + 60_000)).not.toContain(kept)
  })

  it('keeps a delegated member\'s worktree while its call is open, then lets it go and tells the call only once it is gone', async () => {
    const member = await worktree('m', { kind: 'delegation' })
    let open = true
    const confirmed: string[] = []
    const removed: string[] = []
    // The call records its worktree before the member's conversation exists: attribution needs no conversation.
    const source = { list: () => [], callWorktrees: () => [{ dir: realpathSync(member), id: 'call-m', parentId: id('p'), conversationId: id('m'), open, endedAt: 1 }],
      confirmCallClosed: async (callId: string) => { confirmed.push(callId) }, worktreeRemoved: async (callId: string) => { removed.push(callId) } }
    const worktrees = new WorktreeService(root, hooks, () => {}, source)
    expect((await worktrees.list()).find((each) => each.path === member)).toMatchObject({ conversationId: id('m'), agentCall: { id: 'call-m', parentId: id('p'), open: true }, inUse: true })
    expect(await cleanListed(worktrees, [member])).toEqual([{ path: member, removed: false, reason: 'delegation-open' }])
    open = false
    expect((await worktrees.list()).find((each) => each.path === member)).toMatchObject({ agentCall: { open: false }, inUse: false })
    // A removal that fails leaves the call believing its worktree is still there, as it is.
    const { Rejection } = await import('./rejection')
    worktrees.setGitRemoval(async () => { throw new Rejection('git-busy') })
    expect(await cleanListed(worktrees, [member])).toEqual([{ path: member, removed: false, reason: 'git-busy' }])
    expect(confirmed).toEqual(['call-m'])
    expect(removed).toEqual([])
    expect(existsSync(member)).toBe(true)
    worktrees.setGitRemoval((_dirs, run) => run())
    expect(await cleanListed(worktrees, [member])).toEqual([{ path: member, removed: true, reason: null }])
    expect(removed).toEqual(['call-m'])
    expect(existsSync(member)).toBe(false)
    expect(git(app, 'branch', '--list', 'antumi/m')).toContain('antumi/m')
  })

  it('lists, cleans and finds idle the worktrees of every root, leaving each root and a worktree of the user\'s own', async () => {
    const before = await worktree('d')
    task('d', 'done', before)
    const picked = path.join(dir, 'picked')
    const unmounted = path.join(dir, 'unmounted')
    let current = picked
    const roots = new WorktreeRoots(root, { picked: () => current })
    mkdirSync(picked)
    // Remembered once laid out under, as the setting moves on.
    await roots.forId(id('c'))
    const after = path.join(picked, id('c').slice(0, 8), 'app')
    git(app, 'worktree', 'add', '-q', '--no-track', '-b', 'antumi/c', after, 'origin/main')
    const mine = path.join(picked, 'mine', 'app')
    git(app, 'worktree', 'add', '-q', '-b', 'mine', mine, 'origin/main')
    await record(after, 'c')
    task('c', 'done', after)
    current = unmounted

    const worktrees = new WorktreeService(roots, hooks, () => {})
    expect((await worktrees.list()).map((each) => each.path).sort()).toEqual([before, after].sort())
    expect((await worktrees.idle(Date.now() + 60_000)).sort()).toEqual([after, before].sort())
    expect((await cleanListed(worktrees, [after, before, mine])).map((result) => [result.path, result.removed, result.reason])).toEqual([
      [after, true, null], [before, true, null], [mine, false, 'worktree-not-found']
    ])
    expect([path.dirname(after), path.dirname(before)].map(existsSync)).toEqual([false, false])
    expect([picked, root, mine].map(existsSync)).toEqual([true, true, true])
    expect(existsSync(unmounted)).toBe(false)
  })

  it('lists and cleans worktrees in a project\'s own ignored folder without removing that folder', async () => {
    writeFileSync(path.join(app, '.gitignore'), '.antumi/worktrees/\n')
    const projectRoot = path.join(realpathSync(app), '.antumi', 'worktrees')
    const roots = new WorktreeRoots(root, { projectRoots: () => ({ [app]: projectRoot }), home: path.join(dir, 'antumi-home') })
    expect(await roots.check('.antumi/worktrees', app)).toBe(projectRoot)
    const at = path.join(projectRoot, id('e').slice(0, 8), 'app')
    git(app, 'worktree', 'add', '-q', '--no-track', '-b', 'antumi/e', at, 'origin/main')
    await record(at, 'e')
    task('e', 'done', at)
    const worktrees = new WorktreeService(roots, hooks, () => {})
    expect((await worktrees.list()).map((each) => each.path)).toEqual([at])
    expect((await cleanListed(worktrees, [at])).map((result) => [result.path, result.removed, result.reason])).toEqual([[at, true, null]])
    expect(existsSync(at)).toBe(false)
    expect(existsSync(path.dirname(at))).toBe(false)
    expect(existsSync(projectRoot)).toBe(true)
    expect(existsSync(path.join(app, '.gitignore'))).toBe(true)
  })

  const commit = (at: string, name: string) => {
    writeFileSync(path.join(at, name), name)
    git(at, 'add', name)
    git(at, 'commit', '-qm', name)
  }
  const later = () => Date.now() + 60_000

  it('finds a finished task\'s worktree idle once its work is merged, and nothing still depends on it', async () => {
    const merged = await completed('a1')
    const open = await completed('a2')
    const inReview = task('a3', 'review', await worktree('a3'))
    commit(merged.at, 'merged')
    commit(open.at, 'open')
    const worktrees = service()
    expect(await worktrees.idle(later())).toEqual([])
    git(app, 'merge', '-q', '--ff-only', 'antumi/a1')
    git(app, 'push', '-q', 'origin', 'main')
    expect(await worktrees.idle(later())).toEqual([merged.at])
    // Finished, or last touched, since then.
    expect(await worktrees.idle(Date.now() - 60_000)).toEqual([])
    inReview.dependsOn.push(merged.done.id)
    expect(await worktrees.idle(later())).toEqual([])
    inReview.status = 'done'
    expect(await worktrees.idle(later())).toContain(merged.at)
    writeFileSync(path.join(merged.at, 'left'), 'mine')
    expect(await worktrees.idle(later())).not.toContain(merged.at)
  })

  it('goes by a finished task\'s pull request, and by who else works in its worktree', async () => {
    const { at, done } = await completed('a1')
    commit(at, 'work')
    const status: PullRequestStatus = { state: 'open', headSha: git(at, 'rev-parse', 'HEAD'), base: 'main', draft: false, title: 'work', mergeable: 'unknown',
      checks: [], reviews: [], comments: [], mergedAt: null, updatedAt: 1 }
    const link: PullRequestLink = { taskId: done.id, repoPath: app, repo: { host: 'github', owner: 'o', name: 'r' }, headBranch: 'antumi/a1', base: 'main', number: 7,
      url: 'https://github.com/o/r/pull/7', status, problem: null, fetchedAt: 1, refreshing: false }
    const conversation = { projectPaths: [realpathSync(at)], archivedAt: null }
    let all: ReturnType<NonNullable<WorktreeConversations['all']>> = [
      { id: id('c1'), taskId: done.id, ...conversation }, { id: id('c2'), taskId: null, agentCallId: id('ca'), ...conversation }
    ]
    const worktrees = new WorktreeService(root, hooks, () => {}, { list: () => [], all: () => all }, undefined, () => [link])
    expect(await worktrees.idle(later())).toEqual([])
    link.status = null
    expect(await worktrees.idle(later())).toEqual([])
    // Squashed on the host: no branch here has the commit.
    link.status = { ...status, state: 'merged', mergedAt: 1 }
    expect(await worktrees.idle(later())).toEqual([])
    all = all.slice(0, 1)
    expect(await worktrees.idle(later())).toEqual([at])
    all = [...all, { id: id('c3'), taskId: null, ...conversation }]
    expect(await worktrees.idle(later())).toEqual([])
  })

  it('finds an ended delegation\'s worktree idle once another branch has its commits', async () => {
    const member = await worktree('b1', { kind: 'delegation' })
    commit(member, 'work')
    const call = { dir: realpathSync(member), id: 'call', parentId: id('p'), conversationId: id('b1'), open: true, endedAt: 1 }
    const all = [{ id: id('b1'), taskId: null, projectPaths: [realpathSync(member)], archivedAt: null }]
    const worktrees = new WorktreeService(root, hooks, () => {}, { list: () => [], all: () => all, callWorktrees: () => [call] })
    git(app, 'merge', '-q', '--ff-only', 'antumi/b1')
    expect(await worktrees.idle(later())).toEqual([])
    call.open = false
    expect(await worktrees.idle(later())).toEqual([member])
    // Its own branch pushed as it is says nothing of a merge.
    commit(member, 'more')
    git(member, 'push', '-q', 'origin', 'antumi/b1')
    expect(await worktrees.idle(later())).toEqual([])
  })

  it('lists the projects\' other worktrees only when asked, by where they are, and cleans one asked for', async () => {
    const own = await worktree('d')
    task('d', 'done', own)
    const temp = path.join(dir, 'temp')
    const add = (at: string, branch: string) => {
      git(app, 'worktree', 'add', '-q', '-b', branch, at, 'origin/main')
      return realpathSync(at)
    }
    const agent = add(path.join(app, '.claude', 'worktrees', 'agent-1'), 'agent')
    const thrown = add(path.join(temp, 'check', 'app'), 'check')
    const beside = add(path.join(dir, 'app-fix'), 'fix')
    const dirty = add(path.join(dir, 'app-dirty'), 'dirty')
    writeFileSync(path.join(dirty, 'new'), 'mine')
    const gone = add(path.join(dir, 'app-gone'), 'gone')
    rmSync(gone, { recursive: true })
    const held = { id: id('c'), projectPaths: [path.join(realpathSync(dirty), 'packages')], archivedAt: null, updatedAt: 1 }
    const worktrees = new WorktreeService(root, hooks, () => {}, { list: () => [held] }, undefined, undefined,
      // The same repository by two of its folders, and one git cannot read.
      { recent: () => [app, beside, path.join(dir, 'nowhere')], tempDirs: [realpathSync(temp)] })
    expect((await worktrees.list()).map((each) => [each.path, each.place])).toEqual([[own, undefined]])
    expect(new Map((await worktrees.list(undefined, true)).map((each) => [realpathSync(each.path), each.place]))).toEqual(new Map([
      [realpathSync(own), undefined], [agent, 'agent'], [thrown, 'temp'], [beside, 'elsewhere'], [dirty, 'elsewhere']
    ]))
    expect((await worktrees.list(undefined, true)).find((each) => realpathSync(each.path) === dirty)).toMatchObject({ conversationId: null, inUse: true, changes: 1 })
    // Never of Antumi's own accord.
    expect(await worktrees.idle(later())).toEqual([own])
    expect((await worktrees.clean([beside, dirty, app])).every((result) => !result.removed)).toBe(true)
    const inventory = await worktrees.list(undefined, true)
    const externalId = (dir: string) => inventory.find((entry) => entry.path === dir)?.externalId
    expect((await worktrees.clean([dirty], false, externalId(dirty)))[0]?.reason).toBe('worktree-in-use')
    expect((await worktrees.clean([beside], true, externalId(beside)))[0]?.removed).toBe(true)
    expect([beside, dirty, app].map(existsSync)).toEqual([false, true, true])
    expect(git(app, 'branch', '--list', 'fix')).toContain('fix')
  })

  it('requires fresh, individual confirmation for a manually discovered project and rechecks inside the lock', async () => {
    const outside = path.join(realpathSync(dir), 'outside')
    git(app, 'worktree', 'add', '-q', '-b', 'extra', outside, 'origin/main')
    const worktrees = service()
    expect(await worktrees.list(undefined, true)).toEqual([])
    const [item] = await worktrees.list(undefined, true, realpathSync(app))
    expect(item?.externalId).toBeTruthy()
    expect((await worktrees.clean([outside]))[0]?.removed).toBe(false)
    expect((await worktrees.clean([outside, app], false, item?.externalId))[0]?.removed).toBe(false)
    writeFileSync(path.join(app, '.git', 'info', 'exclude'), 'private.txt\n')
    worktrees.setGitRemoval(async (_dirs, run) => {
      writeFileSync(path.join(outside, 'private.txt'), 'only here')
      return run()
    })
    expect((await worktrees.clean([outside], false, item?.externalId))[0]?.reason).toBe('worktree-ignored')
    expect(existsSync(path.join(outside, 'private.txt'))).toBe(true)
    rmSync(path.join(outside, 'private.txt'))
    git(outside, 'switch', '--detach', '-q')
    git(outside, 'commit', '--allow-empty', '-q', '-m', 'unique')
    expect((await worktrees.clean([outside], false, item?.externalId))[0]?.reason).toBe('worktree-alone')
    expect(existsSync(outside)).toBe(true)
  })

  it('keeps an interactive terminal checkout after closing the tab until the daemon confirms exit', async () => {
    const { at } = await completed('aa')
    const db = path.join(dir, 'terminals.db')
    new TaskStore(db).close()
    const terminal = new TerminalService(db, {
      onEvent: () => () => {},
      request: async (method) => daemonSchemas[method].result.parse(method === 'spawn' ? { sessionId: 'shell' } : { ok: true })
    }, () => {})
    const w = new WorktreeService(root, hooks, () => {}, undefined, undefined, undefined, {
      recent: () => [], active: () => terminal.activeFolders()
    })
    try {
      const shell = await terminal.open(at)
      await terminal.kill(shell.id)
      expect((await cleanListed(w, [at]))[0]?.reason).toBe('worktree-in-use')
      expect(existsSync(at)).toBe(true)
      terminal.handleExit(shell.sessionId)
      expect((await cleanListed(w, [at]))[0]?.removed).toBe(true)
    } finally { await w.close(); terminal.close() }
  }, 30000)

  it('keeps ignored output containing a nested repository or junction and refuses active terminals', async () => {
    const at = await worktree('aa')
    task('aa', 'done', at)
    const output = path.join(at, 'dist')
    const link = path.join(output, 'link')
    mkdirSync(output)
    writeFileSync(path.join(app, '.git', 'info', 'exclude'), 'dist/\n')
    let active = [at]
    const worktrees = new WorktreeService(root, hooks, () => {}, undefined, undefined, undefined, {
      recent: () => [], active: () => active
    })
    expect((await cleanListed(worktrees, [at]))[0]?.reason).toBe('worktree-in-use')
    active = []
    symlinkSync(app, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect((await cleanListed(worktrees, [at]))[0]?.reason).toBe('worktree-ignored')
    rmSync(link, { recursive: true })
    mkdirSync(path.join(output, '.git'))
    expect((await cleanListed(worktrees, [at]))[0]?.reason).toBe('worktree-ignored')
    expect(existsSync(at)).toBe(true)
  })

  it('keeps a worktree with another inside it, which git would delete with the ignored folder it is in', async () => {
    const outer = await worktree('d')
    task('d', 'done', outer)
    writeFileSync(path.join(app, '.git', 'info', 'exclude'), '.claude/worktrees/\n')
    const inner = path.join(outer, '.claude', 'worktrees', 'agent-1')
    git(outer, 'worktree', 'add', '-q', '-b', 'agent', inner, 'origin/main')
    writeFileSync(path.join(inner, 'new'), 'mine')
    const worktrees = service()
    expect((await worktrees.list())[0]).toMatchObject({ path: outer, changes: 0, nested: 1 })
    expect(await cleanListed(worktrees, [outer])).toEqual([{ path: outer, removed: false, reason: 'worktree-nested' }])
    expect(existsSync(path.join(inner, 'new'))).toBe(true)
  })

  it('never adopts a checkout through an archived project, even with the same short id', async () => {
    const at = path.join(root, 'aa000000', 'app')
    git(app, 'worktree', 'add', '-q', '-b', 'mine', at)
    const users = [id('bb'), id('aa')].map((id) => ({ id, projectPaths: [at], archivedAt: 1, updatedAt: 1 }))
    const w = new WorktreeService(root, hooks, () => {}, { list: () => users })
    const [row] = await w.list()
    expect(row).toMatchObject({ place: 'storage', conversationId: null, inUse: false })
    expect(await w.list([id('aa')])).toEqual([])
    expect(await w.idle(later())).toEqual([])
    expect((await cleanListed(w, [at]))[0]?.removed).toBe(false)
    expect((await w.clean([at], true, row!.externalId))[0]?.removed).toBe(true)
    expect(git(app, 'branch', '--list', 'mine')).toContain('mine')
  })

  it('ignores unrelated archives but blocks a new user during external removal', async () => {
    const at = path.join(dir, 'outside')
    git(app, 'worktree', 'add', '-q', '-b', 'mine', at)
    const users: ReturnType<WorktreeConversations['list']> = [{ id: id('bb'), projectPaths: [app], archivedAt: 1, updatedAt: 1 }]
    const w = new WorktreeService(root, hooks, () => {}, { list: () => users })
    const [row] = await w.list(undefined, true, app)
    w.setGitRemoval((_dirs, run) => {
      users.push({ id: id('aa'), projectPaths: [at], starting: true, updatedAt: 2 })
      return run()
    })
    expect((await w.clean([at], false, row!.externalId))[0]?.reason).toBe('worktree-in-use')
    users.pop()
    w.setGitRemoval((_dirs, run) => run())
    users.push({ id: id('cc'), projectPaths: [path.join(dir, 'unresolved\0path')], updatedAt: 3 })
    expect((await w.clean([at], false, row!.externalId))[0]?.reason).toBe('worktree-in-use')
    expect(existsSync(at)).toBe(true)
    users.pop()
    expect((await w.clean([at], true, row!.externalId))[0]?.removed).toBe(true)
    expect(git(app, 'branch', '--list', 'mine')).toContain('mine')
  })

  it('requires an individual ticket for a short-id collision, even inside the default root', async () => {
    const own = await completed('aa')
    const collision = path.join(path.dirname(own.at), 'other')
    git(app, 'worktree', 'add', '-q', '-b', 'other', collision)
    const w = service()
    const list = await w.list()
    const row = list.find((item) => item.path === collision)!
    expect(row).toMatchObject({ taskId: null, place: 'storage' })
    expect(await w.idle(later())).toEqual([own.at])
    expect((await w.clean([own.at, collision])).every((item) => !item.removed)).toBe(true)
    expect((await w.clean([collision], true, row.externalId))[0]?.removed).toBe(true)
    expect(git(app, 'branch', '--list', 'other')).toContain('other')
  })

  it('rechecks policy, dependencies, aliases and head inside the removal lock', async () => {
    const { at, done } = await completed('aa')
    const other = task('bb', 'running', null)
    let active: string[] = []
    const w = new WorktreeService(root, hooks, () => {}, undefined, undefined, undefined, { recent: () => [], active: () => active })
    const paths = await w.idle(later())
    expect(paths).toEqual([at])
    let cutoff: number | null = later()
    const refused = async (change: () => void) => {
      w.setGitRemoval((_dirs, run) => { change(); return run() })
      expect((await w.cleanIdle(paths, () => cutoff))[0]?.removed).toBe(false)
      expect(existsSync(at)).toBe(true)
    }
    await refused(() => { cutoff = null })
    await refused(() => { cutoff = 1 })
    cutoff = later()
    await refused(() => other.dependsOn.push(done.id))
    other.dependsOn = []
    const alias = path.join(dir, 'alias')
    symlinkSync(at, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await refused(() => { active = [alias] })
    active = []
    await refused(() => commit(at, 'later'))
  })

  it('does not reuse a ticket after the directory was replaced and listed again', async () => {
    const { at } = await completed('aa')
    const w = service()
    const [old] = await w.list()
    git(app, 'worktree', 'remove', at)
    git(app, 'worktree', 'add', '-q', at, 'antumi/aa')
    const [next] = await w.list()
    expect(next).toMatchObject({ place: 'storage', protected: 'worktree-unsafe' })
    expect(await w.idle(later())).toEqual([])
    expect(next?.cleanId).not.toBe(old?.cleanId)
    expect((await w.clean([at], false, undefined, [old!.cleanId!]))[0]?.removed).toBe(false)
    expect(existsSync(at)).toBe(true)
  })

  it('honors a confirmed conversation deletion only for its original checkout', async () => {
    const at = await worktree('aa', { kind: 'conversation' })
    const conversations = [{ id: id('aa'), projectPaths: [at], updatedAt: 1 }]
    const w = new WorktreeService(root, hooks, () => {}, { list: () => conversations })
    const [offer] = await w.list([id('aa')])
    conversations.length = 0
    expect(await w.idle(later())).toEqual([])
    for (const params of [{ paths: [at] }, { paths: [at], deleteBranch: true }]) {
      const legacy = rpcSchemas['worktrees.clean'].params.parse(params)
      const result = await w.clean(legacy.paths, legacy.deleteBranch)
      expect(rpcSchemas['worktrees.clean'].result.parse(result)).toEqual([{ path: at, removed: false, reason: 'browser-app-outdated' }])
      expect(existsSync(at)).toBe(true)
    }
    expect((await w.clean([at], false, undefined, []))[0]?.reason).toBe('worktree-cleanup-credentials-missing')
    expect((await w.clean([at], false, undefined, [offer!.cleanId!]))[0]?.removed).toBe(true)
  })

  it('protects unrelated squad members and a conversation starting during the final check', async () => {
    const { at } = await completed('aa')
    const all: ReturnType<NonNullable<WorktreeConversations['all']>> = [{ id: id('bb'), squadRunId: id('cc'), taskId: null, starting: false, projectPaths: [at], archivedAt: null }]
    const w = new WorktreeService(root, hooks, () => {}, { list: () => [], all: () => all })
    expect(await w.idle(later())).toEqual([])
    all[0]!.archivedAt = 1
    const paths = await w.idle(later())
    expect(paths).toEqual([at])
    w.setGitRemoval((_dirs, run) => { all[0]!.starting = true; return run() })
    expect((await w.cleanIdle(paths, later))[0]?.reason).toBe('worktree-in-use')
    expect(existsSync(at)).toBe(true)
  })

  it('protects a worktree referenced read-only by an active conversation, including aliases', async () => {
    const { at } = await completed('ref')
    const alias = path.join(dir, 'reference-alias')
    symlinkSync(at, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const all: ReturnType<NonNullable<WorktreeConversations['all']>> = [{
      id: id('reader'), squadRunId: null, taskId: null, starting: false, projectPaths: [], referencePaths: [alias], archivedAt: null
    }]
    const w = new WorktreeService(root, hooks, () => {}, { list: () => [], all: () => all })
    const [row] = await w.list()
    expect(row).toMatchObject({ path: at, inUse: true })
    expect((await w.clean([at], false, undefined, [row!.cleanId!]))[0]).toMatchObject({ removed: false, reason: 'worktree-in-use' })
    all[0]!.archivedAt = 1
    expect(await w.idle(later())).toEqual([at])
  })

  it('protects read-only roots and children during task launch and rechecks references under the removal lock', async () => {
    const { at } = await completed('reader')
    const reader = task('user', 'pending', null)
    reader.repos.push({ path: path.join(at, 'child'), reference: true, branch: null, start: null, startRef: null, worktreePath: null })
    busy.add(reader.id)
    const rows: ReturnType<WorktreeConversations['list']> = []
    const w = new WorktreeService(root, hooks, () => {}, { list: () => rows })
    expect(await w.idle(later())).toEqual([])
    busy.clear()
    const paths = await w.idle(later())
    expect(paths).toEqual([at])
    w.setGitRemoval((_dirs, run) => {
      rows.push({ id: id('reader'), taskId: id('reader'), starting: true, projectPaths: [], referencePaths: [at], updatedAt: 1 })
      return run()
    })
    expect((await w.cleanIdle(paths, later))[0]?.reason).toBe('worktree-in-use')
    expect(existsSync(at)).toBe(true)
  })

  it('checks delegation eligibility again if a call reopens in the lock', async () => {
    const at = await worktree('aa', { kind: 'delegation' })
    const call = { dir: at, id: 'call', parentId: id('p'), conversationId: id('aa'), open: false, endedAt: 1 }
    const w = new WorktreeService(root, hooks, () => {}, { list: () => [], callWorktrees: () => [call] })
    const paths = await w.idle(later())
    expect(paths).toEqual([at])
    w.setGitRemoval((_dirs, run) => { call.open = true; return run() })
    expect((await w.cleanIdle(paths, later))[0]?.removed).toBe(false)
    expect(existsSync(at)).toBe(true)
  })
})
