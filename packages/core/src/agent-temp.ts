import { randomUUID } from 'node:crypto'
import type { Dir } from 'node:fs'
import { lstat, mkdir, opendir, readFile, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { AgentTemp, PROCESS_OWNER_ENV, type WorktreeCleanResult } from '@antumi/protocol'
import { withoutEnv, type SessionInfo } from '@antumi/protocol/node'
import { directoryIdentity } from './directory-identity'
import { execFileAsync } from './hidden-exec'
import { realOrPlanned, within } from './delegation-scope'
import { Rejection } from './rejection'
import type { WorktreeRoots } from './worktree-roots'

const Stored = AgentTemp.omit({ blocker: true, size: true, counting: true }).extend({ root: z.string(), identity: z.string(), idle: z.number(), boot: z.string().nullable() })
type Stored = z.infer<typeof Stored>
const VARIABLES = ['TEMP', 'TMP', 'TMPDIR']
const HISTORY_LIMIT = 128
const MAX_HISTORY = 512

// A change of kernel boot session rules out even a detached grandchild. Neither
// a daemon restart nor the passage of time proves that. No probe at startup.
async function bootSession(): Promise<string | null> {
  if (process.platform === 'win32') {
    if (!process.env.SystemRoot || !path.isAbsolute(process.env.SystemRoot)) return null
    const exe = path.join(process.env.SystemRoot, 'System32', 'wevtutil.exe')
    const { stdout } = await execFileAsync(exe, ['qe', 'System', '/q:*[System[Provider[@Name="Microsoft-Windows-Kernel-General"] and EventID=12]]', '/c:1', '/rd:true', '/f:xml'], { timeout: 3000 })
    const started = stdout.match(/<Data Name=['"]StartTime['"]>([^<]+)<\/Data>/)?.[1]
    return started && Number.isFinite(Date.parse(started)) ? 'windows/' + started : null
  }
  const value = process.platform === 'linux' ? await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
    : process.platform === 'darwin' ? (await execFileAsync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])).stdout : ''
  return z.string().uuid().safeParse(value.trim()).success ? process.platform + '/' + value.trim() : null
}

export function activeTempFolders(
  store: { activeFolders(tasks: string[], chats: string[]): string[] },
  terminals: { activeFolders(): string[] },
  conversations: { startingFolders(): string[]; startingChatIds(): string[] },
  tasks: { startingTaskIds(): string[] },
  squads: { startingTaskIds(): string[] }
): string[] {
  return [...terminals.activeFolders(), ...conversations.startingFolders(),
    ...store.activeFolders([...tasks.startingTaskIds(), ...squads.startingTaskIds()], conversations.startingChatIds())]
}

export type TempPage = { entries: AgentTemp[]; truncated: boolean; next?: number; full?: boolean }

export class AgentTemps {
  private readonly db: DatabaseSync
  private readonly live = new Set<string>()
  private readonly removing = new Set<string>()
  private readonly starting = new Set<string>()
  private readonly earlyExits = new Map<string, boolean>()
  private recovery?: Promise<void>
  private closing = false
  private restoring = false
  private generation = 0
  private kernel?: string | null
  private boot?: Promise<string | null>
  private cursor?: { root: string; identity: string; dir: Dir }
  private discovering = false

  constructor(
    file: string,
    readonly roots: WorktreeRoots,
    private readonly changed: () => void,
    private readonly active: () => readonly string[] = () => [],
    private readonly readBoot: () => Promise<string | null> = bootSession,
    private readonly pageSize = HISTORY_LIMIT
  ) {
    this.db = new DatabaseSync(file)
  }

  onRemoved?: (dir: string, history?: boolean) => void

  async stop(): Promise<void> {
    this.closing = true
    await this.recovery
    this.close()
  }

  close(): void {
    this.closing = true
    void this.cursor?.dir.close().catch(() => {})
    this.db.close()
  }

  private currentBoot(): Promise<string | null> {
    return this.boot ??= this.readBoot().catch(() => null).then((value) => this.kernel = value)
  }

  private async activeDirs(): Promise<string[]> {
    const folders = this.active()
    const result = new Set(folders)
    for (const dir of folders) result.add(await realOrPlanned(dir).catch(() => dir))
    return [...result]
  }

  async prepare(agent: string, env: Record<string, string>, unsetEnv: string[] = []) {
    const root = this.roots.current()
    const id = randomUUID()
    const dir = path.join(root, id)
    if (root === this.roots.defaultRoot) {
      if (!await directoryIdentity(path.dirname(root))) throw new Rejection('temp-root-unavailable', root)
      try {
        await mkdir(root, { mode: 0o700 })
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw new Rejection('temp-root-unavailable', root)
      }
    }
    const boot = await this.currentBoot()
    const parent = await directoryIdentity(root)
    if (!parent || path.dirname(root) === root) throw new Rejection('temp-root-unavailable', root)
    await mkdir(dir, { mode: 0o700 })
    const identity = await directoryIdentity(dir)
    if (!identity?.startsWith(parent + '/')) throw new Rejection('temp-root-unavailable', root)
    try {
      this.db.prepare('INSERT INTO agent_temp (id,path,root,identity,agent,owner,createdAt,boot) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, dir, root, identity, agent, env[PROCESS_OWNER_ENV] ?? null, Date.now(), boot)
    } catch (error) {
      if (await directoryIdentity(dir) === identity) await rmdir(dir).catch(() => {})
      throw error
    }
    this.starting.add(id)
    this.changed()
    return {
      tempId: id, unsetEnv: [...new Set([...unsetEnv, ...VARIABLES])],
      env: { ...withoutEnv(env, VARIABLES), TEMP: dir, TMP: dir, TMPDIR: dir }
    }
  }

  // A lost reply does not prove the launch failed. A newer daemon also
  // remembers tempId, so reconnect can bind the session even in that gap.
  started(id: string, sessionId: string | null, refused = false): void {
    this.starting.delete(id)
    if (sessionId) {
      this.db.prepare('UPDATE agent_temp SET sessionId=? WHERE id=? AND endedAt IS NULL').run(sessionId, id)
      this.live.add(sessionId)
      const idle = this.earlyExits.get(sessionId)
      if (this.earlyExits.delete(sessionId)) this.exit(sessionId, idle)
    } else if (refused) {
      this.finish(id)
    }
    if (!this.starting.size) this.earlyExits.clear()
  }

  disconnected(): void {
    this.generation++
    this.restoring = true
    this.live.clear()
  }

  private idle(row: Stored): boolean {
    if (this.restoring || this.starting.has(row.id) || (row.sessionId && this.live.has(row.sessionId))) return false
    if (row.idle === 1 || row.idle === 2) return true
    const current = this.kernel
    if (!current || !row.boot || current === row.boot || current.split('/')[0] !== row.boot.split('/')[0]) return false
    return !current.startsWith('windows/') || Date.parse(current.slice(8)) > row.createdAt
  }

  // Check the registry, including launches outside the loaded pages. A history
  // entry records discovery only and confers no ownership.
  protects(dir: string): boolean {
    const parents = []
    for (let at = dir; ; at = path.dirname(at)) {
      parents.push(at)
      if (path.dirname(at) === at) break
    }
    const prefix = dir + path.sep
    const end = dir + String.fromCharCode(path.sep.charCodeAt(0) + 1)
    const rows = this.db.prepare(`SELECT * FROM agent_temp WHERE agent IS NOT NULL AND
      path COLLATE NOCASE IN (SELECT value FROM json_each(?))
      UNION ALL SELECT * FROM agent_temp WHERE agent IS NOT NULL AND
      path COLLATE NOCASE >= ? AND path COLLATE NOCASE < ?`)
    for (const data of rows.iterate(JSON.stringify(parents), prefix, end)) {
      if (!this.idle(Stored.parse(data))) return true
    }
    return false
  }

  reconcile(sessions: readonly SessionInfo[]): void {
    for (const { sessionId, tempId, exited, tempIdle } of sessions) {
      if (tempId) this.db.prepare('UPDATE agent_temp SET sessionId=? WHERE id=? AND sessionId IS NULL AND endedAt IS NULL AND agent IS NOT NULL').run(sessionId, tempId)
      if (exited) this.exit(sessionId, tempIdle)
      else this.live.add(sessionId)
    }
  }

  async restore(sessions: readonly SessionInfo[], restoreUsers: () => Promise<void>, reconcileTerminals?: (sessions: readonly SessionInfo[]) => void): Promise<boolean> {
    const generation = ++this.generation
    this.restoring = true
    this.reconcile(sessions)
    await restoreUsers()
    if (generation !== this.generation || this.closing) return false
    reconcileTerminals?.(sessions)
    this.restoring = false
    void this.recover()
    return true
  }

  // Called after daemon and terminal restoration. A persisted rowid cursor
  // keeps nonempty directories from starving later launches across restarts.
  recover(): Promise<void> {
    return this.recovery ??= this.sweep().catch((error) => console.error('[antumi-core] temporary folders', error))
  }

  private async sweep(): Promise<void> {
    const limit = Math.min(16, this.pageSize)
    const rows = this.db.prepare(`SELECT rowid AS position,id,agent FROM agent_temp
      WHERE rowid>(SELECT position FROM agent_temp_sweep) ORDER BY rowid LIMIT ?`).all(limit + 1)
    const advance = this.db.prepare('UPDATE agent_temp_sweep SET position=?')
    const active = rows.some((row) => row.agent) ? await this.activeDirs() : []
    for (const row of rows.slice(0, limit)) {
      if (this.closing) return
      if (row.agent && (await this.clean(String(row.id), true, active)).removed) this.changed()
      advance.run(Number(row.position))
    }
    if (rows.length <= limit) advance.run(0)
  }

  exit(sessionId: string, idle = false): void {
    this.live.delete(sessionId)
    const row = this.db.prepare('SELECT id FROM agent_temp WHERE sessionId=? AND idle=0').get(sessionId)
    if (row && idle) this.finish(String(row.id))
    else if (row) {
      this.db.prepare('UPDATE agent_temp SET endedAt=COALESCE(endedAt,?) WHERE id=?').run(Date.now(), String(row.id))
      this.changed()
    } else if (this.starting.size) this.earlyExits.set(sessionId, idle)
  }

  private finish(id: string): void {
    this.db.prepare('UPDATE agent_temp SET endedAt=?,idle=1 WHERE id=?').run(Date.now(), id)
    if (!this.restoring) void this.clean(id).catch((error) => console.error('[antumi-core] temp cleanup', error))
  }

  private async blocker(row: Stored, active: readonly string[]): Promise<AgentTemp['blocker']> {
    if (path.dirname(row.path) !== row.root || await directoryIdentity(row.path) !== row.identity) return 'changed'
    if (!row.agent) return 'history'
    if (this.restoring || this.starting.has(row.id) || (row.sessionId && this.live.has(row.sessionId)) || active.some((dir) => within(row.path, dir))) return 'active'
    if (row.boot && !this.idle(row)) await this.currentBoot()
    if (!this.idle(row)) return 'unconfirmed'
    if (row.path !== path.join(row.root, row.id) || !z.string().uuid().safeParse(row.id).success) return 'changed'
    try {
      const dir = await opendir(row.path)
      try { return await dir.read() ? 'contents' : null } finally { await dir.close() }
    } catch {
      return 'unavailable'
    }
  }

  async clean(id: string, automatic = false, snapshot?: readonly string[]): Promise<WorktreeCleanResult> {
    const data = this.db.prepare('SELECT * FROM agent_temp WHERE id=?').get(id)
    if (!data || this.removing.has(id)) return { path: '', removed: false, reason: 'temp-unavailable' }
    const row = Stored.parse(data)
    const kept = (why: string) => ({ path: row.path, removed: false, reason: 'temp-' + why })
    this.removing.add(id)
    try {
      if (await this.alreadyRemoved(row)) return this.forgetRemoved(row)
      const blocker = await this.blocker(row, snapshot ?? await this.activeDirs())
      if (blocker) return kept(blocker)
      const active = new Set(await this.activeDirs())
      if (await directoryIdentity(row.path) !== row.identity) return kept('changed')
      if (!this.idle(row) || [...active].some((dir) => within(row.path, dir)) ||
          this.active().some((dir) => !active.has(dir))) return kept('active')
      // Persist intent before rmdir. A failed DELETE can then be retried after restart.
      this.db.prepare('UPDATE agent_temp SET idle=2 WHERE id=?').run(id)
      await rmdir(row.path)
      return this.forgetRemoved(row)
    } catch {
      return kept('unavailable')
    } finally {
      this.removing.delete(id)
      if (!automatic) this.changed()
    }
  }

  private async alreadyRemoved(row: Stored): Promise<boolean> {
    return row.idle === 2 && !!row.agent && path.join(row.root, row.id) === row.path &&
      await directoryIdentity(row.root) === row.identity.slice(0, row.identity.lastIndexOf('/')) &&
      await lstat(row.path).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  }

  private forgetRemoved(row: Stored): WorktreeCleanResult {
    this.db.prepare('DELETE FROM agent_temp WHERE id=? AND idle=2').run(row.id)
    this.onRemoved?.(row.path)
    return { path: row.path, removed: true, reason: null }
  }

  identity(id: string): string | undefined {
    const identity = this.db.prepare('SELECT identity FROM agent_temp WHERE id=?').get(id)?.identity
    return typeof identity === 'string' ? identity : undefined
  }

  forgetHistory(id: string): boolean {
    const removed = this.db.prepare('DELETE FROM agent_temp WHERE id=? AND agent IS NULL RETURNING path').get(id)
    if (!removed) return false
    this.onRemoved?.(String(removed.path), true)
    this.changed()
    return true
  }

  // Keep one bounded cursor so continuation never has to walk the previous pages.
  private async discover(root: string, resume: boolean): Promise<{ truncated: boolean; full?: boolean }> {
    const identity = await directoryIdentity(root)
    if (path.dirname(root) === root || !identity) throw new Rejection('temp-root-unavailable', root)
    if (this.discovering) throw new Rejection('temp-unavailable')
    this.discovering = true
    try {
      if (!resume || this.cursor?.root !== root || this.cursor.identity !== identity) {
        await this.cursor?.dir.close().catch(() => {})
        this.cursor = { root, identity, dir: await opendir(root) }
      }
      let remaining = MAX_HISTORY - Number(this.db.prepare('SELECT count(*) AS n FROM agent_temp WHERE agent IS NULL').get()?.n)
      const insert = this.db.prepare('INSERT OR IGNORE INTO agent_temp (id,path,root,identity,createdAt) VALUES (?,?,?,?,?)')
      for (let i = 0; i < this.pageSize; i++) {
        if (remaining <= 0) return { truncated: true, full: true }
        const entry = await this.cursor.dir.read()
        if (!entry) {
          await this.cursor.dir.close()
          this.cursor = undefined
          return { truncated: false }
        }
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        const dir = path.join(root, entry.name)
        const child = await directoryIdentity(dir)
        if (child?.startsWith(identity + '/')) remaining -= Number(insert.run(randomUUID(), dir, root, child, Date.now()).changes)
      }
      return { truncated: true }
    } finally {
      this.discovering = false
    }
  }

  async list(scope?: string, resume = false, before = Number.MAX_SAFE_INTEGER, id?: string): Promise<TempPage> {
    const page = scope ? await this.discover(scope, resume) : { truncated: false }
    const entries: AgentTemp[] = []
    const active = await this.activeDirs()
    const rows = id ? this.db.prepare('SELECT rowid AS position,* FROM agent_temp WHERE id=?').all(id)
      : this.db.prepare('SELECT rowid AS position,* FROM agent_temp WHERE rowid<? ORDER BY rowid DESC LIMIT ?').all(before, this.pageSize + 1)
    for (const data of rows.slice(0, this.pageSize)) {
      const row = Stored.parse(data)
      if (await this.alreadyRemoved(row)) {
        try { this.forgetRemoved(row); continue } catch { /* Retry next time. */ }
      }
      const blocker = await this.blocker(row, active)
      entries.push(AgentTemp.parse({ ...row, blocker, size: blocker === null ? 0 : null }))
    }
    const next = rows.length > this.pageSize ? Number(rows[this.pageSize - 1]?.position) : undefined
    return { entries, ...page, next }
  }
}
