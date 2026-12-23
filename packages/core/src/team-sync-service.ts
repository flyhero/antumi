import {
  SYNC_FIELDS, SyncedTeam, narrowPermissionMode, type ChatPermissionMode, type SyncedMember, type SyncedTeamCopy
} from '@antumi/protocol'
import { PeerAuditStore } from './peer-audit-store'
import { RemoteConfigPermissionStore, type RemoteConfigPermission } from './remote-config-permission-store'
import { SyncedTeamStore } from './synced-team-store'
import { Rejection } from './rejection'

// The fields a synced member's config may carry (FR-09): the sync whitelist, minus the owner's own
// fields the initiator never pushes (they travel the other way, D7). Anything else on the wire — a
// token, a session history, a local path — is refused before the copy is written.
const MEMBER_KEYS = new Set<string>([...SYNC_FIELDS, 'id', 'name', 'nodeId', 'allowRemoteEdit', 'baseVersion', 'configVersion'])
const TEAM_KEYS = new Set<string>(['id', 'name', 'description', 'instructions', 'members', 'leaderId', 'originPeerId', 'version', 'syncedAt'])
// The fields an initiator may change only while this member's switch allows it (FR-09/D7). The
// owner's own role/SOP (role) is not gated: it travels back to the initiator regardless.
const REMOTE_GATED_FIELDS = ['name', 'agent', 'model', 'modelProvider', 'effort', 'capability', 'permissionMode', 'coordinator'] as const

// Whether two members differ only in the owner's own fields (role/SOP) and the version stamps.
// The owner's local edit is never refused as config-conflict (FR-09): it is not a remote edit.
function ownerFieldsOnly(previous: SyncedMember, next: SyncedMember): boolean {
  if (previous.role === next.role) return false
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)])
  for (const key of keys) {
    if (key === 'role' || key === 'baseVersion' || key === 'configVersion') continue
    if (JSON.stringify((previous as Record<string, unknown>)[key]) !== JSON.stringify((next as Record<string, unknown>)[key])) return false
  }
  return true
}

// What this node knows of a remote member's agent config before a push lands (FR-09/HC-05).
export type AgentConfigPolicy = {
  // A stamp of the owner's local agent config (updatedAt); when it changes, the config version
  // advances so a stale baseVersion from an initiator is refused as config-conflict.
  externalVersion?: number
  // The modes this agent actually supports here.
  offered: readonly ChatPermissionMode[]
  // The widest mode the owner allowed for this agent; null when no explicit ceiling is set.
  ceiling: ChatPermissionMode | null
  // A local ambiguity (e.g. two profiles with the same agent and name) that prevents identifying
  // the target config: the push is refused as config-conflict rather than guessing a profile.
  conflict?: string
}

export type TeamSyncServiceOptions = {
  now?: () => number
  // Told after a copy arrives, so the node's clients re-read the list (FR-09). A drop leaves the
  // list shorter; the handler reads it anew, so nothing rides with that notice.
  onChanged?: (copy: SyncedTeamCopy) => void
  // Told after a copy is dropped (MC-04), so the desktop refreshes its team list.
  onRemoved?: (squadId: string) => void
  // Local agent policy used to narrow permissions and reject stale or widened pushes (HC-05).
  // Absent, the service keeps the pre-HC-05 behavior for older callers and tests.
  agentConfig?: (member: SyncedMember) => AgentConfigPolicy | null
  // FR-09: when the initiator edits a member's LLM fields and that member's own switch allows it,
  // write the whitelisted fields into the agent's local config on this node. Runtime still reads
  // the local config, so the next dispatch uses whatever the owner last saved here.
  applyAgentConfig?: (member: SyncedMember, version: number) => void
}

// Team visibility and config authorization across nodes (docs/PRD 跨主机智能体团队, FR-09, D6/D7):
// every participating node keeps a read-only copy of the team definition, at its latest version;
// the initiator may edit a remote member's agent config only when that member's own switch allows
// it, and the owner's fields (role description, SOP) travel back regardless.
export class TeamSyncService {
  // Local config version per member, advanced on each accepted push and on owner edits. The node's
  // own agent profile timestamp seeds it (HC-05); both maps are persisted with the team copies so
  // a restart keeps the version baseline and does not mistake a reload for a concurrent edit.
  private readonly versions: Map<string, number>
  private readonly externalSeen: Map<string, number>

  constructor(
    private readonly teams: SyncedTeamStore,
    private readonly permissions: RemoteConfigPermissionStore,
    private readonly audit: PeerAuditStore,
    private readonly options: TeamSyncServiceOptions = {}
  ) {
    this.versions = new Map(Object.entries(teams.getState<Record<string, number>>('agentConfigVersions', {})))
    this.externalSeen = new Map(Object.entries(teams.getState<Record<string, number>>('agentConfigExternalSeen', {})))
  }

  private persistVersions(): void {
    this.teams.setStates({
      agentConfigVersions: Object.fromEntries(this.versions),
      agentConfigExternalSeen: Object.fromEntries(this.externalSeen)
    })
  }

  // A push from the initiator: the fields are checked against the whitelist first, then each
  // member's baseVersion and permission mode are checked against this node's own agent config
  // (HC-05), and finally the copy is kept at the newer version (RK-08). A refused field, a stale
  // version or a widened mode never reaches the store. `localPeerId` is this node's pairing id on
  // the sending side: a multi-node team carries members of other nodes too, and only the members
  // whose `nodeId` matches it have a local agent config here.
  push(team: SyncedTeam, options: { localPeerId?: string } = {}): SyncedTeamCopy {
    this.checkFields(team)
    // RK-08: a push that is not newer than the copy already held is dropped before any local work:
    // it must never rewrite this node's agent profile or advance the config versions on its way
    // out, only the newest version is kept.
    const held = this.teams.get(team.id)
    if (held && held.team.version >= team.version) return held
    let checked = team
    const nextVersions = new Map<string, number>()
    const localMember = (member: SyncedMember): boolean =>
      Boolean(member.nodeId) && (options.localPeerId === undefined || member.nodeId === options.localPeerId)
    {
      const heldMembers = held?.team.members ?? []
      const members = team.members.map((member) => {
        // Only a member that actually runs on this node has a local agent config to check against;
        // local members and legacy callers pass through unchanged.
        const local = localMember(member)
        const policy = local ? this.options.agentConfig?.(member) ?? null : null
        if (policy?.conflict) {
          this.audit.record({ kind: 'config_conflict', peerId: null, data: { squadId: team.id, memberId: member.id, reason: policy.conflict } })
          throw new Rejection('config-conflict', policy.conflict, undefined, { memberId: member.id })
        }
        const previous = heldMembers.find((item) => item.id === member.id)
        // FR-09/D7: with this member's switch off the initiator has no edit right over its agent
        // config. The copy keeps what it held, no local profile is written and the config version
        // does not advance; a differing field is a locked edit, refused before it reaches the copy.
        if (local && member.allowRemoteEdit === false) {
          if (previous) {
            const changed = REMOTE_GATED_FIELDS.filter((field) => JSON.stringify((previous as Record<string, unknown>)[field]) !== JSON.stringify((member as Record<string, unknown>)[field]))
            if (changed.length > 0) {
              throw new Rejection('remote-edit-disabled', '该成员的智能体配置未允许远程修改，请在它所在的节点修改')
            }
            return { ...member, configVersion: previous.configVersion }
          }
          // First copy of a locked member: keep the snapshot, without letting it widen this node's
          // permission ceiling (HC-05).
          let permissionMode = member.permissionMode
          if (policy && permissionMode) {
            const narrowed = narrowPermissionMode(permissionMode, policy.offered, policy.ceiling)
            if (narrowed.widened) {
              this.audit.record({ kind: 'permission_widened', peerId: null, data: { squadId: team.id, memberId: member.id, wanted: permissionMode, ceiling: policy.ceiling } })
              throw new Rejection('permission-widened', '远程配置不能扩大远端智能体权限')
            }
            permissionMode = narrowed.mode
          }
          return permissionMode === member.permissionMode ? member : { ...member, permissionMode }
        }
        if (!policy) return member
        const ownerOnly = previous !== undefined && ownerFieldsOnly(previous, member)
        let version = this.versions.get(member.id) ?? 0
        if (policy.externalVersion !== undefined && this.externalSeen.get(member.id) !== policy.externalVersion) {
          // The first sight of an agent's config sets the baseline; a later change by the owner
          // outside a push advances the version once, so a stale baseVersion is refused.
          if (this.externalSeen.has(member.id)) version += 1
          this.externalSeen.set(member.id, policy.externalVersion)
        }
        if (!ownerOnly) {
          // An edit of a member this node already holds a version for must carry that baseline
          // (FR-09/HC-05): a missing baseVersion is an unknown baseline, refused rather than
          // silently overwriting what the owner last saved. The version is published with the
          // refusal so a refresh followed by a push on it succeeds.
          if (previous !== undefined && member.baseVersion === undefined) {
            this.versions.set(member.id, version)
            this.persistVersions()
            this.audit.record({ kind: 'config_conflict', peerId: null, data: { squadId: team.id, memberId: member.id, reason: 'base-version-missing', currentVersion: version } })
            throw new Rejection('config-conflict', '缺少配置基准版本，请刷新后重新编辑', undefined, { memberId: member.id, currentVersion: version })
          }
          if (member.baseVersion !== undefined && member.baseVersion !== version) {
            // Publish the latest version so a refresh followed by a push on that version succeeds;
            // the refusal carries it in the payload for the initiator to reload (HC-05).
            this.versions.set(member.id, version)
            this.persistVersions()
            this.audit.record({ kind: 'config_conflict', peerId: null, data: { squadId: team.id, memberId: member.id, baseVersion: member.baseVersion, currentVersion: version } })
            throw new Rejection('config-conflict', '远端配置已更新，请刷新后重新编辑', undefined, { memberId: member.id, currentVersion: version })
          }
        }
        let permissionMode = member.permissionMode
        if (!ownerOnly && permissionMode) {
          const narrowed = narrowPermissionMode(permissionMode, policy.offered, policy.ceiling)
          if (narrowed.widened) {
            this.audit.record({ kind: 'permission_widened', peerId: null, data: { squadId: team.id, memberId: member.id, wanted: permissionMode, ceiling: policy.ceiling } })
            throw new Rejection('permission-widened', '远程配置不能扩大远端智能体权限')
          }
          permissionMode = narrowed.mode
        }
        // The version advances only when a gated field actually changed: a push that carries what
        // this node already holds would otherwise climb the version and turn the next real edit
        // into a false config-conflict (FR-09/HC-05).
        const changed = previous === undefined || REMOTE_GATED_FIELDS.some((field) =>
          JSON.stringify((previous as Record<string, unknown>)[field]) !== JSON.stringify((member as Record<string, unknown>)[field]))
        const nextVersion = changed ? version + 1 : version
        nextVersions.set(member.id, nextVersion)
        return { ...member, permissionMode, configVersion: nextVersion }
      })
      checked = { ...team, members }
    }
    const copy = this.teams.save({ team: checked, acceptedVersion: checked.version, receivedAt: this.options.now?.() ?? Date.now() })
    for (const [memberId, version] of nextVersions) this.versions.set(memberId, version)
    this.persistVersions()
    if (this.options.applyAgentConfig) {
      for (const member of checked.members) {
        if (!localMember(member) || !member.allowRemoteEdit) continue
        this.options.applyAgentConfig(member, this.versions.get(member.id) ?? 0)
        // Writing the local profile advances its updatedAt; keep the baseline so the owner's own
        // save is not mistaken for a concurrent edit on the next push.
        const policy = this.options.agentConfig?.(member)
        if (policy?.externalVersion !== undefined) {
          this.externalSeen.set(member.id, policy.externalVersion)
          this.persistVersions()
        }
      }
    }
    this.audit.record({ kind: 'remote_config_synced', peerId: null, data: { squadId: checked.id, version: checked.version, members: checked.members.length } })
    this.options.onChanged?.(copy)
    return copy
  }

  // The owner edited this node's agent config (role/SOP) outside a push: advance the version so a
  // previously read baseVersion is refused as config-conflict rather than silently overwritten.

  list(): SyncedTeamCopy[] { return this.teams.list() }
  get(squadId: string): SyncedTeamCopy | null { return this.teams.get(squadId) }
  // A cleanup instruction from the initiator (FR-09/MC-04): drop the copy immediately, unless a
  // newer version has already arrived — a late cleanup must not erase a team that came back.
  remove(squadId: string, version?: number, peerId: string | null = null): void {
    const held = this.teams.get(squadId)
    if (held && version !== undefined && version < held.team.version) return
    if (!held) return
    this.teams.remove(squadId)
    this.audit.record({ kind: 'synced_team_removed', peerId, data: { squadId, version: version ?? held.team.version } })
    this.options.onRemoved?.(squadId)
  }

  // Whether the initiator may edit one member's agent config on its node (FR-09, D7): allowed by
  // default, one switch per member, no node-wide switch.
  canEditRemote(memberId: string): boolean {
    return this.permissions.get(memberId).allowRemoteEdit
  }
  // All persisted switches, so the initiator's team editor can show the per-member state.
  listPermissions(): RemoteConfigPermission[] {
    return this.permissions.list()
  }

  // The initiator's switch of one member's remote-edit permission (FR-09, D7): recorded per member,
  // one row each; the owner's own fields ignore it.
  setRemoteEditPermission(memberId: string, peerId: string, agentId: string | null, allow: boolean): RemoteConfigPermission {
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
      throw new Rejection(reason === 'squad-leader-missing' || reason === 'squad-leader-remote' ? reason : 'invalid-team', '团队定义不完整')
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