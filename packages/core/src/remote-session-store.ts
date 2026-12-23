import { DatabaseSync } from 'node:sqlite'
import { PEER_AUDIT_RETENTION_MS } from '@antumi/protocol'

// The session an executor built for a dispatched work (docs/PRD 跨主机智能体团队, FR-03): one per
// ref under a run, so a ref already taken returns the session it made and the result can be read
// back from it when the work settles. Held on this node only — the initiator never sees it.
export type RemoteSession = {
  squadRunId: string
  ref: string
  conversationId: string
  workId: string | null
  baseHead: string | null
  createdAt: number
}

export class RemoteSessionStore {
  private readonly db: DatabaseSync
  constructor(file: string, private readonly now: () => number = Date.now) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
  }
  close(): void { this.db.close() }
  // The session a ref took under a run, null when the ref has not been taken.
  forRef(squadRunId: string, ref: string): RemoteSession | null {
    const row = this.db.prepare('SELECT conversation_id, work_id, base_head, created_at FROM remote_sessions WHERE squad_run_id = ? AND ref = ?').get(squadRunId, ref)
    if (!row) return null
    return { squadRunId, ref, conversationId: String(row.conversation_id), workId: row.work_id === null ? null : String(row.work_id), baseHead: row.base_head === null || row.base_head === undefined ? null : String(row.base_head), createdAt: Number(row.created_at) }
  }
  // Records the session a ref took, so the next dispatch under the same ref finds it.
  save(squadRunId: string, ref: string, conversationId: string, workId: string | null = null, baseHead: string | null = null): RemoteSession {
    const session: RemoteSession = { squadRunId, ref, conversationId, workId, baseHead, createdAt: this.now() }
    this.db.prepare(`INSERT INTO remote_sessions (squad_run_id, ref, conversation_id, work_id, base_head, created_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(squad_run_id, ref) DO UPDATE SET conversation_id = excluded.conversation_id, work_id = excluded.work_id, base_head = excluded.base_head`)
      .run(squadRunId, ref, conversationId, workId, baseHead, session.createdAt)
    return session
  }
  // Attaches the work a session runs, once the executor has registered it.
  attachWork(squadRunId: string, ref: string, workId: string): void {
    this.db.prepare('UPDATE remote_sessions SET work_id = ? WHERE squad_run_id = ? AND ref = ?').run(workId, squadRunId, ref)
  }
  list(squadRunId?: string): RemoteSession[] {
    const rows = squadRunId
      ? this.db.prepare('SELECT ref, conversation_id, work_id, base_head, created_at FROM remote_sessions WHERE squad_run_id = ?').all(squadRunId)
      : this.db.prepare('SELECT squad_run_id, ref, conversation_id, work_id, base_head, created_at FROM remote_sessions').all()
    return rows.map((row) => ({
      squadRunId: squadRunId ?? String(row.squad_run_id), ref: String(row.ref),
      conversationId: String(row.conversation_id), workId: row.work_id === null ? null : String(row.work_id),
      baseHead: row.base_head === null || row.base_head === undefined ? null : String(row.base_head),
      createdAt: Number(row.created_at)
    }))
  }
  // Sessions share the audit and result-card retention: one past the window goes, unless the work
  // it runs is still open or explicitly kept (FR-10/FR-11).
  prune(keep?: (session: RemoteSession) => boolean, retentionMs: number = PEER_AUDIT_RETENTION_MS, now: number = this.now()): number {
    const cutoff = now - retentionMs
    const stale = this.list().filter((session) => session.createdAt < cutoff && !keep?.(session))
    for (const session of stale) {
      this.db.prepare('DELETE FROM remote_sessions WHERE squad_run_id = ? AND ref = ?').run(session.squadRunId, session.ref)
    }
    return stale.length
  }
}