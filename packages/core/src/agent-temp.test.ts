import { readdirSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROCESS_OWNER_ENV, rpcSchemas } from '@antumi/protocol'
import { ConversationStore } from './conversation-store'
import { applyLegacyMigrations } from './legacy-database'
import { activeTempFolders, AgentTemps } from './agent-temp'
import { MIGRATIONS, TaskStore } from './task-store'
import { WorktreeService } from './worktree-service'
import { WorktreeRoots } from './worktree-roots'

describe('agent temp ownership', () => {
  let home: string
  let file: string
  let selected: string | null
  let temps: AgentTemps
  let changes: number
  let active: string | undefined
  let boot = 'linux/first'
  const open = () => new AgentTemps(file, new WorktreeRoots(path.join(home, 'temp'), { picked: () => selected }), () => changes++, () => active ? [active] : [], async () => boot)
  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'agent-temp-')))
    file = path.join(home, 'test.db')
    new TaskStore(file).close()
    boot = 'linux/first'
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
    temps.reconcile([{ sessionId: 'one', exited: false, exitCode: null }, { sessionId: 'two', tempId: second.tempId, tempIdle: true, exited: true, exitCode: 1 }])
    await expect.poll(() => existsSync(second.env.TEMP)).toBe(false)
    expect((await temps.list()).entries).toMatchObject([{ agent: 'claude', owner: 'stage', blocker: 'active' }])
    temps.exit('one', true)
    await expect.poll(() => existsSync(first.env.TEMP)).toBe(false)
  })

  it('protects an empty folder still used by another terminal', async () => {
    const launch = await temps.prepare('codex', {})
    active = launch.env.TEMP
    temps.started(launch.tempId, 'session')
    temps.exit('session', true)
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
    temps = new AgentTemps(file, new WorktreeRoots(path.join(link, 'temp')), () => {}, undefined, async () => null)
    await expect(temps.prepare('codex', {})).rejects.toMatchObject({ reason: 'temp-root-unavailable' })
    expect(existsSync(path.join(target, 'temp'))).toBe(false)
  })

  it('handles exit before the reply and explicit launch refusal', async () => {
    const early = await temps.prepare('codex', {})
    temps.exit('early', true)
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
    temps.exit('one', true)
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
    temps.exit('one', true)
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

  it('keeps an exited parent unconfirmed across reconnect until idle is proven', async () => {
    const { tempId, env } = await temps.prepare('codex', {})
    temps.exit('early')
    temps.started(tempId, 'early')
    temps.disconnected()
    const session = { sessionId: 'early', tempId, exited: true, exitCode: 0 }
    await temps.restore([session], async () => {})
    await temps.recover()
    expect((await temps.clean(tempId)).reason).toBe('temp-unconfirmed')
    expect(existsSync(env.TEMP)).toBe(true)
    temps.close()
    temps = open()
    expect((await temps.list()).entries[0]?.blocker).toBe('unconfirmed')
    temps.reconcile([{ ...session, tempIdle: true }])
    await expect.poll(() => existsSync(env.TEMP)).toBe(false)
  })

  it('upgrades the upstream archived_apart schema without replaying the archive change', () => {
    const previous = path.join(home, 'upstream.db')
    const raw = new DatabaseSync(previous)
    const archive = MIGRATIONS.findIndex((sql) => sql.includes('ADD COLUMN archived_apart'))
    applyLegacyMigrations(raw, MIGRATIONS.slice(0, archive + 1))
    raw.close()
    new TaskStore(previous).close()
    const reopened = new DatabaseSync(previous)
    try {
      expect(reopened.prepare('PRAGMA user_version').get()?.user_version).toBe(MIGRATIONS.length)
      expect(reopened.prepare('SELECT position FROM agent_temp_sweep').get()?.position).toBe(0)
      expect(reopened.prepare('SELECT * FROM agent_temp').all()).toEqual([])
    } finally { reopened.close() }
  })

  it('restores an earlier storage database and advances one bounded recovery page per core', async () => {
    temps.close()
    const db = new DatabaseSync(file)
    db.exec(`DROP INDEX active_terminal_folders; DROP INDEX open_conversation_paths; DROP INDEX managed_temp_paths; DROP TABLE agent_temp_sweep;
      ALTER TABLE conversations DROP COLUMN archived_apart;
      PRAGMA user_version = ${MIGRATIONS.length - 3}`)
    db.close()
    new TaskStore(file).close()
    const restart = () => new AgentTemps(file, new WorktreeRoots(path.join(home, 'temp')), () => {}, () => active ? [active] : [], async () => boot, 2)
    temps = restart()
    const first = await temps.prepare('codex', {})
    writeFileSync(path.join(first.env.TEMP, 'keep'), 'data')
    const second = await temps.prepare('codex', {})
    temps.started(second.tempId, 'parent')
    temps.exit('parent')
    const third = await temps.prepare('codex', {})
    const fourth = await temps.prepare('codex', {})
    temps.close()
    boot = 'linux/reboot'
    temps = restart()
    const recover = vi.spyOn(temps, 'recover')
    await temps.restore([], async () => {
      expect(recover).not.toHaveBeenCalled()
      active = fourth.env.TEMP
    })
    expect(recover).toHaveBeenCalledOnce()
    await temps.recover()
    expect([first, second, third, fourth].map((entry) => existsSync(entry.env.TEMP))).toEqual([true, false, true, true])
    temps.close()
    temps = restart()
    await temps.recover()
    expect([first, second, third, fourth].map((entry) => existsSync(entry.env.TEMP))).toEqual([true, false, false, true])
  })

  it('checks both sides of a registered launch boundary independently of discovery pages', async () => {
    const launch = await temps.prepare('codex', {})
    const dir = launch.env.TEMP
    expect(temps.protects(dir)).toBe(true)
    temps.started(launch.tempId, 'running')
    expect(temps.protects(path.dirname(dir))).toBe(true)
    temps.exit('running')
    expect(temps.protects(dir + '-other')).toBe(false)
    temps.close()
    temps = new AgentTemps(file, new WorktreeRoots(path.dirname(dir)), () => {}, undefined, async () => boot, 1)
    await temps.prepare('codex', {})
    expect((await temps.list()).entries.some((row) => row.path === dir)).toBe(false)
    expect(temps.protects(path.join(dir, 'checkout'))).toBe(true)
    const db = new DatabaseSync(file)
    db.prepare('UPDATE agent_temp SET agent=NULL WHERE id=?').run(launch.tempId)
    db.close()
    expect(temps.protects(dir)).toBe(false)
  })

  it('defers exit cleanup until restored users include persisted projects, references and concurrent starts', async () => {
    const launches: Awaited<ReturnType<AgentTemps['prepare']>>[] = []
    for (let i = 0; i < 6; i++) launches.push(await temps.prepare('codex', {}))
    const dirs = launches.map((launch) => launch.env.TEMP)
    temps.close()
    const chats = new ConversationStore(file)
    const chat = chats.create('claude', dirs[0]!, [dirs[0]!, dirs[1]!], launches[0]!.tempId)
    chats.setReferencePaths(chat.id, [dirs[2]!])
    chats.close()
    boot = 'linux/reboot'
    const store = new TaskStore(file)
    const starts: string[] = []
    const terminals = { activeFolders: () => starts.slice(0, 1) }
    const conversations = { startingChatIds: () => [], startingFolders: () => starts.slice(1) }
    const tasks = { startingTaskIds: () => [] }
    temps = new AgentTemps(file, new WorktreeRoots(path.join(home, 'temp')), () => {},
      () => activeTempFolders(store, terminals, conversations, tasks, tasks), async () => boot)
    try {
      await temps.restore([{ sessionId: 'old', tempId: launches[3]!.tempId, exited: true, tempIdle: true, exitCode: 0 }], async () => {
        expect((await temps.clean(launches[3]!.tempId)).reason).toBe('temp-active')
        starts.push(dirs[3]!, path.join(dirs[4]!, 'planned'))
      })
      await temps.recover()
      expect(dirs.map((dir) => existsSync(dir))).toEqual([true, true, true, true, true, false])
    } finally { store.close() }
  })

  it('accepts a different kernel boot session for an ordinary launch, never just a new core', async () => {
    const { tempId, env } = await temps.prepare('codex', {})
    temps.started(tempId, 'normal')
    temps.exit('normal')
    await temps.recover()
    expect((await temps.clean(tempId)).reason).toBe('temp-unconfirmed')
    temps.close()
    boot = 'linux/second'
    temps = open()
    expect((await temps.clean(tempId)).removed).toBe(true)
    expect(existsSync(env.TMP)).toBe(false)
  })

  it('rolls back an empty unregistered directory and retries a failed database delete', async () => {
    const db = new DatabaseSync(file)
    try {
      db.exec("CREATE TRIGGER refuse BEFORE INSERT ON agent_temp BEGIN SELECT RAISE(ABORT,'failed'); END")
      await expect(temps.prepare('codex', {})).rejects.toThrow()
      expect(readdirSync(path.join(home, 'temp'))).toEqual([])
      db.exec("DROP TRIGGER refuse; CREATE TRIGGER refuse BEFORE DELETE ON agent_temp BEGIN SELECT RAISE(ABORT,'failed'); END")
      const launch = await temps.prepare('codex', {})
      temps.started(launch.tempId, null, true)
      await expect.poll(() => changes).toBe(2)
      expect(existsSync(launch.env.TEMP)).toBe(false)
      db.exec('DROP TRIGGER refuse')
      expect((await temps.clean(launch.tempId)).removed).toBe(true)
      expect((await temps.list()).entries).toEqual([])
    } finally { db.close() }
  })

  it('continues from the discovery cursor, pages the registry and forgets history without touching disk', async () => {
    temps.close()
    temps = new AgentTemps(file, new WorktreeRoots(path.join(home, 'temp')), () => {}, () => [], async () => boot, 2)
    const scope = path.join(home, 'scope')
    mkdirSync(scope)
    for (let i = 0; i < 3; i++) mkdirSync(path.join(scope, String(i)))
    const first = await temps.list(scope)
    expect(first.entries).toHaveLength(2)
    expect(first.truncated).toBe(true)
    const second = await temps.list(scope, true)
    expect(second.truncated).toBe(false)
    expect(second.next).toBeTruthy()
    const tail = await temps.list(undefined, false, second.next)
    expect(new Set([...second.entries, ...tail.entries].map((row) => row.id)).size).toBe(3)
    const row = tail.entries[0]!
    expect(temps.forgetHistory(row.id)).toBe(true)
    expect(existsSync(row.path)).toBe(true)
    expect(temps.forgetHistory((await temps.prepare('codex', {})).tempId)).toBe(false)
  })

  it('caps cumulative history and takes one active-folder snapshot per page', async () => {
    const db = new DatabaseSync(file)
    try {
      db.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<511) INSERT INTO agent_temp(id,path,root,identity,createdAt) SELECT n, 'missing-'||n, '.', 'unknown', n FROM seq")
    } finally { db.close() }
    temps.close()
    let reads = 0
    temps = new AgentTemps(file, new WorktreeRoots(path.join(home, 'temp')), () => {}, () => { reads++; return [] }, async () => boot)
    const scope = path.join(home, 'scope')
    mkdirSync(scope)
    for (const name of ['one', 'two']) mkdirSync(path.join(scope, name))
    const result = await temps.list(scope)
    expect(result.entries.length).toBe(128)
    expect(result.full).toBe(true)
    expect(reads).toBe(1)
    const first = result.entries[0]!
    expect(temps.forgetHistory(first.id)).toBe(true)
    await temps.list()
    const next = await temps.list(scope, true)
    expect(next.entries[0]?.path).not.toBe(first.path)
    expect(path.dirname(next.entries[0]!.path)).toBe(scope)
    expect(existsSync(first.path)).toBe(true)
  })

  it('retires a forgotten history count and re-registers only the requested row', async () => {
    const scope = path.join(home, 'scope')
    mkdirSync(scope)
    for (const name of ['a', 'b']) {
      mkdirSync(path.join(scope, name))
      writeFileSync(path.join(scope, name, 'item'), 'test')
    }
    const [first] = (await temps.list(scope)).entries
    const notify = vi.fn()
    const service = new WorktreeService(home, { list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {} },
      notify, undefined, undefined, undefined, undefined, temps, 1)
    try {
      const page = await service.listTemps(undefined, false, undefined, true, first!.id)
      expect(page.entries).toHaveLength(1)
      const measurementId = page.entries[0]!.measurementId!
      expect(temps.forgetHistory(first!.id)).toBe(true)
      expect(notify).toHaveBeenCalledWith([expect.objectContaining({ measurementId, expired: true })])
      expect(await service.continueSizes([measurementId])).toEqual([])
      expect(existsSync(first!.path)).toBe(true)
    } finally { await service.close() }
  })

  it('resumes a managed folder after a single-entry budget and a page listing', async () => {
    const launch = await temps.prepare('codex', {})
    writeFileSync(path.join(launch.env.TEMP, 'one'), 'first')
    writeFileSync(path.join(launch.env.TEMP, 'two'), 'second')
    const notify = vi.fn()
    const service = new WorktreeService(home, { list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {} },
      notify, undefined, undefined, undefined, undefined, temps, 1)
    try {
      const [entry] = (await service.listTemps()).entries
      await expect.poll(() => notify.mock.calls.length).toBe(1)
      const ids = [entry!.measurementId!]
      expect((await service.listTemps()).entries[0]).toMatchObject({ scanned: 1, counting: false, measurementDeferred: true })
      expect((await service.continueSizes(ids))[0]?.scanned).toBe(2)
      expect((await service.continueSizes(ids))[0]?.size).toBeGreaterThan(0)
      expect((await service.listTemps()).entries[0]?.measurementDeferred).toBeUndefined()
    } finally { await service.close() }
  })

  it('caches unknown measurements across legacy list notifications and retries on refresh', async () => {
    const missing = path.join(home, 'absent')
    const launch = await temps.prepare('codex', {})
    const [entry] = (await temps.list()).entries
    vi.spyOn(temps, 'list').mockImplementation(async () => ({ truncated: false, entries: [{ ...entry!, path: missing }] }))
    const notify = vi.fn()
    const service = new WorktreeService(home, { list: () => [], inUse: async () => new Set(), releaseAgent: async () => {}, forgetWorktree: () => {} },
      notify, undefined, undefined, undefined, undefined, temps)
    expect((await service.listTemps()).entries[0]?.counting).toBe(true)
    await expect.poll(() => notify.mock.calls.length).toBe(1)
    expect((await service.listTemps()).entries[0]).toMatchObject({ size: null, counting: false })
    // A different directory at that path must never inherit the original identity.
    mkdirSync(missing)
    expect((await service.listTemps()).entries[0]?.counting).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)
    await service.listTemps(undefined, false, undefined, true)
    await expect.poll(() => notify.mock.calls.length).toBe(2)
    expect((await service.listTemps()).entries[0]).toMatchObject({ size: null, measurementUnsafe: true })
    expect(existsSync(launch.env.TEMP)).toBe(true)
  })
})
