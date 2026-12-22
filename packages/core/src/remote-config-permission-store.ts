import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Rejection } from './rejection'

// Whether the initiator may edit one member's agent config on its node (FR-09, D7): one row per
// member, defaulting to allowed. The owner's own fields (职责描述/SOP) ignore the switch.
export const RemoteConfigPermission = z.object({
  memberId: z.string().uuid(),
  peerId: z.string().uuid().nullable(),
  agentId: z.string().uuid().nullable(),
  allowRemoteEdit: z.boolean(),
  updatedAt: z.number()
})
export type RemoteConfigPermission = z.infer<typeof RemoteConfigPermission>

export class RemoteConfigPermissionStore {
  private readonly db: DatabaseSync
  constructor(file: string, private readonly now: () => number = Date.now) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
  }
  close(): void { this.db.close() }
  list(): RemoteConfigPermission[] {
    return this.db.prepare('SELECT data FROM remote_config_permissions ORDER BY rowid DESC').all()
      .map((row) => RemoteConfigPermission.parse(JSON.parse(String(row.data))))
  }
  // A member with no row yet is allowed, as the default says (D7).
  get(memberId: string): RemoteConfigPermission {
    const row = this.db.prepare('SELECT data FROM remote_config_permissions WHERE member_id = ?').get(memberId)
    if (row) return RemoteConfigPermission.parse(JSON.parse(String(row.data)))
    return { memberId, peerId: null, agentId: null, allowRemoteEdit: true, updatedAt: 0 }
  }
  save(fields: { memberId: string; peerId: string | null; agentId: string | null; allowRemoteEdit: boolean }): RemoteConfigPermission {
    const permission = RemoteConfigPermission.parse({ ...fields, updatedAt: this.now() })
    this.db.prepare('INSERT INTO remote_config_permissions (member_id, peer_id, agent_id, allow_remote_edit, updated_at, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(member_id) DO UPDATE SET peer_id = excluded.peer_id, agent_id = excluded.agent_id, allow_remote_edit = excluded.allow_remote_edit, updated_at = excluded.updated_at, data = excluded.data')
      .run(permission.memberId, permission.peerId, permission.agentId, permission.allowRemoteEdit ? 1 : 0, permission.updatedAt, JSON.stringify(permission))
    return permission
  }
  remove(memberId: string): void {
    this.db.prepare('DELETE FROM remote_config_permissions WHERE member_id = ?').run(memberId)
  }
}