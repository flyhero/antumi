import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROCESS_OWNER_ENV, rpcSchemas } from '@antumi/protocol'
import { AgentTemps } from './agent-temp'
import { TaskStore } from './task-store'
import { WorktreeRoots } from './worktree-roots'

describe('agent temp ownership', () => {
  let home: string
  let file: string
  let selected: string | null
  let temps: AgentTemps
  let changes: number
  let active: string | undefined
  const open = () => new AgentTemps(file, new WorktreeRoots(path.join(home, 'temp'), { picked: () => selected }), () => changes++, (dir) => active === dir)
  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'agent-temp-')))
    file = path.join(home, 'test.db')
    new TaskStore(file).close()
    selected = null
    changes = 0
    active = undefined
    temps = open()
  })
  afterEach(() => {
    temps.close()
    rmSync(home, { recursive: true, force: true })
  })

  it('isolates simultaneous launches, binds owners and protects live and uncertain sessions', async () => {
    const env = { [PROCESS_OWNER_ENV]: 'stage', TEMP: 'previous', TMPDIR: 'previous', TMP: 'previous', KEEP: 'y' }
    const [first, second] = await Promise.all([temps.prepare('claude', env), temps.prepare('codex', env)])
    expect(first.env).toMatchObject({ KEEP: 'y', TMP: first.env.TEMP, TMPDIR: first.env.TEMP })
    expect(first.env.TEMP).not.toBe(second.env.TEMP)
    expect(env.TEMP).toBe('previous')
    temps.started(first.tempId, 'one')
    temps.started(second.tempId, null)
    expect(await temps.clean(first.tempId)).toMatchObject({ removed: false, reason: 'temp-active' })
    expect(await temps.clean(second.tempId)).toMatchObject({ removed: false, reason: 'temp-unconfirmed' })
    temps.close()
    temps = open()
    temps.reconcile([{ sessionId: 'one', exited: false, exitCode: null }, { sessionId: 'two', tempId: second.tempId, exited: true, exitCode: 1 }])
    await expect.poll(() => existsSync(second.env.TEMP)).toBe(false)
    expect((await temps.list()).entries).toMatchObject([{ agent: 'claude', owner: 'stage', blocker: 'active' }])
    temps.exit('one')
    await expect.poll(() => existsSync(first.env.TEMP)).toBe(false)
  })

  it('protects an empty folder still used by another terminal', async () => {
    const launch = await temps.prepare('codex', {})
    active = launch.env.TEMP
    temps.started(launch.tempId, 'session')
    temps.exit('session')
    await expect.poll(() => changes).toBe(2)
    expect((await temps.clean(launch.tempId)).reason).toBe('temp-active')
    active = undefined
    expect((await temps.clean(launch.tempId)).removed).toBe(true)
  })

  it('does not create a default root through a junction', async () => {
    const link = path.join(home, 'link')
    const target = path.join(home, 'target')
    mkdirSync(target)
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    temps.close()
    temps = new AgentTemps(file, new WorktreeRoots(path.join(link, 'temp')), () => {})
    await expect(temps.prepare('codex', {})).rejects.toMatchObject({ reason: 'temp-root-unavailable' })
    expect(existsSync(path.join(target, 'temp'))).toBe(false)
  })

  it('handles exit before the reply and explicit launch refusal', async () => {
    const early = await temps.prepare('codex', {})
    temps.exit('early')
    temps.started(early.tempId, 'early')
    const refused = await temps.prepare('claude', {})
    temps.started(refused.tempId, null, true)
    await expect.poll(async () => (await temps.list()).entries.length).toBe(0)
  })

  it('keeps nonempty folders across restart and a root change, then retries by id', async () => {
    const launch = await temps.prepare('codex', {})
    const note = path.join(launch.env.TMP, 'keep')
    writeFileSync(note, 'data')
    temps.started(launch.tempId, 'one')
    temps.exit('one')
    await expect.poll(() => changes).toBe(2)
    temps.close()
    selected = path.join(home, 'new')
    mkdirSync(selected)
    temps = open()
    expect((await temps.list()).entries).toMatchObject([{ path: launch.env.TMP, blocker: 'contents' }])
    expect((await temps.clean(launch.tempId)).removed).toBe(false)
    expect(existsSync(note)).toBe(true)
    const next = await temps.prepare('claude', {})
    expect(path.dirname(next.env.TMP)).toBe(selected)
    unlinkSync(note)
    expect((await temps.clean(launch.tempId)).removed).toBe(true)
    expect(existsSync(next.env.TMP)).toBe(true)
  })

  it('keeps substituted folders, junction ancestors and invalid boundaries', async () => {
    selected = path.join(home, 'parent', 'root')
    mkdirSync(selected, { recursive: true })
    const launch = await temps.prepare('codex', {})
    temps.started(launch.tempId, 'one')
    const dir = launch.env.TEMP
    renameSync(dir, dir + '-saved')
    mkdirSync(dir)
    temps.exit('one')
    await expect.poll(() => changes).toBe(2)
    expect((await temps.clean(launch.tempId)).reason).toBe('temp-changed')
    expect(existsSync(dir)).toBe(true)
    renameSync(dir, dir + '-other')
    renameSync(dir + '-saved', dir)
    const parent = path.dirname(selected)
    renameSync(parent, parent + '-moved')
    symlinkSync(parent + '-moved', parent, process.platform === 'win32' ? 'junction' : 'dir')
    expect((await temps.clean(launch.tempId)).reason).toBe('temp-changed')
    expect(existsSync(dir)).toBe(true)
    unlinkSync(parent)
    renameSync(parent + '-moved', parent)
    const db = new DatabaseSync(file)
    db.prepare('UPDATE agent_temp SET root=? WHERE id=?').run(home, launch.tempId)
    db.close()
    expect((await temps.clean(launch.tempId)).reason).toBe('temp-changed')
    expect(existsSync(dir)).toBe(true)
  })

  it('registers only direct legacy children, never authorizing deletion by name, path or id', async () => {
    const scope = path.join(home, 'history')
    const old = path.join(scope, 'antumi-test')
    mkdirSync(path.join(old, 'nested'), { recursive: true })
    expect((await temps.list()).entries).toEqual([])
    await temps.list(scope)
    const { entries } = await temps.list(scope)
    expect(entries).toMatchObject([{ path: old, blocker: 'history' }])
    expect((await temps.clean(entries[0]!.id)).reason).toBe('temp-history')
    expect(rpcSchemas['worktrees.cleanTemp'].params.safeParse({ path: old }).success).toBe(false)
    expect((await temps.clean(old)).removed).toBe(false)
    expect(existsSync(old)).toBe(true)
    renameSync(old, old + '-saved')
    mkdirSync(old)
    expect((await temps.list()).entries[0]?.blocker).toBe('changed')
    await expect(temps.list('relative')).rejects.toMatchObject({ reason: 'temp-root-unavailable' })
  })
})
