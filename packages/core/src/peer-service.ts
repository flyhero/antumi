import { randomUUID } from 'node:crypto'
import { PeerAddFields, PeerName, PeerTarget, peerPairAccepted, PeerPairAccepted, type Peer, type PeerAuditEvent, type PeerAuditKind } from '@antumi/protocol'
import { PeerAuditStore } from './peer-audit-store'
import { PeerStore } from './peer-store'
import { Rejection } from './rejection'
import type { Connection } from './rpc-server'

// The pairing handshake of cross-host traffic (docs/PRD 跨主机智能体团队, FR-01): each side holds a
// request while the exchange is open — outbound, it is a request this node sent and is waiting on;
// inbound, it is a request the other node sent and this node answers. The two sides never pair in
// one call: each writes its own record, and the pairing completes when both do.
//
// The exchange travels over the SSH channel (the transport is T4+); here it is the service's job to
// hold the records, enforce what may change when, and leave the trail (FR-10).
export class PeerService {
  // The connections each pairing's channels hold, so the record goes disconnected only when its
  // LAST connection closes (FR-06): a paired peer is bidirectional — the initiator's outbound
  // transport and the executor's callback channel are independent lives over one record, and the
  // callback channel closing must not disconnect a work channel that is still up. The outbound
  // ssh channel counts as one connection too, held through holdChannel/releaseChannel.
  private readonly live = new Map<string, Set<object>>()

  constructor(
    private readonly peers: PeerStore,
    private readonly audit: PeerAuditStore,
    private readonly now: () => number = Date.now,
    private readonly ownNodeId: () => string = randomUUID,
    // Told after every pairing change, so the node's clients re-read the list (FR-01).
    private readonly onChanged: () => void = () => {},
    // Told when the operator sets or clears a manual bridge path, so the channel hub can drop
    // its cached command for that target (design-T9b §5.2).
    private readonly onBridgePathChanged: ((target: string) => void) | undefined = undefined
  ) {}

  // Every pairing record this node holds, newest first: the settings page lists them (FR-01).
  list(): Peer[] { return this.peers.list() }

  // One record by id, for the channel that dials it (FR-01).
  get(id: string): Peer { return this.peers.get(id) }

  // A request this node starts: the peer stays disconnected until the far node's owner confirms.
  // `autoAccept` is this node's pairing-level flag ("accept its pairing request without asking"),
  // not permission to skip the far node's human confirmation (FR-01 双向确认).
  add(fields: PeerAddFields): Peer {
    const parsed = PeerAddFields.parse(fields)
    const peer = this.peers.save({
      name: parsed.name, target: parsed.target, autoAccept: parsed.autoAccept,
      callbackTarget: parsed.callbackTarget ?? null,
      nodeId: null, publicKeyFingerprint: null, direction: 'outbound',
      status: 'disconnected', revokedAt: null, lastContactAt: null
    })
    this.onChanged()
    return peer
  }

  // An inbound request the other node sent. `name`/`target`/`autoAccept` in `request` describe the
  // initiator's own side; this node's record uses THIS node's own target back to the initiator
  // (`callbackTarget`, or an outbound record the operator already added for it) and THIS node's own
  // autoAccept flag. Never store the initiator's target as this node's callback target.
  //
  // The bridge on this node's machine dials in for one request, and may dial twice for it (a
  // reconnect, a retry): the second answer finds the record already held and returns it, rather than
  // refusing the target as taken by this node's own record.
  answerRequest(request: {
    requestId: string; name: string; target: string; autoAccept: boolean
    identity?: { nodeId: string; publicKeyFingerprint: string }
    callbackTarget?: string; callbackName?: string
  }): Peer {
    const held = this.peers.find(request.requestId)
    if (held) {
      // FR-10: on a reconnect, the hello identity must match the record this node holds.
      if (request.identity && held.nodeId && (held.nodeId !== request.identity.nodeId ||
        (held.publicKeyFingerprint !== null && held.publicKeyFingerprint !== request.identity.publicKeyFingerprint))) {
        this.trail('node_id_mismatch', held.id, { claimedNodeId: request.identity.nodeId, heldNodeId: held.nodeId })
        throw new Rejection('node-id-mismatch', '通道节点身份与配对记录不一致')
      }
      // A pairing that was made before and dropped only needs its channel back (FR-06): refresh the
      // record instead of asking the owner to confirm the same node again. Only a complete identity
      // that matches the record's own — the node id and the key fingerprint both — may re-pair
      // without the owner; a record missing either field, or a bare node id, never does (FR-10). A
      // record that never paired (lastContactAt null) stays an open request for the owner to answer.
      // Trust note (FR-10): the identity values are public (see NodeIdentity), so this auto-restore
      // authenticates nothing by itself — it only re-binds a record to a caller that already
      // authenticated against this host's sshd and named the same node id. Where ssh access is
      // broader than the paired peer's owner, disable the auto-restore by revoking (remove) rather
      // than leaving the record disconnected.
      if (held.status === 'disconnected' && held.lastContactAt !== null && held.nodeId !== null) {
        const identity = request.identity
        if (!identity?.nodeId || !identity.publicKeyFingerprint) throw new Rejection('invalid-identity', '对端节点身份不完整')
        if (identity.nodeId !== held.nodeId || held.publicKeyFingerprint === null || held.publicKeyFingerprint !== identity.publicKeyFingerprint) {
          this.trail('node_id_mismatch', held.id, { claimedNodeId: identity.nodeId, heldNodeId: held.nodeId })
          throw new Rejection('node-id-mismatch', '通道节点身份与配对记录不一致')
        }
        const paired = this.peers.update(held.id, { status: 'paired', lastContactAt: this.now() })
        this.onChanged()
        return paired
      }
      return held
    }
    const identity = peerPairAccepted(request.identity ?? { nodeId: '', publicKeyFingerprint: '' })
    // The operator may have added this node's target for the initiator already; adopt its own name
    // and autoAccept along with the target, so both sides' pairing-level flags stay independent.
    const own = request.callbackTarget
      ? this.peers.list().find((peer) => peer.direction === 'outbound' && peer.status === 'disconnected' && peer.target === request.callbackTarget) ?? null
      : null
    const target = own?.target ?? request.callbackTarget
    if (!target || !PeerTarget.safeParse(target).success) {
      throw new Rejection('callback-target-missing', '缺少本节点回拨对方的 SSH 目标，请填写回拨目标或先添加该节点')
    }
    const auto = own ? own.autoAccept : false
    if (auto && !identity) throw new Rejection('invalid-identity', '对端节点身份不完整')
    if (identity) {
      const taken = this.peers.findByNodeId(identity.nodeId)
      if (taken && taken.status === 'paired' && taken.id !== request.requestId) {
        throw new Rejection('peer-node-taken', '该节点身份已被另一配对持有')
      }
    }
    if (own) this.peers.remove(own.id)
    const peer = this.peers.save({
      id: request.requestId, name: PeerName.parse(own?.name ?? request.callbackName ?? request.name), target,
      autoAccept: auto, callbackTarget: null,
      nodeId: identity?.nodeId ?? null, publicKeyFingerprint: identity?.publicKeyFingerprint ?? null,
      direction: 'inbound', status: auto ? 'paired' : 'disconnected', revokedAt: null, lastContactAt: auto ? this.now() : null
    })
    if (auto && identity) this.trail('peer_pair_created', peer.id, { direction: 'inbound', autoAccept: true })
    this.onChanged()
    return peer
  }

  // The other node's answer to a request this node opened: its identity, once paired.
  confirm(request: { requestId: string; nodeId: string; publicKeyFingerprint: string }): Peer {
    const identity = peerPairAccepted({ nodeId: request.nodeId, publicKeyFingerprint: request.publicKeyFingerprint })
    if (!identity) throw new Rejection('invalid-identity', '对端节点身份不完整')
    const peer = this.open(request.requestId)
    const held = this.peers.findByNodeId(identity.nodeId)
    if (held && held.id !== peer.id) throw new Rejection('peer-node-taken', '该节点身份已被另一配对持有')
    const paired = this.peers.update(peer.id, { status: 'paired', nodeId: identity.nodeId, publicKeyFingerprint: identity.publicKeyFingerprint, lastContactAt: this.now() })
    this.trail('peer_pair_created', peer.id, { direction: peer.direction })
    this.onChanged()
    return paired
  }

  // The other node's answer on a channel that is already paired: it confirms again, so the pair is
  // refreshed rather than opened. A mismatched identity is still refused (FR-10 节点 ID 校验).
  confirmPaired(request: { requestId: string; nodeId: string; publicKeyFingerprint: string }): Peer {
    const identity = peerPairAccepted({ nodeId: request.nodeId, publicKeyFingerprint: request.publicKeyFingerprint })
    if (!identity) throw new Rejection('invalid-identity', '对端节点身份不完整')
    const peer = this.peers.get(request.requestId)
    if (peer.status === 'revoked') throw new Rejection('peer-revoked', '该节点已撤销互信')
    if (peer.nodeId !== null && peer.nodeId !== identity.nodeId) throw new Rejection('node-id-mismatch', '通道节点身份与配对记录不一致')
    const held = this.peers.findByNodeId(identity.nodeId)
    if (held && held.id !== peer.id) throw new Rejection('peer-node-taken', '该节点身份已被另一配对持有')
    const paired = this.peers.update(peer.id, { status: 'paired', nodeId: identity.nodeId, publicKeyFingerprint: identity.publicKeyFingerprint, lastContactAt: this.now() })
    this.onChanged()
    return paired
  }

  // The other node's refusal: this node drops the open request and keeps only the refusal.
  refuse(request: { requestId: string }): Peer {
    const peer = this.open(request.requestId)
    this.peers.remove(peer.id)
    this.trail('peer_pair_refused', peer.id, { direction: peer.direction })
    this.onChanged()
    return peer
  }

  // Revoking is what a paired peer's deletion does (FR-01): the pair breaks at once, the record stays
  // for the trail, and in-flight cross-host work follows the offline handling (T4+). A request this
  // node itself sent goes too: nothing is paired yet, and waiting for a far node that never answers
  // must not trap the record — cancelling it is the operator's own call. A request the far node sent
  // is different: only this node's owner may settle it, by confirming or refusing (FR-01 双向确认),
  // so removal refuses rather than let it vanish without a word.
  remove(id: string): Peer {
    const peer = this.peers.get(id)
    if (peer.status === 'paired') {
      const revoked = this.peers.setStatus(id, 'revoked', this.now())
      this.trail('peer_pair_removed', id, { direction: peer.direction })
      this.onChanged()
      return revoked
    }
    if (peer.status === 'disconnected' && peer.direction === 'outbound') {
      this.peers.remove(id)
      this.trail('peer_pair_removed', id, { direction: peer.direction })
      this.onChanged()
      return peer
    }
    // An inbound record that was actually paired before and only dropped offline (it has a contact
    // time) is a pairing, not a request awaiting the owner's answer — the settings page lists it
    // under paired nodes for exactly that reason, so its revoke must work the same way.
    if (peer.status === 'disconnected' && peer.direction === 'inbound' && peer.lastContactAt !== null) {
      const revoked = this.peers.setStatus(id, 'revoked', this.now())
      this.trail('peer_pair_removed', id, { direction: peer.direction })
      this.onChanged()
      return revoked
    }
    if (peer.status === 'disconnected') throw new Rejection('not-paired', '该请求尚未处理，请先接受或拒绝')
    return peer
  }

  // The far node revoked this pairing and said so on the channel (FR-09/MC-04): mark the local
  // record revoked whether it was paired or merely disconnected, so its teams' copies can be
  // dropped and no channel is opened again.
  markRevoked(id: string): Peer {
    const peer = this.peers.get(id)
    if (peer.status === 'revoked') return peer
    const revoked = this.peers.setStatus(id, 'revoked', this.now())
    this.trail('peer_pair_removed', id, { direction: peer.direction })
    this.onChanged()
    return revoked
  }

  // The operator's manual bridge path for a paired peer (design-T9b §5.2 fallback). Persists the
  // path on the record and tells the channel hub to drop its cached command for that target.
  setBridgePath(id: string, path: string | null): Peer {
    const peer = this.peers.get(id)
    if (peer.status === 'revoked') throw new Rejection('peer-revoked', '该节点已撤销互信')
    const updated = this.peers.update(id, { bridgePath: path })
    this.onBridgePathChanged?.(peer.target)
    this.onChanged()
    return updated
  }

  // The operator's callback target for a peer (the address the far node dials back to): edits what
  // every handshake this node dials out will carry, without redoing the pairing from scratch.
  setCallbackTarget(id: string, target: string | null): Peer {
    const peer = this.peers.get(id)
    if (peer.status === 'revoked') throw new Rejection('peer-revoked', '该节点已撤销互信')
    const updated = this.peers.update(id, { callbackTarget: target ?? null })
    this.onChanged()
    return updated
  }

  // The other node's connection dropped: paired goes to disconnected; a revoked record stays revoked.
  markDisconnected(id: string): Peer {
    const peer = this.peers.get(id)
    if (peer.status !== 'paired') throw new Rejection('not-paired', '该节点未配对')
    const updated = this.peers.setStatus(id, 'disconnected')
    this.onChanged()
    return updated
  }

  // The outbound channel hub holds one transport per paired peer; its ssh channel's life counts
  // as one connection of the pairing, released through releaseChannel (FR-06).
  holdChannel(peerId: string, token: object): void {
    const conns = this.live.get(peerId) ?? new Set<object>()
    conns.add(token)
    this.live.set(peerId, conns)
  }

  releaseChannel(peerId: string, token: object): void {
    this.release(peerId, token)
  }

  // One connection fewer: the record goes disconnected only when this was the last one (FR-06).
  private release(peerId: string, token: object): void {
    const held = this.live.get(peerId)
    if (!held?.delete(token)) return
    if (held.size === 0) {
      this.live.delete(peerId)
      try { this.markDisconnected(peerId) } catch { /* already revoked or gone: nothing to mark */ }
    }
  }

  // A contact went through: the last-contact time moves for a paired peer alone.
  touch(id: string): Peer {
    const peer = this.peers.get(id)
    return peer.status === 'paired' ? this.peers.update(id, { lastContactAt: this.now() }) : peer
  }

  // The bridge on the other node's machine claims the loopback connection it opens as a peer's
  // (design-T9b §6.2/§6.3): the record must exist and be paired, the claimed node id must match,
  // and the connection's side follows this node's own record — an inbound record means the other
  // node dialed in, so it is the initiator; an outbound record means it is the executor. The
  // connection is held to PEER_METHODS for that side from now on (FR-07).
  claim(connection: Connection, client: { peerId: string; nodeId: string; direction: 'initiator' | 'executor' }): { peerId: string; direction: 'initiator' | 'executor'; nodeId: string } {
    const peer = this.peers.get(client.peerId)
    if (peer.status !== 'paired') throw new Rejection('not-paired', '该节点未配对，不能建立通道')
    if (peer.nodeId !== client.nodeId) {
      this.trail('node_id_mismatch', peer.id, { claimedNodeId: client.nodeId, heldNodeId: peer.nodeId })
      throw new Rejection('node-id-mismatch', '通道节点身份与配对记录不一致')
    }
    // §6.3: this side's record direction derives the connection's side. inbound (the other dialed
    // in) → it is the initiator; outbound (this node dialed out) → it is the executor.
    const direction = peer.direction === 'inbound' ? 'initiator' : 'executor'
    connection.peer = { peerId: peer.id, direction, nodeId: peer.nodeId }
    const conns = this.live.get(peer.id) ?? new Set<object>()
    conns.add(connection)
    this.live.set(peer.id, conns)
    connection.onClose(() => {
      // FR-06: the channel dropped. The record goes back to disconnected only when no connection
      // of this pairing is left — one channel closing (a callback bridge, an old transport) never
      // disconnects the others.
      this.release(peer.id, connection)
    })
    return { peerId: peer.id, direction, nodeId: peer.nodeId }
  }

  private open(requestId: string): Peer {
    const peer = this.peers.find(requestId)
    if (!peer || peer.status === 'revoked') throw new Rejection('no-open-request', '没有进行中的配对请求')
    if (peer.status === 'paired') throw new Rejection('no-open-request', '该节点已配对')
    return peer
  }

  private trail(kind: Parameters<PeerAuditStore['record']>[0]['kind'], peerId: string, data: Record<string, unknown>): void {
    this.audit.record({ kind, peerId, data })
  }

  // This node's audit trail for the node-activity page (FR-10): read-only, filtered by kind, peer
  // or time; the export hands over everything held. Both stay local — never a PEER_METHOD.
  auditList(filter: { kind?: PeerAuditKind; peerId?: string; since?: number } = {}): PeerAuditEvent[] {
    return this.audit.list(filter)
  }
  auditExport(): PeerAuditEvent[] {
    return this.audit.export()
  }
}