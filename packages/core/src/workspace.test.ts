import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, renameSync, symlinkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationStore } from './conversation-store'
import { TaskStore } from './task-store'
import { WorktreeRoots } from './worktree-roots'
import { WorktreeService } from './worktree-service'
import { prepareConversationWorktrees, restartBranches, restoreWorktree, branchKey, branchSlug, normalizeRepoPath, prepareRefineWorkspace, prepareWorkspace, projectHead, projectHeadDetails, removePlanningCheckouts, withKnownWorktrees } from './workspace'

describe('branchKey', () => {
  it('keeps an issue key as it is, and strips what a branch name should not carry', () => {
    expect(branchKey('PROJ-7')).toBe('PROJ-7')
    expect(branchKey('bug.12..lock')).toBe('bug-12-lock')
    expect(branchKey('-x-')).toBe('x')
  })
})

describe('branchSlug', () => {
  it('keeps ascii words and drops everything else', () => {
    expect(branchSlug('Fix: login (OAuth)!')).toBe('fix-login-oauth')
    expect(branchSlug('重构登录')).toBe('')
  })
})

describe('normalizeRepoPath', () => {
  it('expands ~ and rejects relative paths', () => {
    expect(normalizeRepoPath('~/code/app')).toBe(path.join(os.homedir(), 'code/app'))
    expect(() => normalizeRepoPath('code/app')).toThrow(/absolute/)
  })
})

describe('projectHead', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))
  const tempDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-head-'))
    dirs.push(dir)
    return dir
  }
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()

  it('reads the branch, even before the first commit, and a detached commit', async () => {
    const dir = tempDir()
    git(dir, 'init', '-q', '-b', 'main')
    expect(await projectHead(dir)).toMatchObject({ branch: 'main', detached: false, upstream: null, changes: 0 })
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
    git(dir, 'checkout', '-q', '-b', 'feature/login')
    expect(await projectHead(dir)).toMatchObject({ branch: 'feature/login', detached: false })
    git(dir, 'checkout', '-q', '--detach')
    expect(await projectHead(dir)).toMatchObject({ branch: git(dir, 'rev-parse', 'HEAD').slice(0, 7), detached: true })
  })

  it('counts uncommitted changes, untracked files included, and commits against the upstream', async () => {
    const remote = tempDir()
    git(remote, 'init', '-q', '--bare', '-b', 'main')
    const dir = tempDir()
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(path.join(dir, 'a.txt'), 'a')
    git(dir, 'add', 'a.txt')
    git(dir, 'commit', '-q', '-m', 'a')
    git(dir, 'remote', 'add', 'origin', remote)
    git(dir, 'push', '-q', '-u', 'origin', 'main')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'local')
    writeFileSync(path.join(dir, 'a.txt'), 'changed')
    writeFileSync(path.join(dir, 'new.txt'), 'new')
    expect(await projectHead(dir)).toEqual({ branch: 'main', detached: false, upstream: 'origin/main', ahead: 1, behind: 0, changes: 2 })
  })

  it('has no branch outside a git repo', async () => {
    expect(await projectHead(tempDir())).toMatchObject({ branch: null, detached: false })
  })

  it('reports full HEAD sha and conflict presence in projectHeadDetails, including from subdirectories', async () => {
    const dir = tempDir()
    git(dir, 'init', '-q', '-b', 'main')
    expect(await projectHeadDetails(dir)).toMatchObject({ ok: true, branch: 'main', head: null, hasConflicts: false })
    writeFileSync(path.join(dir, 'a.txt'), 'base\n')
    git(dir, 'add', 'a.txt')
    git(dir, 'commit', '-q', '-m', 'base')
    const baseSha = git(dir, 'rev-parse', 'HEAD')
    expect(await projectHeadDetails(dir)).toMatchObject({ ok: true, branch: 'main', head: baseSha, hasConflicts: false })

    git(dir, 'checkout', '-q', '-b', 'topic')
    writeFileSync(path.join(dir, 'a.txt'), 'topic\n')
    git(dir, 'commit', '-aq', '-m', 'topic')
    git(dir, 'checkout', '-q', 'main')
    writeFileSync(path.join(dir, 'a.txt'), 'main\n')
    git(dir, 'commit', '-aq', '-m', 'main')
    mkdirSync(path.join(dir, 'nested'))
    try { git(dir, 'merge', 'topic') } catch { /* expected conflict */ }
    expect(await projectHeadDetails(path.join(dir, 'nested'))).toMatchObject({
      ok: true,
      branch: 'main',
      head: git(dir, 'rev-parse', 'HEAD'),
      hasConflicts: true
    })
    expect(await projectHeadDetails(tempDir())).toMatchObject({ ok: false, head: null, hasConflicts: false })
  })
})

describe('prepareWorkspace', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))
  const tempDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-workspace-'))
    dirs.push(dir)
    return dir
  }
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
  const repo = () => {
    const dir = tempDir()
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
    return dir
  }
  const task = (repoPath: string) => ({ id: '76b8c0de-0000-4000-8000-000000000000', title: 'Fix login', repos: [{ path: repoPath, worktreePath: null, branch: null, startRef: null, start: null }], source: null })
  const registered = (dir: string) => git(dir, 'worktree', 'list', '--porcelain')

  it('keeps an in-place project separate from an unverified linked checkout', async () => {
    const source = repo()
    const root = tempDir()
    const inPlace = (dir: string) => ({ ...task(dir), repos: [{ ...task(dir).repos[0]!, worktreePath: dir }] })
    const main = await prepareWorkspace(inPlace(source), [], root)
    expect(main.entries[0]).toMatchObject({ dir: source, created: false, branch: null })
    expect(main.repos[0]?.worktreePath).toBe(source)
    expect(new WorktreeRoots(root).checkouts.get(source)).toBeUndefined()
    const other = path.join(root, 'mine')
    git(source, 'worktree', 'add', '-q', '-b', 'mine', other)
    await expect(prepareWorkspace(inPlace(other), [], root)).rejects.toMatchObject({ reason: 'worktree-unsafe' })
    expect(git(other, 'branch', '--show-current')).toBe('mine')
  })

  it('says which start laid a worktree out, for setup to run there once', async () => {
    const source = repo()
    const root = tempDir()
    const first = await prepareWorkspace(task(source), [], root)
    expect(first.entries[0]).toMatchObject({ created: true, topLevel: path.normalize(git(source, 'rev-parse', '--show-toplevel')) })
    const again = await prepareWorkspace({ ...task(source), repos: first.repos }, [], root)
    expect(again.entries[0]?.created).toBe(false)
  })

  function recordExecution(file: string, task: { id: string; title: string }, cwd: string, at = Date.now()) {
    const chats = new ConversationStore(file, () => at)
    try {
      const chat = chats.byTask(task.id) ?? chats.create('claude', cwd, [cwd], undefined, {}, task)
      const stage = chats.startStage(chat.id, 'claude', null, 0)
      chats.attachStage(stage.id, 'legacy-session')
    } finally { chats.close() }
  }

  it('requires a task execution in the legacy checkout and never grants cleanup on recovery or redo', async () => {
    const source = repo()
    const root = tempDir()
    const file = path.join(tempDir(), 'core.db')
    const store = new TaskStore(file)
    const legacy = store.create('Legacy')
    const worktreePath = path.join(root, '76b8c0de', 'app')
    const branch = 'antumi/legacy'
    git(source, 'worktree', 'add', '-q', '--no-track', '-b', branch, worktreePath, 'HEAD')
    const row = { ...task(source).repos[0]!, worktreePath, branch, start: { ref: 'HEAD', commit: git(source, 'rev-parse', 'HEAD'), note: null, at: 7 } }
    const location = { root, checkouts: store.checkouts }
    try {
      await expect(prepareWorkspace({ ...task(source), repos: [row] }, [], location)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      const input = store.update(legacy.id, { repos: [row] })
      await expect(prepareWorkspace(input, [], location)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      expect(store.checkouts.get(worktreePath)).toBeUndefined()
      recordExecution(file, input, worktreePath)
      const workspace = await prepareWorkspace(input, [], location)
      expect(workspace.entries[0]).toMatchObject({ dir: worktreePath, created: false, branch })
      expect(store.checkouts.get(worktreePath)).toMatchObject({ owner: input.id, branch, cleanup: false })
      store.checkouts.forget(worktreePath)
      git(worktreePath, 'commit', '--allow-empty', '-qm', 'legacy')
      const result = await restartBranches(input, [], 1, store.checkouts)
      expect(result.kept).toEqual([{ path: source, branch: branch + '-try1' }])
      expect(store.checkouts.get(worktreePath)?.cleanup).toBe(false)
      const redone = store.update(input.id, { repos: result.repos, attempts: [{ reason: null, at: 1, branches: result.kept }] })
      expect(store.checkouts.redo(input.id)).toBeUndefined()
      expect((await prepareWorkspace(redone, [], location)).cwd).toBe(worktreePath)
      git(source, 'worktree', 'remove', worktreePath)
      await expect(prepareWorkspace(redone, [], location)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      expect(existsSync(worktreePath)).toBe(false)
      git(source, 'worktree', 'add', '-q', worktreePath, branch)
      writeFileSync(path.join(worktreePath, 'mine'), 'keep')
      await expect(prepareWorkspace(redone, [], location)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      await expect(restartBranches(redone, [], 2, store.checkouts)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      expect(existsSync(path.join(worktreePath, 'mine'))).toBe(true)
    } finally { store.close() }
  })

  it('refuses a replacement directory with a copied Git pointer before first legacy recovery', async () => {
    const source = repo()
    const root = tempDir()
    const file = path.join(tempDir(), 'core.db')
    const store = new TaskStore(file)
    try {
      const input = store.create('Legacy')
      const location = { root, checkouts: store.checkouts }
      const first = await prepareWorkspace({ ...task(source), id: input.id }, [], location)
      const saved = store.update(input.id, { repos: first.repos })
      recordExecution(file, saved, first.cwd)
      store.checkouts.forget(first.cwd)
      const original = first.cwd + '-old'
      renameSync(first.cwd, original)
      mkdirSync(first.cwd)
      copyFileSync(path.join(original, '.git'), path.join(first.cwd, '.git'))
      writeFileSync(path.join(first.cwd, 'mine'), 'keep')
      await expect(prepareWorkspace(saved, [], location)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      expect(store.checkouts.get(first.cwd)).toBeUndefined()
      expect(existsSync(path.join(first.cwd, 'mine'))).toBe(true)
    } finally { store.close() }
  })

  it('never lets a later session vouch for a re-registered legacy checkout', async () => {
    const source = repo()
    const root = tempDir()
    const file = path.join(tempDir(), 'core.db')
    const store = new TaskStore(file)
    try {
      const input = store.create('Legacy')
      const location = { root, checkouts: store.checkouts }
      const first = await prepareWorkspace({ ...task(source), id: input.id }, [], location)
      const saved = store.update(input.id, { repos: first.repos })
      recordExecution(file, saved, first.cwd)
      store.checkouts.forget(first.cwd)
      git(source, 'worktree', 'remove', first.cwd)
      git(source, 'worktree', 'add', '-q', first.cwd, first.repos[0]!.branch!)
      recordExecution(file, saved, first.cwd, Date.now() + 60_000)
      writeFileSync(path.join(first.cwd, 'mine'), 'keep')
      await expect(prepareWorkspace(saved, [], location)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      expect(store.checkouts.get(first.cwd)).toBeUndefined()
      expect(existsSync(path.join(first.cwd, 'mine'))).toBe(true)
    } finally { store.close() }
  })

  it('finishes a redo interrupted between checkout and saving the receipt without touching new files', async () => {
    const source = repo()
    const root = tempDir()
    const file = path.join(tempDir(), 'core.db')
    let store = new TaskStore(file)
    try {
      const input = store.create('Redo')
      const first = await prepareWorkspace({ ...task(source), id: input.id }, [], { root, checkouts: store.checkouts })
      const saved = store.update(input.id, { repos: first.repos })
      git(first.cwd, 'commit', '-qm', 'attempt', '--allow-empty')
      vi.spyOn(store.checkouts, 'save').mockImplementationOnce(() => { throw new Error('interrupted') })
      await expect(restartBranches(saved, [], 1, store.checkouts)).rejects.toThrow('interrupted')
      store.close()
      store = new TaskStore(file)
      writeFileSync(path.join(first.cwd, 'mine'), 'keep')
      const result = await restartBranches(store.get(input.id)!, [], 1, store.checkouts)
      expect(result.kept).toHaveLength(1)
      expect(existsSync(path.join(first.cwd, 'mine'))).toBe(true)
      expect(store.checkouts.get(first.cwd)?.start).toEqual(result.repos[0]?.start)
      store.update(input.id, { repos: result.repos, attempts: [{ reason: null, at: 1, branches: result.kept }] })
      expect(store.checkouts.redo(input.id)).toBeUndefined()
    } finally { store.close() }
  })

  it('resolves every redo start before renaming any branch', async () => {
    const source = repo()
    const other = repo()
    const root = tempDir()
    const store = new TaskStore(path.join(tempDir(), 'core.db'))
    try {
      git(other, 'branch', 'release')
      const input = { ...task(source), repos: [...task(source).repos, { ...task(other).repos[0]!, startRef: 'refs/heads/release' }] }
      const first = await prepareWorkspace(input, [], { root, checkouts: store.checkouts })
      git(first.cwd, 'commit', '-q', '--allow-empty', '-m', 'first')
      git(other, 'branch', '-d', 'release')
      await expect(restartBranches({ ...input, repos: first.repos }, [], 1, store.checkouts)).rejects.toMatchObject({ reason: 'start-not-found' })
      expect(git(first.cwd, 'branch', '--show-current')).toBe(first.repos[0]!.branch)
      expect(store.checkouts.redo(input.id)).toBeUndefined()
    } finally { store.close() }
  })

  it('rechecks every checkout before a persisted redo can rename even the first branch', async () => {
    const source = repo()
    const other = repo()
    const file = path.join(tempDir(), 'core.db')
    let store = new TaskStore(file)
    try {
      const taskId = store.create('Interrupted').id
      const input = { ...task(source), id: taskId, repos: [...task(source).repos, ...task(other).repos] }
      const first = await prepareWorkspace(input, [], { root: tempDir(), checkouts: store.checkouts })
      const running = store.update(taskId, { repos: first.repos })
      const second = first.entries[1]!.dir
      git(first.cwd, 'commit', '-qm', 'attempt', '--allow-empty')
      const save = store.checkouts.saveRedo.bind(store.checkouts)
      vi.spyOn(store.checkouts, 'saveRedo').mockImplementationOnce((owner, plan) => {
        save(owner, plan)
        throw new Error('interrupted')
      })
      await expect(restartBranches(running, [], 1, store.checkouts)).rejects.toThrow('interrupted')
      store.close()
      store = new TaskStore(file)
      git(other, 'worktree', 'remove', second)
      git(other, 'worktree', 'add', '-q', second, first.repos[1]!.branch!)
      writeFileSync(path.join(second, 'mine'), 'keep')
      const refs = git(source, 'show-ref', '--heads')
      const plan = store.checkouts.redo(taskId)
      await expect(restartBranches(running, [], 1, store.checkouts)).rejects.toMatchObject({ reason: 'worktree-unsafe' })
      expect(git(source, 'show-ref', '--heads')).toBe(refs)
      expect(store.checkouts.redo(taskId)).toEqual(plan)
      expect(git(second, 'status', '--porcelain')).toBe('?? mine')
    } finally { store.close() }
  })

  it('refuses an old recovery receipt made without execution history even on redo retry', async () => {
    const source = repo()
    const file = path.join(tempDir(), 'core.db')
    const store = new TaskStore(file)
    try {
      const input = store.create('Legacy')
      const first = await prepareWorkspace({ ...task(source), id: input.id }, [], { root: tempDir(), checkouts: store.checkouts })
      const running = store.update(input.id, { repos: first.repos })
      const dir = first.cwd
      const saved = store.checkouts.get(dir)!
      const branch = saved.branch!
      const kept = branch + '-try1'
      git(dir, 'branch', '-m', branch, kept)
      store.checkouts.save(dir, { ...saved, cleanup: false })
      store.checkouts.saveRedo(input.id, { attempt: 1, repos: [{
        path: source, source: saved.source, dir, branch, head: saved.head, kept, start: saved.start, done: false
      }] })
      const refs = git(source, 'show-ref', '--heads')
      await expect(restartBranches(running, [], 1, store.checkouts)).rejects.toMatchObject({ reason: 'worktree-recovery-failed' })
      expect(git(dir, 'branch', '--show-current')).toBe(kept)
      expect(git(source, 'show-ref', '--heads')).toBe(refs)
      expect(store.checkouts.redo(input.id)?.repos[0]?.done).toBe(false)
    } finally { store.close() }
  })

  it('resumes a second repository after rename and restart without resetting later branches or files', async () => {
    const source = repo()
    const other = repo()
    const root = tempDir()
    const file = path.join(tempDir(), 'core.db')
    let store = new TaskStore(file)
    try {
      const input = { ...task(source), repos: [...task(source).repos, ...task(other).repos] }
      const first = await prepareWorkspace(input, [], { root, checkouts: store.checkouts })
      const running = { ...input, repos: first.repos }
      const second = first.entries[1]!.dir
      const branch = first.repos[1]!.branch!
      for (const dir of [first.cwd, second]) git(dir, 'commit', '-q', '--allow-empty', '-m', 'attempt')
      // The second checkout cannot replace an ignored local file with a new tracked one.
      writeFileSync(path.join(other, 'local'), 'tracked')
      git(other, 'add', 'local')
      git(other, 'commit', '-qm', 'new base')
      writeFileSync(path.join(other, '.git', 'info', 'exclude'), 'local\n')
      writeFileSync(path.join(second, 'local'), 'private')
      await expect(restartBranches(running, [], 1, store.checkouts)).rejects.toMatchObject({ reason: 'worktree-failed' })
      expect(store.checkouts.redo(input.id)?.repos.map((row) => row.done)).toEqual([true, false])
      expect(git(second, 'branch', '--show-current')).toBe(branch + '-try1')
      store.close()
      store = new TaskStore(file)
      const draft = path.join(first.cwd, 'later')
      writeFileSync(draft, 'mine')
      git(other, 'branch', branch, 'HEAD')
      await expect(restartBranches(running, [], 1, store.checkouts)).rejects.toBeDefined()
      expect(git(other, 'rev-parse', branch)).toBe(git(other, 'rev-parse', 'HEAD'))
      expect(existsSync(path.join(second, 'local'))).toBe(true)
      git(other, 'branch', '-d', branch)
      rmSync(path.join(second, 'local'))
      const resumed = await restartBranches(running, [], 1, store.checkouts)
      expect(resumed.kept.map((row) => row.path)).toEqual([source, other])
      expect(git(second, 'branch', '--show-current')).toBe(branch)
      expect(existsSync(draft)).toBe(true)
      expect(store.checkouts.get(second)?.start).toEqual(resumed.repos[1]?.start)
    } finally { store.close() }
  })

  it('reads a reference project where it is, git repo or plain folder, and never makes the primary one', async () => {
    const primary = repo()
    const extra = repo()
    const docs = tempDir()
    mkdirSync(path.join(primary, 'spec'))
    const repos = [primary, extra, docs, path.join(primary, 'spec')].map((repoPath) => ({ path: repoPath, worktreePath: null, branch: null, startRef: null, start: null, reference: true }))
    const all = { ...task(primary), repos }

    const workspace = await prepareWorkspace(all, [], tempDir())
    expect(workspace.cwd).not.toBe(primary)
    expect(workspace.extraDirs).toEqual([])
    expect(workspace.referenceDirs).toEqual([extra, docs, path.join(primary, 'spec')])
    expect(workspace.repos[1]).toEqual({ path: extra, worktreePath: null, branch: null, startRef: null, start: null, reference: true })
    expect(workspace.repos[0]?.reference).toBeUndefined()
    expect(registered(extra)).not.toMatch(/refs\/heads\/antumi\//)

    const planning = await prepareRefineWorkspace(all, [], tempDir())
    expect(planning.dirs.slice(1)).toEqual([extra, docs, path.join(primary, 'spec')])
    expect([...planning.references]).toEqual([extra, docs, path.join(primary, 'spec')])
    // Made primary, a project is edited after all.
    expect(withKnownWorktrees(repos, [extra, primary]).map((each) => each.reference)).toEqual([false, true])
  })

  it('keeps stale registrations and branches instead of removing a path before adding', async () => {
    const source = repo()
    const root = tempDir()
    const first = await prepareWorkspace(task(source), [], root)
    git(first.cwd, 'commit', '-q', '--allow-empty', '-m', 'work')
    const work = git(first.cwd, 'rev-parse', 'HEAD')
    // Another worktree git has lost track of is the user's, and stays recorded.
    const elsewhere = path.join(tempDir(), 'elsewhere')
    git(source, 'worktree', 'add', '-q', '-b', 'mine', elsewhere)
    rmSync(elsewhere, { recursive: true, force: true })
    rmSync(first.cwd, { recursive: true, force: true })

    await expect(prepareWorkspace({ ...task(source), repos: first.repos }, [], root)).rejects.toMatchObject({ reason: 'worktree-failed' })
    expect(git(source, 'rev-parse', first.repos[0]!.branch!)).toBe(work)
    expect(registered(source)).toMatch(/^worktree .*elsewhere$/m)
  })

  it('does not even create parents through a redirected worktree root', async () => {
    const source = repo()
    const target = tempDir()
    const root = path.join(tempDir(), 'link')
    symlinkSync(target, root, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(prepareWorkspace(task(source), [], root)).rejects.toMatchObject({ reason: 'worktree-unsafe' })
    expect(existsSync(path.join(target, '76b8c0de'))).toBe(false)
  })

  it('keeps a pre-existing checkout and the partial start when another project collides', async () => {
    const first = repo()
    const second = repo()
    const root = tempDir()
    const id = task(first).id
    const name = path.basename(first)
    const collision = path.join(root, id.slice(0, 8), path.basename(second) === name ? name + '-2' : path.basename(second))
    git(second, 'worktree', 'add', '-q', '-b', 'mine', collision)
    await expect(prepareConversationWorktrees(id, [first, second], root)).rejects.toMatchObject({ reason: 'worktree-failed' })
    expect(await restoreWorktree(second, collision, null, 'HEAD', id, new WorktreeRoots(root).checkouts)).toBe(false)
    expect(git(collision, 'branch', '--show-current')).toBe('mine')
    expect(git(first, 'branch', '--list', 'antumi/76b8c0de')).toContain('antumi/76b8c0de')
    expect(existsSync(path.join(root, id.slice(0, 8), name))).toBe(true)
    const draft = path.join(root, id.slice(0, 8), name, 'notes')
    writeFileSync(draft, 'keep')
    git(second, 'worktree', 'move', collision, path.join(root, 'mine'))
    const retry = await prepareConversationWorktrees(id, [first, second], root)
    expect(retry.map((entry) => entry.created)).toEqual([false, true])
    expect(existsSync(draft)).toBe(true)
    expect(git(path.join(root, 'mine'), 'branch', '--show-current')).toBe('mine')
  })

  it('recovers partial multi-repo starts with the original baseline and uncommitted work', async () => {
    const first = repo()
    const second = repo()
    const root = tempDir()
    const input = { ...task(first), repos: [...task(first).repos, ...task(second).repos] }
    const folder = path.join(root, input.id.slice(0, 8))
    const firstDir = path.join(folder, path.basename(first))
    const collision = path.join(folder, path.basename(second))
    mkdirSync(collision, { recursive: true })
    const file = path.join(tempDir(), 'core.db')
    const original = new TaskStore(file)
    const base = git(first, 'rev-parse', 'HEAD')
    try {
      await expect(prepareWorkspace(input, [], { root, checkouts: original.checkouts }, 7)).rejects.toMatchObject({ reason: 'worktree-failed' })
      expect(original.checkouts.get(firstDir)?.start).toMatchObject({ commit: base, at: 7 })
    } finally { original.close() }
    writeFileSync(path.join(firstDir, 'mine.txt'), 'mine')
    git(first, 'commit', '-q', '--allow-empty', '-m', 'later')
    rmSync(collision, { recursive: true })
    const reopened = new TaskStore(file)
    try {
      const next = await prepareWorkspace(input, [], { root, checkouts: reopened.checkouts })
      expect(next.entries.map((row) => row.created)).toEqual([false, true])
      expect(next.repos[0]?.start).toMatchObject({ commit: base, at: 7 })
      expect(existsSync(path.join(firstDir, 'mine.txt'))).toBe(true)
      expect(git(firstDir, 'rev-parse', 'HEAD')).toBe(base)
      git(firstDir, 'switch', '-q', '-c', 'different')
      await expect(prepareWorkspace({ ...input, repos: next.repos }, [], { root, checkouts: reopened.checkouts })).rejects.toMatchObject({ reason: 'worktree-unsafe' })
      expect(git(firstDir, 'branch', '--show-current')).toBe('different')
    } finally { reopened.close() }
  })

  it('checks the full conversation id and Git registration before reusing a checkout', async () => {
    const source = repo()
    const root = tempDir()
    const { id } = task(source)
    const [first] = await prepareConversationWorktrees(id, [source], root)
    expect((await prepareConversationWorktrees(id, [source], root))[0]).toMatchObject({ dir: first!.dir, created: false })
    await expect(prepareConversationWorktrees(id.slice(0, -1) + '1', [source], root)).rejects.toMatchObject({ reason: 'worktree-unsafe' })
    const gitDir = git(first!.dir, 'rev-parse', '--absolute-git-dir')
    writeFileSync(path.join(gitDir, 'gitdir'), path.join(root, 'other', '.git'))
    await expect(prepareConversationWorktrees(id, [source], root)).rejects.toMatchObject({ reason: 'worktree-unsafe' })
    expect(existsSync(first!.dir)).toBe(true)
  })

  it('starts a new branch from origin\'s default branch, not what the project has checked out', async () => {
    const source = path.join(tempDir(), 'clone')
    execFileSync('git', ['clone', '-q', repo(), source])
    git(source, 'checkout', '-q', '-b', 'feature/mine')
    git(source, 'commit', '-q', '--allow-empty', '-m', 'mine')
    const main = git(source, 'rev-parse', 'origin/main')

    const workspace = await prepareWorkspace(task(source), [], tempDir(), 5)
    expect(git(workspace.cwd, 'rev-parse', 'HEAD')).toBe(main)
    expect(workspace.repos[0]).toMatchObject({ startRef: null, start: { ref: 'origin/main', commit: main, note: null, at: 5 } })
    // The branch is the task's own: it does not track the branch it started from.
    expect(() => git(workspace.cwd, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow()
  })

  it('starts where the task picked over a dependency\'s branch, and stacks on that when nothing is picked', async () => {
    const source = repo()
    git(source, 'branch', 'antumi/aaaaaaaa-dep')
    git(source, 'branch', 'release')
    const dependency = { repos: [{ path: source, worktreePath: null, branch: 'antumi/aaaaaaaa-dep', startRef: null, start: null }] }
    const [only] = task(source).repos

    const picked = await prepareWorkspace({ ...task(source), repos: [{ ...only!, startRef: 'refs/heads/release' }] }, [dependency], tempDir())
    expect(picked.entries[0]?.base).toBeNull()
    expect(picked.repos[0]?.start).toMatchObject({ ref: 'release', note: null })
    const stacked = await prepareWorkspace({ ...task(source), id: '5e1a0000-0000-4000-8000-000000000000' }, [dependency], tempDir())
    expect(stacked.entries[0]?.base).toBe('antumi/aaaaaaaa-dep')
    expect(stacked.repos[0]?.start).toMatchObject({ ref: 'antumi/aaaaaaaa-dep', note: null })
  })

  it('leaves a worktree the user locked as it is', async () => {
    const source = repo()
    const root = tempDir()
    const first = await prepareWorkspace(task(source), [], root)
    git(source, 'worktree', 'lock', first.cwd)
    rmSync(first.cwd, { recursive: true, force: true })

    await expect(prepareWorkspace({ ...task(source), repos: first.repos }, [], root)).rejects.toMatchObject({ reason: 'worktree-failed' })
    expect(registered(source)).toMatch(/^locked$/m)
  })

  const clone = (origin: string, name: string) => {
    const dir = path.join(tempDir(), name)
    execFileSync('git', ['clone', '-q', origin, dir])
    return dir
  }

  it('plans in a checkout of origin\'s default branch with no branch of its own, moved on only when asked', async () => {
    const origin = repo()
    const source = clone(origin, 'app')
    const root = tempDir()
    const first = await prepareRefineWorkspace(task(source), [], root)
    expect(first.cwd).toBe(path.join(root, '76b8c0de', '.planning', 'app'))
    expect(first.starts.get(first.cwd)).toMatchObject({ ref: 'origin/main', commit: git(origin, 'rev-parse', 'HEAD') })
    expect(git(first.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')

    git(origin, 'commit', '-q', '--allow-empty', '-m', 'later')
    const latest = git(origin, 'rev-parse', 'HEAD')
    const resumed = await prepareRefineWorkspace(task(source), [], root, { refresh: false })
    expect(git(resumed.cwd, 'rev-parse', 'HEAD')).not.toBe(latest)
    const again = await prepareRefineWorkspace(task(source), [], root)
    expect(again.cwd).toBe(first.cwd)
    expect(git(again.cwd, 'rev-parse', 'HEAD')).toBe(latest)
  })

  it('resumes and refreshes planning after reopening core, refusing a replacement even on the same commit', async () => {
    const origin = repo()
    const source = clone(origin, 'app')
    const root = tempDir()
    const file = path.join(tempDir(), 'core.db')
    const first = new TaskStore(file)
    const input = task(source)
    const before = await prepareRefineWorkspace(input, [], { root, checkouts: first.checkouts }).finally(() => first.close())
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'later')
    const core = new TaskStore(file)
    try {
      const location = { root, checkouts: core.checkouts }
      const resumed = await prepareRefineWorkspace(input, [], location, { refresh: false })
      expect(resumed.starts.get(resumed.cwd)).toEqual(before.starts.get(before.cwd))
      expect(resumed.cwd).toBe(before.cwd)
      const refreshed = await prepareRefineWorkspace(input, [], location)
      const head = git(origin, 'rev-parse', 'HEAD')
      expect(git(refreshed.cwd, 'rev-parse', 'HEAD')).toBe(head)
      git(source, 'worktree', 'remove', refreshed.cwd)
      git(source, 'worktree', 'add', '-q', '--detach', refreshed.cwd, head)
      const draft = path.join(refreshed.cwd, 'mine')
      writeFileSync(draft, 'keep')
      await expect(prepareRefineWorkspace(input, [], location, { refresh: false })).rejects.toMatchObject({ reason: 'worktree-unsafe' })
      const remove = vi.fn(async () => true)
      await removePlanningCheckouts(input.id, location, remove)
      expect(remove).not.toHaveBeenCalled()
      expect(existsSync(refreshed.cwd)).toBe(true)
      const restarted = await prepareRefineWorkspace(input, [], location)
      expect(restarted.cwd).not.toBe(refreshed.cwd)
      expect((await prepareRefineWorkspace(input, [], location, { refresh: false })).cwd).toBe(restarted.cwd)
      expect(existsSync(draft)).toBe(true)
    } finally { core.close() }
  })

  it('leaves a legacy planning directory in place and resumes a separate fresh checkout', async () => {
    const source = clone(repo(), 'app')
    const root = tempDir()
    const input = task(source)
    const old = path.join(root, input.id.slice(0, 8), '.planning', 'app')
    git(source, 'worktree', 'add', '-q', '--detach', old)
    writeFileSync(path.join(old, 'notes'), 'mine')
    const fresh = await prepareRefineWorkspace(input, [], root)
    expect(fresh.cwd).not.toBe(old)
    expect((await prepareRefineWorkspace(input, [], root, { refresh: false })).cwd).toBe(fresh.cwd)
    expect(existsSync(path.join(old, 'notes'))).toBe(true)
  })

  it('plans where the repo is when the start is what it has checked out', async () => {
    const source = repo()
    const workspace = await prepareRefineWorkspace(task(source), [], tempDir())
    expect(workspace).toMatchObject({ cwd: source, dirs: [source] })
    expect(workspace.starts.size).toBe(0)
  })

  it('removes planning checkouts, except one holding changes or a commit no ref has', async () => {
    const origin = repo()
    const sources = ['clean', 'edited', 'committed'].map((name) => clone(origin, name))
    const root = tempDir()
    const planning = { ...task(sources[0]!), repos: sources.map((source) => ({ path: source, worktreePath: null, branch: null, startRef: null, start: null })) }
    const service = new WorktreeService(root, { list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {} }, () => {})
    const remove = () => removePlanningCheckouts(planning.id, root, service.cleanPlanning.bind(service))
    const [clean, edited, committed] = (await prepareRefineWorkspace(planning, [], root)).dirs
    writeFileSync(path.join(edited!, 'notes.md'), 'draft')
    git(committed!, 'commit', '-q', '--allow-empty', '-m', 'only here')

    await remove()
    expect([clean, edited, committed].map((dir) => existsSync(dir!))).toEqual([false, true, true])
    expect(git(sources[0]!, 'worktree', 'list')).not.toContain('.planning')
    rmSync(edited!, { recursive: true, force: true })
    rmSync(committed!, { recursive: true, force: true })
    await remove()
    // No receipt for the parent directory itself.
    expect(existsSync(path.join(root, '76b8c0de'))).toBe(true)
  })

  it('does not remove an unrecorded planning checkout, ignored output or a busy checkout', async () => {
    const source = clone(repo(), 'app')
    const root = tempDir()
    const planning = task(source)
    const { cwd } = await prepareRefineWorkspace(planning, [], root)
    const foreign = path.join(path.dirname(cwd), 'mine')
    git(source, 'worktree', 'add', '-q', '--detach', foreign)
    const active = [cwd]
    const service = new WorktreeService(root, { list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {} },
      () => {}, undefined, undefined, undefined, { recent: () => [], active: () => active })
    const remove = () => removePlanningCheckouts(planning.id, root, service.cleanPlanning.bind(service))
    await remove()
    expect(existsSync(cwd)).toBe(true)
    active.length = 0
    writeFileSync(path.join(source, '.git', 'info', 'exclude'), 'build/\n')
    mkdirSync(path.join(cwd, 'build'))
    const unique = path.join(cwd, 'build', 'personal.log')
    writeFileSync(unique, 'keep')
    await remove()
    expect(existsSync(unique)).toBe(true)
    expect(existsSync(foreign)).toBe(true)
  })
})
