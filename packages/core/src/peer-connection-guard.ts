import { PEER_METHODS, PEER_RATE_LIMIT, peerMayCall, peerRateLimited, type RpcMethod } from '@antumi/protocol'
import { PeerAuditStore } from './peer-audit-store'
import { PeerStore } from './peer-store'
import { Rejection } from './rejection'

export type PeerConnectionGuardOptions = {
  now?: () => number
  // The per-minute call ceiling (FR-10): the protocol's default, or the node's own setting.
  rateLimit?: number
}

// One inbound call a paired node made, as the guard sees it (FR-07/FR-10). The ref and the run are
// what the replay check reads; `taken` holds the refs the run already took, by the caller.
export type PeerCall = {
  peerId: string
  method: RpcMethod
  direction: 'initiator' | 'executor'
  // The channel's own identity, when the transport carries one: the pairing's record must match it.
  identity?: { nodeId: string; publicKeyFingerprint: string }
  ref?: string
  squadRunId?: string
  taken?: ReadonlySet<string>
}

// The gate every cross-host call passes before its handler runs (docs/PRD 跨主机智能体团队, FR-07/
// FR-10): the peer must be paired, the method must be one its side may call, the channel's node id
// must match the pairing, the call must stay under the per-minute ceiling, and a ref the run already
// took is never taken twice. Every refusal rides into the audit trail (FR-10).
export class PeerConnectionGuard {
  private readonly now: () => number
  private readonly limited: (peerId: string) => () => boolean
  private readonly limit: number

  constructor(
    private readonly peers: PeerStore,
    private readonly audit: PeerAuditStore,
    options: PeerConnectionGuardOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.limit = options.rateLimit ?? PEER_RATE_LIMIT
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

  check(call: PeerCall): void {
    const peer = this.peers.find(call.peerId)
    if (!peer || peer.status !== 'paired') throw new Rejection('not-paired', '该节点未配对')
    if (!PEER_METHODS.has(call.method) || !peerMayCall(call.method, call.direction)) {
      throw new Rejection('not-allowed', '该方法不在跨机白名单内')
    }
    if (call.identity && call.identity.nodeId !== peer.nodeId) {
      this.trail(call, 'node_id_mismatch', { method: call.method, reason: 'node-id-mismatch' })
      throw new Rejection('node-id-mismatch', '通道节点身份与配对记录不一致')
    }
    if (this.limited(call.peerId)()) {
      this.trail(call, 'rate_limited', { method: call.method, reason: 'rate-limited' })
      throw new Rejection('rate-limited', '调用过于频繁，请稍后再试')
    }
    if (call.ref !== undefined && call.squadRunId !== undefined && call.taken?.has(`${call.squadRunId}:${call.ref}`)) {
      this.trail(call, 'replay_refused', { method: call.method, reason: 'replay', ref: call.ref })
      throw new Rejection('replay-refused', '该派活已被受理，不能重复派发')
    }
  }

  private trail(call: PeerCall, kind: Parameters<PeerAuditStore['record']>[0]['kind'], data: Record<string, unknown>): void {
    this.audit.record({ kind, peerId: call.peerId, data })
  }
}