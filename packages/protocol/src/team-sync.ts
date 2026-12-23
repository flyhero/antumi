import { z } from 'zod'
import { AgentKind } from './agent'
import { ChatPermissionMode } from './chat'
import { ModelProviderId } from './model-provider-id'

// A team's definition as it reaches the nodes that hold its members (docs/PRD 跨主机智能体团队,
// FR-09): every participating node keeps a read-only copy, the initiator owns the editing. The
// version is a monotonic integer; an older one is dropped, never merged.
export const SYNC_VERSION_MAX = 1_000_000

// The fields a team definition may carry across the wire (FR-09): the agent a member runs, its
// model and provider, its reasoning level, its role (职责说明), its capability, its permission mode
// and its coordination mode (协调方式: whether the agent only coordinates). Credentials, tokens,
// session history and any local path outside the project never ride along; a sync carrying one is
// refused by the receiving core.
export const SYNC_FIELDS = ['agent', 'model', 'modelProvider', 'effort', 'role', 'capability', 'permissionMode', 'coordinator'] as const
export type SyncField = (typeof SYNC_FIELDS)[number]
export const SYNC_FIELD_SET: ReadonlySet<string> = new Set<string>(SYNC_FIELDS)

// The fields the agent's own owner may edit on their node regardless of the allow-remote-edit
// switch (D7): its role description and SOP. A change here syncs back to the initiator whether the
// switch allows it or not.
export const OWNER_FIELDS = ['role'] as SyncField[]

export const SyncedMember = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(60),
  agent: AgentKind,
  modelProvider: ModelProviderId.nullable().optional(),
  model: z.string().trim().min(1).max(200).nullable().default(null),
  effort: z.string().trim().min(1).max(200).nullable().default(null),
  role: z.string().trim().max(2000).default(''),
  capability: z.enum(['readOnly', 'develop']).default('readOnly'),
  permissionMode: ChatPermissionMode.nullable().catch(null).optional(),
  // Coordination mode (协调方式, FR-09): true when the agent only coordinates and does not take
  // delegated work. Displayed in the receiving node's read-only copy; the local profile stays
  // authoritative and only its owner may change it.
  coordinator: z.boolean().optional(),
  // Where the member runs: null on the initiator's node, a peer's id elsewhere.
  nodeId: z.string().uuid().nullable().optional(),
  // Whether the initiator may edit this member's agent config on its node (FR-09, D7); true by
  // default. The owner's own fields (OWNER_FIELDS) ignore it.
  allowRemoteEdit: z.boolean().default(true),
  // The remote agent config version this edit was based on (FR-09/HC-05). A push whose baseVersion
  // is behind the remote's version is refused as config-conflict, never field-merged.
  baseVersion: z.number().int().nonnegative().optional(),
  // The remote agent config version after an accepted push, carried back so the initiator's next
  // edit can set its baseVersion without another round trip (HC-05).
  configVersion: z.number().int().nonnegative().optional()
})
export type SyncedMember = z.infer<typeof SyncedMember>

// The team definition as synced: the initiator's copy, plus what each node holds of it. Its leader
// must be one of its members, as in the team's own definition (squad.ts).
export const SyncedTeam = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(''),
  instructions: z.string().trim().max(10000).default(''),
  members: z.array(SyncedMember).min(2),
  leaderId: z.string().uuid(),
  // The node that created it and edits it.
  originPeerId: z.string().uuid(),
  // Monotonic; a lower version is dropped.
  version: z.number().int().positive().max(SYNC_VERSION_MAX),
  syncedAt: z.number()
}).superRefine((team, ctx) => {
  if (!team.members.some((member) => member.id === team.leaderId)) ctx.addIssue({ code: 'custom', message: '队长必须是团队成员', params: { reason: 'squad-leader-missing' }, path: ['leaderId'] })
  // FR-02/D8④: the leader runs on the originating node; a remote member may never lead, even
  // when a peer pushes a team definition straight over the wire.
  const leader = team.members.find((member) => member.id === team.leaderId)
  if (leader?.nodeId) ctx.addIssue({ code: 'custom', message: '队长不能是远程成员', params: { reason: 'squad-leader-remote' }, path: ['leaderId'] })
})
export type SyncedTeam = z.infer<typeof SyncedTeam>

// A copy a node holds of a team it does not edit.
export const SyncedTeamCopy = z.object({
  team: SyncedTeam,
  // The version this node last accepted; lower pushes are dropped.
  acceptedVersion: z.number().int().nonnegative(),
  receivedAt: z.number()
})
export type SyncedTeamCopy = z.infer<typeof SyncedTeamCopy>

// The initiator's per-member switch for remote config edits (FR-09/D7): one row per member,
// stored only on the node that created the team. Default allowed when no row exists.
export const RemoteConfigPermission = z.object({
  memberId: z.string().uuid(),
  peerId: z.string().uuid().nullable(),
  agentId: z.string().uuid().nullable(),
  allowRemoteEdit: z.boolean(),
  updatedAt: z.number()
})
export type RemoteConfigPermission = z.infer<typeof RemoteConfigPermission>

// Whether a member is remote: it runs on another node's agent.
export function isRemoteMember(member: Pick<SyncedMember, 'nodeId'>): boolean {
  return member.nodeId !== null && member.nodeId !== undefined
}

// The fields one member's config may change to (FR-09): the sync whitelist, minus the owner's own
// fields the initiator never pushes (they travel the other way).
export function syncableFields(): SyncField[] {
  return SYNC_FIELDS.filter((field) => !OWNER_FIELDS.includes(field))
}

// Whether a push carries a field outside the whitelist (FR-09/十一): credentials, tokens, session
// history or any other field a member's config may not take across the wire.
export function syncFieldAllowed(field: string): boolean {
  return SYNC_FIELD_SET.has(field)
}

// The version a push may keep: the greater of the two, an older one dropped (FR-09, RK-08).
export function nextSyncVersion(current: number, incoming: number): number {
  return Math.max(current, incoming)
}

// Narrowest to widest (FR-09/HC-05). A remote push may never widen a mode past what the agent's
// owner set and what the agent supports; everything is first narrowed to the agent's offer.
export const PERMISSION_MODE_RANK: Readonly<Record<ChatPermissionMode, number>> = {
  'read-only': 0, readOnly: 1, plan: 2, ask: 3,
  acceptEdits: 4, dontAsk: 5, auto: 6, 'workspace-write': 7,
  fullAccess: 8, bypass: 9, 'danger-full-access': 10
}
export function permissionModeWiderThan(wanted: ChatPermissionMode, ceiling: ChatPermissionMode): boolean {
  return PERMISSION_MODE_RANK[wanted] > PERMISSION_MODE_RANK[ceiling]
}

// Narrows `wanted` to what the remote agent offers, then checks it against the owner's ceiling.
// `widened: true` means no offered mode can satisfy `wanted` without widening it (or the narrowed
// mode is wider than the ceiling), and the push is refused with `permission-widened` (FR-09/HC-05).
export function narrowPermissionMode(
  wanted: ChatPermissionMode,
  offered: readonly ChatPermissionMode[],
  ceiling: ChatPermissionMode | null
): { mode: ChatPermissionMode | null; widened: boolean } {
  const order = (a: ChatPermissionMode, b: ChatPermissionMode) => PERMISSION_MODE_RANK[a] - PERMISSION_MODE_RANK[b]
  const atMost = offered.filter((mode) => PERMISSION_MODE_RANK[mode] <= PERMISSION_MODE_RANK[wanted]).sort(order)
  // Falling back to the narrowest offered mode when every offered mode is wider than `wanted`
  // would widen the initiator's request (e.g. read-only → ask). Refuse instead.
  if (offered.length > 0 && atMost.length === 0) return { mode: null, widened: true }
  const mode = atMost.at(-1) ?? wanted
  if (ceiling !== null && permissionModeWiderThan(mode, ceiling)) return { mode: null, widened: true }
  return { mode, widened: false }
}