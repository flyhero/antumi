import { DatabaseSync } from 'node:sqlite'
import { PEER_AUDIT_RETENTION_MS, RemoteWork } from '@antumi/protocol'
import { Rejection } from './rejection'

// The work a team's leader handed to a member on another node (FR-03/FR-06). One row per work; its
// ref is unique within its run, so a replayed dispatch never takes a work twice (防重放, FR-10).
export class RemoteWorkStore {
  private readonly db: DatabaseSync
  constructor(file: string, private readonly now: () => number = Date.now) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
  }
  close(): void { this.db.close() }
  list(squadRunId?: string): RemoteWork[] {
    const rows = squadRunId
      ? this.db.prepare('SELECT data FROM remote_works WHERE squad_run_id = ? ORDER BY rowid DESC').all(squadRunId)
      : this.db.prepare('SELECT data FROM remote_works ORDER BY rowid DESC').all()
    return rows.map((row) => RemoteWork.parse(JSON.parse(String(row.data))))
  }
  get(id: string): RemoteWork {
    const work = this.find(id)
    if (!work) throw new Rejection('remote-work-not-found', '远端工作不存在')
    return work
  }
  // Non-throwing read, for the idempotent dispatch's id check.
  find(id: string): RemoteWork | null {
    const row = this.db.prepare('SELECT data FROM remote_works WHERE id = ?').get(id)
    return row ? RemoteWork.parse(JSON.parse(String(row.data))) : null
  }
  // The work a run holds under one ref, whatever state it is in: the idempotent dispatch returns
  // the ref's record again — a settled one included, so a replayed dispatch returns it instead of
  // opening a second work whose save would overwrite the settled one (防重放, FR-10).
  forRef(squadRunId: string, ref: string): RemoteWork | null {
    const row = this.db.prepare('SELECT data FROM remote_works WHERE squad_run_id = ? AND ref = ? ORDER BY rowid DESC LIMIT 1').get(squadRunId, ref)
    return row ? RemoteWork.parse(JSON.parse(String(row.data))) : null
  }
  save(work: RemoteWork): RemoteWork {
    const parsed = RemoteWork.parse({ ...work, updatedAt: this.now() })
    this.db.prepare('INSERT INTO remote_works (id, squad_run_id, peer_id, ref, state, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET squad_run_id = excluded.squad_run_id, peer_id = excluded.peer_id, ref = excluded.ref, state = excluded.state, data = excluded.data')
      .run(parsed.id, parsed.squadRunId, parsed.peerId, parsed.ref, parsed.state, JSON.stringify(parsed))
    return parsed
  }
  patch(id: string, fields: Partial<RemoteWork>): RemoteWork {
    const work = RemoteWork.parse({ ...this.get(id), ...fields, updatedAt: this.now() })
    this.db.prepare('UPDATE remote_works SET state = ?, data = ? WHERE id = ?').run(work.state, JSON.stringify(work), id)
    return work
  }
  // The works still open, for the scheduler that retries and marks the lost (FR-06).
  open(): RemoteWork[] {
    return this.list().filter((work) => !['completed', 'failed', 'cancelled', 'delivered', 'autoConfirmed'].includes(work.state))
  }
  // Result cards share the audit trail's retention (FR-11, FR-10): settled works past the window go
  // away off the read path, while works still open are never pruned.
  prune(retentionMs: number = PEER_AUDIT_RETENTION_MS, now: number = this.now()): number {
    const cutoff = now - retentionMs
    const result = this.db.prepare(
      `DELETE FROM remote_works WHERE state IN ('completed', 'failed', 'cancelled', 'delivered', 'autoConfirmed')
       AND json_extract(data, '$.updatedAt') < ?`
    ).run(cutoff)
    return Number(result.changes ?? 0)
  }
}