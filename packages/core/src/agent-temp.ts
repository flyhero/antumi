import { randomUUID } from 'node:crypto'
import { mkdir, opendir, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { AgentTemp, PROCESS_OWNER_ENV, type WorktreeCleanResult } from '@antumi/protocol'
import { withoutEnv, type SessionInfo } from '@antumi/protocol/node'
import { directoryIdentity } from './directory-identity'
import { Rejection } from './rejection'
import type { WorktreeRoots } from './worktree-roots'

const Stored = AgentTemp.omit({ blocker: true, size: true, counting: true }).extend({ root: z.string(), identity: z.string() })
type Stored = z.infer<typeof Stored>
const VARIABLES = ['TEMP', 'TMP', 'TMPDIR']
const HISTORY_LIMIT = 128

export class AgentTemps {
  private readonly db: DatabaseSync
  private readonly live = new Set<string>()
  private readonly removing = new Set<string>()
  private readonly starting = new Set<string>()
  private readonly earlyExits = new Set<string>()

  constructor(
    file: string,
    readonly roots: WorktreeRoots,
    private readonly changed: () => void,
    private readonly inUse: (dir: string) => boolean = () => false
  ) {
    this.db = new DatabaseSync(file)
  }

  close(): void { this.db.close() }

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
    const parent = await directoryIdentity(root)
    if (!parent || path.dirname(root) === root) throw new Rejection('temp-root-unavailable', root)
    await mkdir(dir, { mode: 0o700 })
    const identity = await directoryIdentity(dir)
    if (!identity?.startsWith(parent + '/')) throw new Rejection('temp-root-unavailable', root)
    this.db.prepare('INSERT INTO agent_temp (id,path,root,identity,agent,owner,createdAt) VALUES (?,?,?,?,?,?,?)')
      .run(id, dir, root, identity, agent, env[PROCESS_OWNER_ENV] ?? null, Date.now())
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
      if (this.earlyExits.delete(sessionId)) this.exit(sessionId)
    } else if (refused) {
      this.finish(id)
    }
    if (!this.starting.size) this.earlyExits.clear()
  }

  disconnected(): void { this.live.clear() }

  reconcile(sessions: readonly SessionInfo[]): void {
    for (const { sessionId, tempId, exited } of sessions) {
      if (tempId) this.db.prepare('UPDATE agent_temp SET sessionId=? WHERE id=? AND sessionId IS NULL AND endedAt IS NULL AND agent IS NOT NULL').run(sessionId, tempId)
      if (exited) this.exit(sessionId)
      else this.live.add(sessionId)
    }
  }

  exit(sessionId: string): void {
    this.live.delete(sessionId)
    const row = this.db.prepare('SELECT id FROM agent_temp WHERE sessionId=? AND endedAt IS NULL').get(sessionId)
    if (row) this.finish(String(row.id))
    else if (this.starting.size) this.earlyExits.add(sessionId)
  }

  private finish(id: string): void {
    this.db.prepare('UPDATE agent_temp SET endedAt=? WHERE id=?').run(Date.now(), id)
    void this.clean(id).catch((error) => console.error('[antumi-core] temp cleanup', error))
  }

  private async blocker(row: Stored): Promise<AgentTemp['blocker']> {
    if (path.dirname(row.path) !== row.root || await directoryIdentity(row.path) !== row.identity) return 'changed'
    if (!row.agent) return 'history'
    if (this.starting.has(row.id) || (row.sessionId && this.live.has(row.sessionId)) || this.inUse(row.path)) return 'active'
    if (row.endedAt === null) return 'unconfirmed'
    if (row.path !== path.join(row.root, row.id) || !z.string().uuid().safeParse(row.id).success) return 'changed'
    try {
      const dir = await opendir(row.path)
      try { return await dir.read() ? 'contents' : null } finally { await dir.close() }
    } catch {
      return 'unavailable'
    }
  }

  async clean(id: string): Promise<WorktreeCleanResult> {
    const data = this.db.prepare('SELECT * FROM agent_temp WHERE id=?').get(id)
    if (!data || this.removing.has(id)) return { path: '', removed: false, reason: 'temp-unavailable' }
    const row = Stored.parse(data)
    const kept = (why: string) => ({ path: row.path, removed: false, reason: 'temp-' + why })
    this.removing.add(id)
    try {
      const blocker = await this.blocker(row)
      if (blocker) return kept(blocker)
      if (await directoryIdentity(row.path) !== row.identity) return kept('changed')
      if ((row.sessionId && this.live.has(row.sessionId)) || this.inUse(row.path)) return kept('active')
      await rmdir(row.path)
      this.db.prepare('DELETE FROM agent_temp WHERE id=?').run(id)
      return { path: row.path, removed: true, reason: null }
    } catch {
      return kept('unavailable')
    } finally {
      this.removing.delete(id)
      this.changed()
    }
  }

  // User-selected, immediate children only. No name or marker grants ownership.
  private async discover(root: string): Promise<boolean> {
    if (path.dirname(root) === root || !await directoryIdentity(root)) throw new Rejection('temp-root-unavailable', root)
    let visited = 0
    const insert = this.db.prepare('INSERT OR IGNORE INTO agent_temp (id,path,root,identity,createdAt) VALUES (?,?,?,?,?)')
    for await (const entry of await opendir(root)) {
      if (++visited > HISTORY_LIMIT) return true
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const dir = path.join(root, entry.name)
      const identity = await directoryIdentity(dir)
      if (identity) insert.run(randomUUID(), dir, root, identity, Date.now())
    }
    return false
  }

  async list(scope?: string): Promise<{ entries: AgentTemp[]; truncated: boolean }> {
    const truncated = scope ? await this.discover(scope) : false
    const entries: AgentTemp[] = []
    for (const data of this.db.prepare('SELECT * FROM agent_temp ORDER BY createdAt DESC').all()) {
      const row = Stored.parse(data)
      const blocker = await this.blocker(row)
      entries.push(AgentTemp.parse({ ...row, blocker, size: blocker === null ? 0 : null }))
    }
    return { entries, truncated }
  }
}
