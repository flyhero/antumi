import { PEER_RATE_LIMIT, peerMayCall, peerRateLimited, peerSequenceCheck, type PeerSequenceState, type RpcMethod } from '@antumi/protocol'
import { PeerAuditStore } from './peer-audit-store'
import { PeerStore } from './peer-store'
import { Rejection } from './rejection'

export type PeerConnectionGuardOptions = {
  now?: () => number
  // The per-minute call ceiling (FR-10): the protocol's default, or the node's own setting.
  rateLimit?: number | (() => number)
}

// One inbound call a paired node made, as the guard sees it (FR-07/FR-10). The ref and the run are
// what the replay check reads; `taken` holds the refs the run already took, by the caller.
export type PeerCall = {
  peerId: string
  method: RpcMethod
  direction: 'initiator' | 'executor'
  // The channel's own identity, when the transport carries one: the pairing's record must match it.
  identity?: { nodeId: string; publicKeyFingerprint?: string }
  ref?: string
  squadRunId?: string
  taken?: ReadonlySet<string>
}

// The gate every cross-host call passes before its handler runs (docs/PRD 跨主机智能体团队, FR-07/
// FR-10): the peer must be paired, the method must be whitelisted (symmetric — either side may call
// the whole list), the channel's node id must match the pairing, the call must stay under the
// per-minute ceiling, and a ref the run already took is never taken twice. Every refusal rides into
// the audit trail (FR-10).
export class PeerConnectionGuard {
  private readonly now: () => number
  private readonly limited: (peerId: string) => () => boolean
  private readonly limit: () => number

  // Highest accepted sequence per peer, for the replay check (FR-10). In memory only: a restart
  // resets the sender's sequence, and pre-restart frames are bounded by the age window, never by
  // a comparison of the two machines' wall clocks.
  private readonly sequences = new Map<string, PeerSequenceState>()
  // Consecutive refusals per peer (FR-10): a burst is an alarm in the node-activity trail.
  private readonly consecutive = new Map<string, number>()

  constructor(
    private readonly peers: PeerStore,
    private readonly audit: PeerAuditStore,
    options: PeerConnectionGuardOptions = {}
  ) {
    this.now = options.now ?? Date.now
    const limit = options.rateLimit ?? PEER_RATE_LIMIT
    this.limit = typeof limit === 'function' ? limit : () => limit
    // One window per peer, so a peer's ceiling is its own and does not leak to another.
    const windows = new Map<string, () => boolean>()
    this.limited = (peerId: string) => {
      let window = windows.get(peerId)
      if (!window) {
        window = peerRateLimited(this.now, this.limit)
        windows.set(peerId, window)
      }
      return window
    }
  }

  // The wire-level replay gate (FR-10/LP-04), run before a peer's params are parsed by a handler:
  // dispatch, config sync and result delivery all carry a monotonic `seq` and `sentAt`. A stale
  // sequence, a gap over 100 or a timestamp over 5 minutes old is refused and audited. Older cores
  // that omit `seq` still work, so the sequence check is opt-in by the sender.
  checkSequence(peerId: string, method: RpcMethod, epoch: unknown, seq: unknown, sentAt: unknown): void {
    if (typeof seq !== 'number') return
    if (typeof epoch !== 'string' || !epoch) return
    const at = typeof sentAt === 'number' ? sentAt : undefined
    const verdict = peerSequenceCheck(this.sequences.get(peerId) ?? null, epoch, seq, at, this.now())
    if (!verdict.ok) {
      this.audit.record({ kind: 'replay_refused', peerId, data: { method, reason: verdict.reason, seq } })
      throw new Rejection('stale-sequence', '过期或重复的跨机请求')
    }
    this.sequences.set(peerId, verdict.state)
  }

  check(call: PeerCall): void {
    const peer = this.peers.find(call.peerId)
    if (!peer || peer.status !== 'paired') throw new Rejection('not-paired', '该节点未配对')
    if (!peerMayCall(call.method)) {
      throw new Rejection('not-allowed', '该方法不在跨机白名单内')
    }
    if (call.identity && call.identity.nodeId !== peer.nodeId) {
      this.trail(call, 'node_id_mismatch', { method: call.method, reason: 'node-id-mismatch' })
      throw new Rejection('node-id-mismatch', '通道节点身份与配对记录不一致')
    }
    if (this.limited(call.peerId)()) {
      const streak = (this.consecutive.get(call.peerId) ?? 0) + 1
      this.consecutive.set(call.peerId, streak)
      this.trail(call, 'rate_limited', { method: call.method, reason: 'rate-limited', consecutive: streak })
      throw new Rejection('rate-limited', '调用过于频繁，请稍后再试')
    }
    if (call.ref !== undefined && call.squadRunId !== undefined && call.taken?.has(`${call.squadRunId}:${call.ref}`)) {
      this.trail(call, 'replay_refused', { method: call.method, reason: 'replay', ref: call.ref })
      throw new Rejection('replay-refused', '该派活已被受理，不能重复派发')
    }
    this.consecutive.delete(call.peerId)
  }

  private trail(call: PeerCall, kind: Parameters<PeerAuditStore['record']>[0]['kind'], data: Record<string, unknown>): void {
    this.audit.record({ kind, peerId: call.peerId, data })
  }
}