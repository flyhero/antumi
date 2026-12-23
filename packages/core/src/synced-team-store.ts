import { DatabaseSync } from 'node:sqlite'
import { SyncedTeamCopy, nextSyncVersion } from '@antumi/protocol'
import { Rejection } from './rejection'

// A read-only copy of a team definition this node holds (FR-09). One row per team, at its latest
// version: an older push is dropped, never merged (RK-08).
export class SyncedTeamStore {
  private readonly db: DatabaseSync
  constructor(file: string, private readonly now: () => number = Date.now) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
    // Sync counters and target sets live here too: a restart must not reset version numbers or
    // forget which peers still hold a copy that needs cleanup (FR-09/MC-04/HC-05).
    this.db.exec('CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  }
  close(): void { this.db.close() }
  getState<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key)
    return row ? JSON.parse(String(row.value)) : fallback
  }
  setState(key: string, value: unknown): void {
    this.setStates({ [key]: value })
  }
  // Writes several sync-state keys in one transaction, so a single change is one commit on core's
  // main thread rather than one per key.
  setStates(entries: Record<string, unknown>): void {
    const stmt = this.db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    this.db.exec('BEGIN')
    try {
      for (const [key, value] of Object.entries(entries)) stmt.run(key, JSON.stringify(value))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  list(): SyncedTeamCopy[] {
    return this.db.prepare('SELECT data FROM synced_teams ORDER BY rowid DESC').all()
      .map((row) => SyncedTeamCopy.parse(JSON.parse(String(row.data))))
  }
  get(squadId: string): SyncedTeamCopy | null {
    const row = this.db.prepare('SELECT data FROM synced_teams WHERE squad_id = ?').get(squadId)
    return row ? SyncedTeamCopy.parse(JSON.parse(String(row.data))) : null
  }
  require(squadId: string): SyncedTeamCopy {
    const copy = this.get(squadId)
    if (!copy) throw new Rejection('synced-team-not-found', '团队同步副本不存在')
    return copy
  }
  // Keeps the newer of the two versions; an older one is dropped (RK-08).
  save(copy: SyncedTeamCopy): SyncedTeamCopy {
    const current = this.get(copy.team.id)
    const kept = current && current.team.version > copy.team.version
      ? { ...current, receivedAt: this.now() }
      : SyncedTeamCopy.parse({ ...copy, receivedAt: this.now() })
    this.write(kept)
    return kept
  }
  remove(squadId: string): void {
    this.db.prepare('DELETE FROM synced_teams WHERE squad_id = ?').run(squadId)
  }
  private write(copy: SyncedTeamCopy): void {
    this.db.prepare('INSERT INTO synced_teams (squad_id, source_peer_id, version, data) VALUES (?, ?, ?, ?) ON CONFLICT(squad_id) DO UPDATE SET source_peer_id = excluded.source_peer_id, version = excluded.version, data = excluded.data')
      .run(copy.team.id, copy.team.originPeerId, copy.team.version, JSON.stringify(copy))
  }
}