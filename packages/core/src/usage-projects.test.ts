import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { git } from './git-changes'
import { usageEvent } from './usage-events'
import { usageProjects, type ProjectLookup } from './usage-projects'

let root = '', repo = ''
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'antumi-usage-projects-')))
  repo = path.join(root, 'code', 'app')
  await mkdir(path.join(repo, 'packages', 'core'), { recursive: true })
  await git(repo, ['init', '-q'])
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'first'])
})
afterEach(() => rm(root, { recursive: true, force: true }))

const event = (cwd: string | null, session: string | null = null) => usageEvent('codex', `${cwd}/${session}`, 0, { session, model: null, cwd, turn: null }, { input: 1, output: 1 })
async function projectsOf(folders: Array<string | null>, lookup: Partial<ProjectLookup> = {}, known = new Map<string, string>()) {
  const { project } = await usageProjects(folders.map((cwd) => event(cwd)), { sessionsDir: null, sessions: new Map(), known: [], ...lookup }, known)
  return folders.map((cwd) => project(event(cwd)))
}

describe('usageProjects', () => {
  it('counts subfolders, folders since deleted and linked worktrees as their repository', async () => {
    const worktree = path.join(root, 'worktrees', 'a1', 'app')
    await git(repo, ['worktree', 'add', '-q', worktree])
    expect(await projectsOf([repo, path.join(repo, 'packages', 'core'), path.join(repo, 'old', 'deep'), worktree])).toEqual([repo, repo, repo, repo])
  })

  it('still knows the repository of a worktree it has seen, once that is gone', async () => {
    const worktree = path.join(root, 'elsewhere')
    expect(await projectsOf([worktree], {}, new Map([[worktree, repo]]))).toEqual([repo])
  })

  it('gives a lost worktree to the one known project of its name, or a row it shares with the like', async () => {
    const lost = (id: string, ...rest: string[]) => path.join(root, 'worktrees', id, ...rest)
    await mkdir(path.join(root, 'worktrees'))
    expect(await projectsOf([lost('a1', 'app', 'packages'), lost('a2', '.planning', 'app')], { known: [repo] })).toEqual([repo, repo])
    const shared = path.join(root, 'worktrees', 'app')
    expect(await projectsOf([lost('a1', 'app'), lost('a2', 'app')], { known: [repo, path.join(root, 'fork', 'app')] })).toEqual([shared, shared])
  })

  it('takes a lost folder outside any repository by the topmost part that went', async () => {
    const lost = path.join(root, 'code', 'gone')
    expect(await projectsOf([lost, path.join(lost, 'packages'), path.join(lost, '.claude', 'worktrees', 'x', 'packages')])).toEqual([lost, lost, lost])
  })

  it('falls back to the conversation, and leaves its own workspaces without a project', async () => {
    const sessionsDir = path.join(root, 'sessions'), workspace = path.join(sessionsDir, 'c1', 'workspace')
    const { project } = await usageProjects([event(null, 'known'), event(workspace, 'loose')], { sessionsDir, sessions: new Map([['known', path.join(repo, 'packages')], ['loose', workspace]]), known: [] }, new Map())
    expect([project(event(null, 'known')), project(event(workspace, 'loose')), project(event(null, 'unknown')), project(event(null))]).toEqual([repo, null, null, null])
  })
})
