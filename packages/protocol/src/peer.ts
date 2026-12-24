import { z } from 'zod'
import type { RpcMethod } from './rpc'

// The node allowlist for cross-host traffic (docs/PRD 跨主机智能体团队, FR-01/FR-07/FR-10). Core holds
// every request of a paired node's connection to it before any handler runs, as with MOBILE_METHODS;
// a method missing here is refused, so a new RPC stays off the wire until it is added. The list says
// which features a paired node gets, not a security boundary: a node that operates drives the agents
// as its own owner does.
export const PEER_RATE_LIMIT = 60
// Replay window (FR-10/LP-04): a call's sequence may lead the last accepted one by at most 100,
// and its timestamp may be at most 5 minutes away from the receiver's clock. Either bound exceeded
// means the frame is stale and must not be applied.
export const PEER_REPLAY_MAX_GAP = 100
export const PEER_REPLAY_MAX_AGE_MS = 5 * 60 * 1000

export const PeerStatus = z.enum(['paired', 'disconnected', 'revoked'])
export type PeerStatus = z.infer<typeof PeerStatus>

// What a pairing carries between the two nodes: each side's identity, exchanged over the SSH channel.
export const PeerPairAccepted = z.object({ nodeId: z.string().trim().min(1).max(200), publicKeyFingerprint: z.string().trim().min(1).max(500) })
export type PeerPairAccepted = z.infer<typeof PeerPairAccepted>
export function peerPairAccepted(identity: { nodeId: string; publicKeyFingerprint: string }): PeerPairAccepted | null {
  const parsed = PeerPairAccepted.safeParse(identity)
  return parsed.success ? parsed.data : null
}

// An SSH target as REMOTE.md takes one: user@host, a host, or a config alias. No scheme, no path,
// no whitespace, nothing starting with a dash.
export const PeerTarget = z.string().trim().min(1).max(500).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._-]*)?$/, 'SSH 目标格式不正确')
export const PeerName = z.string().trim().min(1).max(80)
export const PEER_MAX = 40

export const PeerAddFields = z.object({
  name: PeerName,
  target: PeerTarget,
  autoAccept: z.boolean().default(false),
  // This node's own SSH target as the other node can dial back to it. Without it the far node
  // cannot deliver results or wait questions over its own channel, so it must come from this
  // node's operator (or from a peer record the far node already holds), never from `target`.
  callbackTarget: PeerTarget.optional()
})
export type PeerAddFields = z.infer<typeof PeerAddFields>

export const Peer = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(80),
  target: PeerTarget,
  // This node's own SSH target for the far node to dial back; null when not declared.
  callbackTarget: PeerTarget.nullable().optional(),
  // Whether this node answers the other's pairing request without asking its owner.
  autoAccept: z.boolean(),
  // The other node's own identity, once paired; null while a request is open or after a refusal.
  nodeId: z.string().trim().min(1).max(200).nullable(),
  publicKeyFingerprint: z.string().trim().min(1).max(500).nullable(),
  // Which side started the pairing.
  direction: z.enum(['outbound', 'inbound']),
  status: PeerStatus,
  createdAt: z.number(),
  revokedAt: z.number().nullable(),
  lastContactAt: z.number().nullable(),
  // The operator's manual bridge path for this target (design-T9b §5.2 fallback). Null when the
  // probe found the archive automatically or no path has been set.
  bridgePath: z.string().trim().min(1).max(500).nullable().default(null)
})
export type Peer = z.infer<typeof Peer>
export const Peers = z.array(Peer).max(PEER_MAX)

// The methods a paired node may call on this node: what the executor side accepts from the
// initiator — dispatch a work, cancel one, answer a question, send it back, query what runs, deliver
// a result back. Every other method is refused, with no hint beyond the refusal. Pairing answers are
// deliberately absent: the handshake writes its confirm/refuse over the channel's own frames, and
// only this node's owner may confirm or refuse a request for it (FR-01).
export const PEER_METHODS: ReadonlySet<RpcMethod> = new Set<RpcMethod>([
  'remoteWorks.dispatch',
  'remoteWorks.cancel',
  'remoteWorks.query',
  'remoteWorks.sendBack',
  'remoteWorks.deliverResult',
  'remoteWorks.waiting',
  'remoteWorks.answerQuestion',
  'teamSync.push',
  'teamSync.remove',
  'teamSync.ownerRoleSync',
  'projects.list',
  // The initiator's editor asks what agent CLIs the executor's machine runs (FR-03), so a member
  // bound there picks an agent that exists. Read-only inventory of the node's own environment.
  'system.environment'
])

export function isPeerMethod(method: string): method is RpcMethod {
  return PEER_METHODS.has(method as RpcMethod)
}

// What each side of a pairing may call on the other (FR-07). A paired node that acts as the
// executor calls back into the initiator with nothing but the work's result; a paired node that acts
// as the initiator pushes work in and lists the projects the executor holds.
// Every other method is refused either way.
export const PEER_CALLBACK_METHODS: readonly RpcMethod[] = ['remoteWorks.deliverResult', 'remoteWorks.waiting', 'teamSync.ownerRoleSync']
export const PEER_PUSH_METHODS: readonly RpcMethod[] = [
  'remoteWorks.dispatch',
  'remoteWorks.cancel',
  'remoteWorks.query',
  'remoteWorks.sendBack',
  'remoteWorks.answerQuestion',
  'teamSync.push',
  'teamSync.remove',
  'projects.list',
  'system.environment'
]

// Whether a paired node may call the method on this node. `direction` says which side of the
// pairing the caller is: the executor (it accepted work from the initiator and calls back with a
// result) or the initiator (it pushed work to the executor).
export type PeerDirection = 'initiator' | 'executor'
export function peerMayCall(method: RpcMethod, direction: PeerDirection): boolean {
  if (!PEER_METHODS.has(method)) return false
  return direction === 'executor' ? PEER_CALLBACK_METHODS.includes(method) : PEER_PUSH_METHODS.includes(method)
}

// The per-minute call ceiling (FR-10): a node's connection may make at most `limit` calls in any
// 60 seconds; beyond that every further one is refused until the window rolls. `now` is injected for
// tests; core passes Date.now.
export function peerRateLimited(now: () => number = Date.now, limit: number | (() => number) = PEER_RATE_LIMIT): () => boolean {
  let windowStart = now()
  let calls = 0
  return () => {
    const at = now()
    if (at - windowStart >= 60_000) {
      windowStart = at
      calls = 0
    }
    calls++
    return calls > (typeof limit === 'function' ? limit() : limit)
  }
}

// The replay state a channel keeps per peer: the highest accepted sequence and the timestamp of
// the frame that carried it. Kept in memory only — a restart resets the counter to 0, and frames
// from before the restart are still rejected by their older timestamp (FR-10).
// The optional replay envelope carried by cross-host calls (FR-10). `epoch` identifies one sender
// process: a restart starts a new epoch and counts sequences from 0 again, while frames from the
// old epoch are stale. Older cores omit the envelope, so the server's replay gate treats it as
// opt-in.
export const PeerSeqFields = {
  epoch: z.string().min(1).max(64).optional(),
  seq: z.number().int().nonnegative().optional(),
  sentAt: z.number().optional()
}
export type PeerSequenceState = { epoch: string; seq: number; sentAt: number } | null
export type PeerSequenceVerdict = { ok: true; state: { epoch: string; seq: number; sentAt: number } } | { ok: false; reason: 'stale-sequence' }

export function peerSequenceCheck(
  state: PeerSequenceState,
  epoch: string,
  seq: number,
  sentAt: number | undefined,
  now: number = Date.now()
): PeerSequenceVerdict {
  if (!Number.isInteger(seq) || seq < 0) return { ok: false, reason: 'stale-sequence' }
  if (sentAt !== undefined && (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > PEER_REPLAY_MAX_AGE_MS)) {
    return { ok: false, reason: 'stale-sequence' }
  }
  if (state) {
    if (epoch !== state.epoch) {
      // A new sender process may count from 0 again; an old epoch's frame is always stale.
      if (sentAt === undefined || sentAt <= state.sentAt) return { ok: false, reason: 'stale-sequence' }
      return { ok: true, state: { epoch, seq, sentAt } }
    }
    if (seq <= state.seq) return { ok: false, reason: 'stale-sequence' }
    if (sentAt !== undefined && sentAt <= state.sentAt) return { ok: false, reason: 'stale-sequence' }
    if (seq - state.seq > PEER_REPLAY_MAX_GAP) return { ok: false, reason: 'stale-sequence' }
  }
  return { ok: true, state: { epoch, seq, sentAt: sentAt ?? now } }
}

// A remote member may not lead (FR-02, D8④): the leader runs on the initiator's node. Returns the
// refusal reason, or null when the roster holds.
export function checkRemoteLeader(squad: { leaderId: string; members: readonly { id: string; nodeId?: string | null }[] }): string | null {
  const leader = squad.members.find((member) => member.id === squad.leaderId)
  if (!leader || leader.nodeId) return 'squad-leader-remote'
  return null
}

// The audit trail of cross-host operations (FR-10): kept on this node only, at least 180 days,
// queryable and exportable. Only the operation's facts and enumerated reasons ride along — never a
// work's text, never a credential. The kinds live in the protocol so the desktop's node-activity
// page and core's store agree on one vocabulary.
export const PEER_AUDIT_KINDS = [
  'peer_pair_created', 'peer_pair_removed', 'peer_pair_refused',
  'remote_work_dispatched', 'remote_work_accepted', 'remote_work_refused', 'remote_work_failed',
  'remote_config_edit', 'remote_config_synced', 'synced_team_removed', 'config_conflict', 'permission_widened',
  'question_forwarded', 'question_answered', 'approval_handled', 'auto_confirmed',
  'remote_unreachable', 'remote_reconnected',
  'branch_fetch_failed', 'rate_limited', 'node_id_mismatch', 'replay_refused'
] as const
export type PeerAuditKind = (typeof PEER_AUDIT_KINDS)[number]

export const PeerAuditEvent = z.object({
  id: z.string().uuid(),
  at: z.number(),
  kind: z.enum(PEER_AUDIT_KINDS),
  peerId: z.string().nullable(),
  data: z.record(z.string(), z.unknown())
})
export type PeerAuditEvent = z.infer<typeof PeerAuditEvent>
export const PeerAuditEvents = z.array(PeerAuditEvent)

// The retention the PRD fixes (FR-10): at least 180 days.
export const PEER_AUDIT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000