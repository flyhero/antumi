import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { PEER_AUDIT_KINDS, PEER_AUDIT_RETENTION_MS, PeerAuditEvent, type PeerAuditKind } from '@antumi/protocol'

// The audit trail of cross-host operations (FR-10): the vocabulary (kinds, event shape, retention)
// lives in the protocol so the desktop's node-activity page and this store agree on one set; this
// file is the store — the SQLite table, the queries, the retention sweep. Only the operation's
// facts and enumerated reasons ride along — never a work's text, never a credential.
export { PEER_AUDIT_KINDS, PEER_AUDIT_RETENTION_MS, PeerAuditEvent }
export type { PeerAuditEvent as PeerAuditEventType, PeerAuditKind }

export class PeerAuditStore {
  private readonly db: DatabaseSync
  constructor(
    file: string,
    private readonly retentionMs: number = PEER_AUDIT_RETENTION_MS,
    private readonly now: () => number = Date.now,
    // Told after every event lands, so the node's clients refresh the node-activity page without
    // re-reading the whole trail (FR-10). Absent, the trail still records and reads as before.
    private readonly onRecorded: ((event: PeerAuditEvent) => void) | undefined = undefined
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
  }
  close(): void { this.db.close() }
  record(event: { at?: number; kind: PeerAuditKind; peerId: string | null; data: Record<string, unknown> }): PeerAuditEvent {
    const recorded = PeerAuditEvent.parse({ id: randomUUID(), at: event.at ?? this.now(), kind: event.kind, peerId: event.peerId, data: event.data })
    this.db.prepare('INSERT INTO peer_audit (id, at, kind, peer_id, data) VALUES (?, ?, ?, ?, ?)').run(recorded.id, recorded.at, recorded.kind, recorded.peerId, JSON.stringify(recorded.data))
    this.onRecorded?.(recorded)
    return recorded
  }
  list(filter: { kind?: PeerAuditKind; peerId?: string; since?: number } = {}): PeerAuditEvent[] {
    const clauses: string[] = []
    const args: SQLInputValue[] = []
    if (filter.kind) { clauses.push('kind = ?'); args.push(filter.kind) }
    if (filter.peerId) { clauses.push('peer_id = ?'); args.push(filter.peerId) }
    if (filter.since !== undefined) { clauses.push('at >= ?'); args.push(filter.since) }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
    return this.db.prepare(`SELECT id, at, kind, peer_id, data FROM peer_audit${where} ORDER BY at DESC`).all(...args)
      .map((row) => this.read(row))
  }
  // Everything held, for export (FR-10). The retention only bounds the list a query returns.
  export(): PeerAuditEvent[] {
    return this.db.prepare('SELECT id, at, kind, peer_id, data FROM peer_audit ORDER BY at ASC').all()
      .map((row) => this.read(row))
  }
  private read(row: Record<string, unknown>): PeerAuditEvent {
    return PeerAuditEvent.parse({ id: String(row.id), at: Number(row.at), kind: String(row.kind), peerId: row.peer_id === null || row.peer_id === undefined ? null : String(row.peer_id), data: JSON.parse(String(row.data)) })
  }
  // Drops what the retention let go; called where core sweeps, never on the read path.
  prune(): number {
    const cutoff = this.now() - this.retentionMs
    const result = this.db.prepare('DELETE FROM peer_audit WHERE at < ?').run(cutoff)
    return Number(result.changes ?? 0)
  }
}