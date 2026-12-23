import { DatabaseSync } from 'node:sqlite'
import { RemoteWorkWait } from '@antumi/protocol'
import { Rejection } from './rejection'

// The wait/timeout state of a remote work (docs/PRD 跨主机智能体团队, 十节): persisted so a wait
// that was open before a restart still expires or auto-confirms on this node's next sweep, and so
// the desktop's node-activity page can show a card that was opened while it was closed.
export class RemoteWorkWaitStore {
  private readonly db: DatabaseSync
  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`CREATE TABLE IF NOT EXISTS remote_work_waits (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      state TEXT NOT NULL,
      data TEXT NOT NULL
    )`)
    this.db.exec('CREATE INDEX IF NOT EXISTS remote_work_waits_work ON remote_work_waits (work_id)')
  }
  close(): void { this.db.close() }

  save(wait: RemoteWorkWait): RemoteWorkWait {
    const parsed = RemoteWorkWait.parse(wait)
    this.db.prepare('INSERT INTO remote_work_waits (id, work_id, state, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, data = excluded.data')
      .run(parsed.id, parsed.workId, parsed.state, JSON.stringify(parsed))
    return parsed
  }

  get(id: string): RemoteWorkWait | null {
    const row = this.db.prepare('SELECT data FROM remote_work_waits WHERE id = ?').get(id)
    return row ? RemoteWorkWait.parse(JSON.parse(String(row.data))) : null
  }

  // The newest wait a work holds, and the one still open if any. Both sides of a pairing keep their
  // own database, so one work id never has an executor and an initiator wait in the same store.
  forWork(workId: string): RemoteWorkWait | null {
    const row = this.db.prepare('SELECT data FROM remote_work_waits WHERE work_id = ? ORDER BY rowid DESC LIMIT 1').get(workId)
    return row ? RemoteWorkWait.parse(JSON.parse(String(row.data))) : null
  }

  waiting(workId: string): RemoteWorkWait | null {
    const row = this.db.prepare("SELECT data FROM remote_work_waits WHERE work_id = ? AND state = 'waiting' ORDER BY rowid DESC LIMIT 1").get(workId)
    return row ? RemoteWorkWait.parse(JSON.parse(String(row.data))) : null
  }

  list(): RemoteWorkWait[] {
    return this.db.prepare('SELECT data FROM remote_work_waits ORDER BY rowid DESC').all()
      .map((row) => RemoteWorkWait.parse(JSON.parse(String(row.data))))
  }

  open(): RemoteWorkWait[] {
    return this.db.prepare("SELECT data FROM remote_work_waits WHERE state = 'waiting' ORDER BY rowid ASC").all()
      .map((row) => RemoteWorkWait.parse(JSON.parse(String(row.data))))
  }

  // Removes a wait when the work it belonged to is gone (a pairing revoked, a work pruned).
  deleteForWork(workId: string): void {
    this.db.prepare('DELETE FROM remote_work_waits WHERE work_id = ?').run(workId)
  }
}

export function waitOrThrow(store: RemoteWorkWaitStore, workId: string): RemoteWorkWait {
  const wait = store.waiting(workId)
  if (!wait) throw new Rejection('not-waiting', '这项工作没有在等待')
  return wait
}
