import {
  SYNC_FIELDS, SyncedTeam, type SyncedTeamCopy
} from '@antumi/protocol'
import { PeerAuditStore } from './peer-audit-store'
import { RemoteConfigPermissionStore, type RemoteConfigPermission } from './remote-config-permission-store'
import { SyncedTeamStore } from './synced-team-store'
import { Rejection } from './rejection'

// The fields a synced member's config may carry (FR-09): the sync whitelist, minus the owner's own
// fields the initiator never pushes (they travel the other way, D7). Anything else on the wire — a
// token, a session history, a local path — is refused before the copy is written.
const MEMBER_KEYS = new Set<string>([...SYNC_FIELDS, 'id', 'name', 'nodeId', 'allowRemoteEdit'])
const TEAM_KEYS = new Set<string>(['id', 'name', 'description', 'instructions', 'members', 'leaderId', 'originPeerId', 'version', 'syncedAt'])

export type TeamSyncServiceOptions = {
  now?: () => number
  // Told after a copy arrives, so the node's clients re-read the list (FR-09). A drop leaves the
  // list shorter; the handler reads it anew, so nothing rides with that notice.
  onChanged?: (copy: SyncedTeamCopy) => void
}

// Team visibility and config authorization across nodes (docs/PRD 跨主机智能体团队, FR-09, D6/D7):
// every participating node keeps a read-only copy of the team definition, at its latest version;
// the initiator may edit a remote member's agent config only when that member's own switch allows
// it, and the owner's fields (role description, SOP) travel back regardless.
export class TeamSyncService {
  constructor(
    private readonly teams: SyncedTeamStore,
    private readonly permissions: RemoteConfigPermissionStore,
    private readonly audit: PeerAuditStore,
    private readonly options: TeamSyncServiceOptions = {}
  ) {}

  // A push from the initiator: the fields are checked against the whitelist first, then the copy is
  // kept at the newer version (RK-08). A refused field never reaches the store.
  push(team: SyncedTeam): SyncedTeamCopy {
    this.checkFields(team)
    const copy = this.teams.save({ team, acceptedVersion: team.version, receivedAt: this.options.now?.() ?? Date.now() })
    this.audit.record({ kind: 'remote_config_synced', peerId: null, data: { squadId: team.id, version: team.version, members: team.members.length } })
    this.options.onChanged?.(copy)
    return copy
  }

  list(): SyncedTeamCopy[] { return this.teams.list() }
  get(squadId: string): SyncedTeamCopy | null { return this.teams.get(squadId) }
  remove(squadId: string): void {
    this.teams.remove(squadId)
  }

  // Whether the initiator may edit one member's agent config on its node (FR-09, D7): allowed by
  // default, one switch per member, no node-wide switch.
  canEditRemote(memberId: string): boolean {
    return this.permissions.get(memberId).allowRemoteEdit
  }

  // The initiator's switch of one member's remote-edit permission (FR-09, D7): recorded per member,
  // one row each; the owner's own fields ignore it.
  setRemoteEditPermission(memberId: string, peerId: string, agentId: string, allow: boolean): RemoteConfigPermission {
    const saved = this.permissions.save({ memberId, peerId, agentId, allowRemoteEdit: allow })
    this.audit.record({ kind: 'remote_config_edit', peerId, data: { memberId, agentId, allowRemoteEdit: allow } })
    return saved
  }

  // The whitelist check (FR-09/十一): every key of the team and of each member must be one the
  // protocol carries; anything else — a credential, a session history, a local path — is refused.
  // The owner's own fields (role) are part of the member's schema and ride along when the copy
  // carries them; what the initiator pushes is what `syncableFields()` names, a convention, not a
  // check — the whitelist is the check.
  private checkFields(team: SyncedTeam): void {
    const parsed = SyncedTeam.safeParse(team)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const reason = issue && 'params' in issue ? (issue.params as { reason?: string }).reason : undefined
      throw new Rejection(reason === 'squad-leader-missing' ? 'squad-leader-missing' : 'invalid-team', '团队定义不完整')
    }
    for (const key of Object.keys(team)) {
      if (!TEAM_KEYS.has(key)) throw new Rejection('field-not-allowed', `字段 ${key} 不在同步白名单内`)
    }
    for (const member of team.members) {
      for (const key of Object.keys(member)) {
        if (!MEMBER_KEYS.has(key)) throw new Rejection('field-not-allowed', `字段 ${key} 不在同步白名单内`)
      }
    }
  }
}