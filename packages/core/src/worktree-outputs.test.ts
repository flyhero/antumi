import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, renameSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { daemonSchemas } from '@antumi/protocol/node'
import type { StorageUpdate } from '@antumi/protocol'
import { TerminalService } from './terminal-service'
import { AgentTemps } from './agent-temp'
import { TaskStore } from './task-store'
import { WorktreeRoots } from './worktree-roots'
import { copyListed } from './worktree-setup'
import { inspectOutput } from './worktree-outputs'
import { WorktreeService } from './worktree-service'

describe('worktree outputs', () => {
  let dir: string
  let app: string
  let busy = false
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'output-')))
    app = path.join(dir, 'project')
    mkdirSync(app)
    git(app, 'init', '-q', '-b', 'main')
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init')
  })
  afterEach(() => rmSync(dir, { recursive: true }))

  it.each(['version', 'folders', 'complete'])('expires parent counts on partial or complete removal of two verified files (%s)', async (mode) => {
    const scope = path.join(dir, 'scope')
    const parent = path.join(scope, 'P')
    const at = path.join(parent, 'W')
    writeFileSync(path.join(app, 'tracked'), Buffer.alloc(8192))
    git(app, 'add', 'tracked')
    git(app, 'commit', '-qm', 'tracked')
    git(app, 'worktree', 'add', '-q', '-b', 'build', at)
    mkdirSync(path.join(app, '.antumi'))
    mkdirSync(path.join(app, 'dist'))
    writeFileSync(path.join(app, '.antumi/project.json'), JSON.stringify({ copy: ['dist'] }))
    writeFileSync(path.join(app, '.git/info/exclude'), 'dist/\n')
    const names = ['a', 'b']
    for (const name of names) writeFileSync(path.join(app, 'dist', name), Buffer.alloc(8192))
    expect(await copyListed(app, at, ['dist'])).toEqual(['dist'])
    const left = () => names.filter((name) => existsSync(path.join(at, 'dist', name)))
    const file = path.join(dir, 'terminal.db')
    new TaskStore(file).close()
    const temps = new AgentTemps(file, new WorktreeRoots(path.join(dir, 'temp')), () => {}, undefined, async () => 'linux/first')
    const terminals = new TerminalService(file, {
      onEvent: () => () => {},
      request: async (method) => daemonSchemas[method].result.parse(method === 'spawn' ? { sessionId: 'shell' } :
        { sessionId: 'shell', buffer: '', bufferStart: 0, endOffset: 0, exited: false, exitCode: null })
    }, () => {})
    let opening: ReturnType<TerminalService['open']> | undefined
    const startAfterUnlink = () => {
      if (!opening && left().length === 1) opening = terminals.open(at)
    }
    const notices: StorageUpdate[] = []
    const w = new WorktreeService(path.join(dir, 'managed'), {
      list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {}
    }, (sizes) => notices.push(...sizes ?? []), undefined, Date.now, undefined, {
      recent: () => [app], active: () => {
        if (mode === 'folders') startAfterUnlink()
        return terminals.activeFolders()
      },
      activityVersion: mode === 'version' ? () => {
        startAfterUnlink()
        return terminals.launchVersion
      } : undefined
    }, temps)
    try {
      await w.listTemps(scope)
      await w.listTemps(parent)
      await w.listTemps(at)
      const snapshot = async () => {
        await expect.poll(async () => (await w.listTemps()).entries.some((entry) => entry.counting)).toBe(false)
        const entries = (await w.listTemps()).entries
        return { p: entries.find((entry) => entry.path === parent)!, tree: entries.find((entry) => entry.path === at)!,
          dist: entries.find((entry) => entry.path === path.join(at, 'dist'))! }
      }
      const before = await snapshot()
      expect(before.p.size).toBeGreaterThanOrEqual(24576)
      const [row] = await w.list(undefined, true)
      expect(row!.measurementId).toBe(before.tree.measurementId)
      expect(temps.forgetHistory(before.tree.id)).toBe(true)
      expect(notices.some((entry) => entry.expired)).toBe(false)
      const [preview] = await w.previewOutputs(row!.externalId!)
      expect(preview?.files).toBe(2)
      const result = await w.cleanOutput(preview!.confirmation!)
      if (mode === 'complete') {
        expect(result.removed).toBe(true)
        expect(left()).toHaveLength(0)
      } else {
        expect(result).toMatchObject({ removed: false, reason: 'worktree-in-use' })
        expect(left()).toHaveLength(1)
        expect(terminals.activeFolders()).toContain(at)
      }
      const expired = (id: string) => expect(notices).toContainEqual(expect.objectContaining({ measurementId: id, expired: true }))
      const ids = Object.values(before).map((entry) => entry.measurementId!)
      ids.forEach(expired)
      expect(await w.continueSizes(ids)).toEqual([])
      const after = await snapshot()
      expect(after.p.measurementId).not.toBe(before.p.measurementId)
      expect(after.p.size).toBe(before.p.size! - (2 - left().length) * 8192)
      expect(names.every((name) => existsSync(path.join(app, 'dist', name)))).toBe(true)
      if (mode === 'complete') {
        const [fresh] = await w.list(undefined, true)
        expect(fresh!.measurementId).not.toBe(row!.measurementId)
        expect((await w.clean([at], false, fresh!.externalId))[0]?.removed).toBe(true)
        expired(after.p.measurementId!)
        expired(fresh!.measurementId!)
        const final = await snapshot()
        expect(final.p.size).toBe(0)
        expect(final.p.measurementId).not.toBe(after.p.measurementId)
      }
    } finally { await opening; terminals.close(); await w.close(); temps.close() }
  }, 30000)

  it('protects a checkout in an unconfirmed launch even off-page, including inside the removal lock', async () => {
    const file = path.join(dir, 'temp.db')
    new TaskStore(file).close()
    const temps = new AgentTemps(file, new WorktreeRoots(path.join(dir, 'temp')), () => {}, undefined, async () => 'linux/first', 1)
    const launch = await temps.prepare('codex', {})
    const at = path.join(launch.env.TEMP, 'checkout')
    git(app, 'worktree', 'add', '-q', '-b', 'held', at)
    temps.started(launch.tempId, 'parent')
    temps.exit('parent')
    await temps.prepare('codex', {})
    const w = new WorktreeService(path.join(dir, 'managed'), {
      list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {}
    }, () => {}, undefined, Date.now, undefined, { recent: () => [app] }, temps)
    try {
      const [row] = await w.list(undefined, true, undefined, false, [at])
      expect(row?.inUse).toBe(true)
      expect((await w.clean([at], false, row!.externalId))[0]?.reason).toBe('worktree-in-use')
      temps.exit('parent', true)
      await expect.poll(async () => (await temps.clean(launch.tempId)).reason).toBe('temp-contents')
      w.setGitRemoval(async (_dirs, run) => {
        temps.disconnected()
        return run()
      })
      expect((await w.clean([at], false, row!.externalId))[0]?.reason).toBe('worktree-in-use')
      expect(existsSync(at)).toBe(true)
    } finally { await w.close(); temps.close() }
  }, 30000)

  it('blocks output review and execution for a launch at the checkout itself, but not a history record', async () => {
    const file = path.join(dir, 'storage.db')
    new TaskStore(file).close()
    const temps = new AgentTemps(file, new WorktreeRoots(path.join(dir, 'temp')), () => {}, undefined, async () => 'linux/first')
    const launch = await temps.prepare('codex', {})
    const at = launch.env.TEMP
    git(app, 'worktree', 'add', '-q', '-b', 'output', at)
    mkdirSync(path.join(app, '.antumi'))
    writeFileSync(path.join(app, '.antumi/project.json'), JSON.stringify({ copy: ['dist'] }))
    writeFileSync(path.join(app, '.git/info/exclude'), 'dist/\n')
    mkdirSync(path.join(app, 'dist'))
    writeFileSync(path.join(app, 'dist/build'), 'same')
    expect(await copyListed(app, at, ['dist'])).toEqual(['dist'])
    const w = new WorktreeService(path.join(dir, 'managed'), {
      list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {}
    }, () => {}, undefined, Date.now, undefined, { recent: () => [app] }, temps)
    try {
      const [row] = await w.list(undefined, true, undefined, false, [at])
      expect(row?.inUse).toBe(true)
      await expect(w.previewOutputs(row!.externalId!)).rejects.toMatchObject({ reason: 'worktree-in-use' })
      temps.started(launch.tempId, 'owner')
      temps.exit('owner', true)
      await expect.poll(async () => (await temps.clean(launch.tempId)).reason).toBe('temp-contents')
      const [output] = await w.previewOutputs(row!.externalId!)
      expect(output?.confirmation).toBeTruthy()
      w.setGitRemoval(async (_dirs, run) => {
        temps.disconnected()
        return run()
      })
      expect((await w.cleanOutput(output!.confirmation!)).reason).toBe('worktree-in-use')
      expect(existsSync(path.join(at, 'dist/build'))).toBe(true)
      const db = new DatabaseSync(file)
      db.prepare('UPDATE agent_temp SET agent=NULL WHERE id=?').run(launch.tempId)
      db.close()
      expect((await w.previewOutputs(row!.externalId!))[0]?.confirmation).toBeTruthy()
    } finally { await w.close(); temps.close() }
  }, 30000)

  it('inspects one stable page at a time, keeping the unpaged client contract', async () => {
    const names = ['c', 'a', 'b']
    for (const name of names) git(app, 'worktree', 'add', '-q', '-b', name, path.join(dir, name))
    const w = new WorktreeService(path.join(dir, 'managed'), {
      list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {}
    }, () => {}, undefined, Date.now, undefined, { recent: () => [app] }, undefined, 1)
    try {
      const page = (after?: string) => w.list(undefined, true, app, false, undefined, { pageSize: 2, after })
      const first = await page()
      expect(first.map((entry) => entry.branch)).toEqual(['a', 'b'])
      expect(first[1]?.nextPath).toBe(path.join(dir, 'b'))
      const second = await page(first[1]?.nextPath)
      expect(second.map((entry) => entry.branch)).toEqual(['c'])
      expect(second[0]?.nextPath).toBeUndefined()
      expect(await w.list(undefined, true, app)).toHaveLength(3)
    } finally { await w.close() }
  }, 30000)

  it('refuses hidden index changes, private detached refs and replacement Git metadata', async () => {
    writeFileSync(path.join(app, 'tracked'), 'original')
    git(app, 'add', 'tracked')
    git(app, 'commit', '-qm', 'tracked')
    const at = path.join(dir, 'external')
    git(app, 'worktree', 'add', '-q', '-b', 'safe', at)
    const w = new WorktreeService(path.join(dir, 'managed'), {
      list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {}
    }, () => {}, undefined, Date.now, undefined, { recent: () => [app] })
    const ticket = async () => (await w.list(undefined, true, undefined, false, [at]))[0]!.externalId!
    try {
      for (const flag of ['assume-unchanged', 'skip-worktree']) {
        const before = await ticket()
        git(at, 'update-index', '--' + flag, 'tracked')
        writeFileSync(path.join(at, 'tracked'), 'hidden')
        expect(git(at, 'status', '--porcelain')).toBe('')
        expect((await w.clean([at], true, before))[0]?.reason).toBe('worktree-unsafe')
        git(at, 'update-index', '--no-' + flag, 'tracked')
        git(at, 'restore', 'tracked')
      }
      const before = await ticket()
      const admin = git(at, 'rev-parse', '--absolute-git-dir')
      renameSync(admin, admin + '-old')
      cpSync(admin + '-old', admin, { recursive: true })
      expect((await w.clean([at], false, before))[0]?.reason).toBe('worktree-unsafe')
      git(at, 'switch', '-q', '--detach')
      git(at, 'commit', '--allow-empty', '-qm', 'only local')
      git(at, 'update-ref', 'refs/worktree/only', 'HEAD')
      expect(git(at, 'for-each-ref', '--contains', 'HEAD', '--format=%(refname)')).toBe('refs/worktree/only')
      expect((await w.clean([at], false, await ticket()))[0]?.reason).toBe('worktree-alone')
      expect(existsSync(at)).toBe(true)
    } finally { await w.close() }
  }, 30000)

  it('requires a valid setup destination and excludes project-local checkout storage', async () => {
    const at = path.join(dir, 'trees', 'external')
    const inside = path.join(app, 'trees', 'a', 'checkout')
    mkdirSync(path.join(app, '.antumi'))
    for (const base of [app, at]) {
      mkdirSync(path.join(base, 'dist'), { recursive: true })
      writeFileSync(path.join(base, 'dist', 'file'), 'same')
    }
    const file = path.join(app, '.antumi/project.json')
    writeFileSync(file, JSON.stringify({ copy: ['../project/dist'] }))
    expect(await copyListed(app, at, ['../project/dist'])).toEqual([])
    await expect(inspectOutput(at, app, 'dist/', { left: 8 })).rejects.toMatchObject({ reason: 'output-unknown' })
    for (const base of [app, inside]) {
      mkdirSync(path.join(base, 'trees/dist'), { recursive: true })
      writeFileSync(path.join(base, 'trees/dist/file'), 'same')
    }
    writeFileSync(file, JSON.stringify({ copy: ['trees/dist'] }))
    await expect(inspectOutput(inside, app, 'trees/dist/', { left: 8 })).rejects.toMatchObject({ reason: 'output-unknown' })
  })

  it('previews verified setup copies separately and refuses changed outputs and active owners', async () => {
    const at = path.join(dir, 'external')
    git(app, 'worktree', 'add', '-q', '-b', 'output-test', at)
    mkdirSync(path.join(app, '.antumi'))
    writeFileSync(path.join(app, '.antumi/project.json'), JSON.stringify({ copy: ['node_modules', 'dist'] }))
    writeFileSync(path.join(app, '.git/info/exclude'), 'node_modules/\ndist/\n.env\n')
    for (const root of [at, app]) {
      for (const name of ['node_modules', 'dist']) {
        mkdirSync(path.join(root, name))
        writeFileSync(path.join(root, name, 'file'), 'known')
      }
    }
    writeFileSync(path.join(at, '.env'), 'private')
    const w = new WorktreeService(path.join(dir, 'managed'), {
      list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {}
    }, () => {}, undefined, Date.now, undefined, { recent: () => [app], active: () => busy ? [at] : [] })
    const [row] = await w.list(undefined, true, undefined, false, [at])
    expect(row?.protected).toBe('worktree-ignored')
    const preview = await w.previewOutputs(row!.externalId!)
    const output = (name: string) => preview.find((item) => item.path === path.join(at, name))!
    expect(output('.env')).toMatchObject({ reason: 'output-unknown' })
    const build = output('dist')
    expect(build.files).toBe(1)
    writeFileSync(path.join(at, 'dist/file'), 'other')
    expect((await w.cleanOutput(build.confirmation!)).removed).toBe(false)
    expect((await w.previewOutputs(row!.externalId!)).find((item) => item.path === build.path)?.blocked).toBe(path.join(at, 'dist/file'))
    busy = true
    expect((await w.cleanOutput(output('node_modules').confirmation!)).reason).toBe('worktree-in-use')
    busy = false
    const dirty = path.join(at, 'untracked')
    writeFileSync(dirty, 'work')
    await expect(w.previewOutputs(row!.externalId!)).rejects.toMatchObject({ reason: 'worktree-dirty' })
    unlinkSync(dirty)
    const link = path.join(at, 'node_modules', 'redirect')
    symlinkSync(app, link, process.platform === 'win32' ? 'junction' : 'dir')
    for (const item of await w.previewOutputs(row!.externalId!)) {
      expect(item.blocked).toBe(link)
      expect(item.confirmation).toBeUndefined()
    }
    rmSync(link, { recursive: true })
    symlinkSync(path.join(at, 'dist'), link, process.platform === 'win32' ? 'junction' : 'dir')
    expect((await w.previewOutputs(row!.externalId!)).every((item) => !item.confirmation && item.blocked === link)).toBe(true)
    rmSync(link, { recursive: true })
    const verified = (await w.previewOutputs(row!.externalId!)).find((item) => item.confirmation)!
    expect((await w.cleanOutput(verified.confirmation!)).removed).toBe(true)
    expect((await w.cleanOutput(verified.confirmation!)).removed).toBe(false)
    expect(existsSync(path.join(at, 'node_modules'))).toBe(false)
    expect(existsSync(path.join(app, 'node_modules/file'))).toBe(true)
    expect(existsSync(path.join(at, 'dist/file'))).toBe(true)
    writeFileSync(path.join(at, 'dist/file'), 'known')
    const restored = (await w.previewOutputs(row!.externalId!)).find((item) => item.path === build.path)!
    expect((await w.cleanOutput(restored.confirmation!)).removed).toBe(true)
    expect(existsSync(path.join(at, 'dist'))).toBe(false)
    expect(existsSync(path.join(app, 'dist/file'))).toBe(true)
    expect(existsSync(path.join(at, '.env'))).toBe(true)
    expect(git(app, 'branch', '--list', 'output-test')).toContain('output-test')
    await w.close()
  }, 30000)
})
