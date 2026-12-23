import { SyncedTeam, type Squad, type SyncedMember } from '@antumi/protocol'

// The initiator-side team sync (docs/PRD 跨主机智能体团队, FR-09): a team holding a remote member is
// built into a SyncedTeam and pushed to the node that holds it, at a monotonic version. The builder
// carries only whitelisted fields — nothing a member's config may not take across the wire.

// Builds one member's synced shape from its squad shape, keeping only what the whitelist allows.
// The allowRemoteEdit switch rides per member (FR-09, D7): default true when the caller has no
// record for it.
function syncedMember(
  member: Squad['members'][number],
  allowRemoteEdit: (memberId: string) => boolean,
  baseVersion: (memberId: string) => number | undefined,
  coordinator: (memberId: string) => boolean | undefined
): SyncedMember {
  return {
    id: member.id,
    name: member.name,
    agent: member.agent,
    modelProvider: member.modelProvider ?? member.profile?.modelProvider ?? null,
    model: member.model ?? member.profile?.model ?? null,
    effort: member.effort ?? member.profile?.effort ?? null,
    role: member.role,
    capability: member.capability,
    permissionMode: member.permissionMode ?? null,
    coordinator: coordinator(member.id) ?? member.profile?.coordinator,
    nodeId: member.nodeId ?? null,
    allowRemoteEdit: allowRemoteEdit(member.id),
    baseVersion: baseVersion(member.id)
  }
}

// Builds the team definition as it crosses the wire (FR-09). The caller owns the version number and
// the origin peer id; this only shapes the payload. `baseVersion` carries the remote agent config
// version this edit was based on (HC-05).
export function createSyncedTeam(
  squad: Squad,
  options: {
    originPeerId: string
    version: number
    now: () => number
    allowRemoteEdit: (memberId: string) => boolean
    baseVersion?: (memberId: string) => number | undefined
    coordinator?: (memberId: string) => boolean | undefined
  }
): SyncedTeam {
  const baseVersion = options.baseVersion ?? (() => undefined)
  const coordinator = options.coordinator ?? (() => undefined)
  return SyncedTeam.parse({
    id: squad.id,
    name: squad.name,
    description: squad.description,
    instructions: squad.instructions,
    members: squad.members.map((member) => syncedMember(member, options.allowRemoteEdit, baseVersion, coordinator)),
    leaderId: squad.leaderId,
    originPeerId: options.originPeerId,
    version: options.version,
    syncedAt: options.now()
  })
}

// Sends one built team to one node over the peer channel (FR-09). The caller dials and connects;
// this only puts the push on the wire. A refusal from the peer surfaces as a rejection.
export type TeamSyncPusher = (peerId: string, team: SyncedTeam) => Promise<unknown>

// The nodes a team is bound to: one entry per distinct remote member's node. A local-only team
// returns an empty list — there is nowhere to push to.
export function remoteTargets(squad: Squad): string[] {
  return [...new Set(squad.members.map((member) => member.nodeId).filter((nodeId): nodeId is string => !!nodeId))]
}

// The nodes that held a copy before and no longer participate (FR-09/MC-04): these get an
// immediate cleanup instruction so no read-only copy stays behind after an archive, member
// removal or revoked pairing.
export function teamSyncCleanupTargets(prevTargets: Iterable<string>, nextTargets: readonly string[]): string[] {
  const keep = new Set(nextTargets)
  return [...new Set(prevTargets)].filter((peerId) => !keep.has(peerId))
}