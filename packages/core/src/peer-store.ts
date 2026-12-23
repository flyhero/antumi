import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Peer, PeerStatus } from '@antumi/protocol'
import { Rejection } from './rejection'

// The pairing record of every node this computer trusts (docs/PRD 跨主机智能体团队, FR-01). One row
// per peer; its status is its own column so a query never parses the whole record, the record itself
// stays JSON for the fields that change together.
export class PeerStore {
  private readonly db: DatabaseSync
  constructor(file: string, private readonly now: () => number = Date.now) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
  }
  close(): void { this.db.close() }
  list(): Peer[] {
    return this.db.prepare('SELECT data FROM peers ORDER BY rowid DESC').all()
      .map((row) => Peer.parse(JSON.parse(String(row.data))))
  }
  find(id: string): Peer | null {
    const row = this.db.prepare('SELECT data FROM peers WHERE id = ?').get(id)
    return row ? Peer.parse(JSON.parse(String(row.data))) : null
  }
  get(id: string): Peer {
    const peer = this.find(id)
    if (!peer) throw new Rejection('peer-not-found', '节点不存在')
    return peer
  }
  // The peer whose own node id this is, once paired; null while a request is open or after a refusal.
  findByNodeId(nodeId: string): Peer | null {
    return this.list().find((peer) => peer.nodeId === nodeId) ?? null
  }
  save(fields: Omit<Peer, 'id' | 'createdAt' | 'bridgePath'> & { id?: string; createdAt?: number; bridgePath?: string | null }): Peer {
    const at = this.now()
    const id = fields.id ?? randomUUID()
    // The target is unique among live records: a pairing request, a paired node or a refusal in
    // progress holds it. A revoked record is history only — its target may pair again (FR-01).
    const existing = this.db.prepare('SELECT id, status FROM peers WHERE peer_id = ?').get(fields.target) as { id?: string; status?: string } | undefined
    if (existing) {
      if (existing.status !== 'revoked') throw new Rejection('peer-already-paired', '该 SSH 目标已配对')
      if (String(existing.id) !== id) this.db.prepare('DELETE FROM peers WHERE id = ?').run(String(existing.id))
    }
    const peer = Peer.parse({ ...fields, id, createdAt: fields.createdAt || at })
    this.write(peer)
    return peer
  }
  update(id: string, fields: Partial<Peer>): Peer {
    const peer = Peer.parse({ ...this.get(id), ...fields })
    this.write(peer)
    return peer
  }
  remove(id: string): void {
    this.get(id)
    this.db.prepare('DELETE FROM peers WHERE id = ?').run(id)
  }
  // The peers that are paired and may be contacted, for a team save's checks (FR-02).
  paired(): Peer[] {
    return this.list().filter((peer) => peer.status === 'paired')
  }
  setStatus(id: string, status: PeerStatus, at = this.now()): Peer {
    const patch: Partial<Peer> = { status }
    if (status === 'revoked') patch.revokedAt = at
    if (status === 'paired') patch.lastContactAt = at
    return this.update(id, patch)
  }
  private write(peer: Peer): void {
    this.db.prepare('INSERT INTO peers (id, peer_id, status, created_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET peer_id = excluded.peer_id, status = excluded.status, data = excluded.data')
      .run(peer.id, peer.target, peer.status, peer.createdAt, JSON.stringify(peer))
  }
}