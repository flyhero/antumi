import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Peer } from '@antumi/protocol'
import { TaskStore } from './task-store'
import { PeerStore } from './peer-store'
import { PeerAuditStore } from './peer-audit-store'
import { PeerService } from './peer-service'

// One database, one clock: both stores and the service read the same `now` so a pairing's timestamps
// are comparable across the pair and the audit.
describe('PeerService', () => {
  let dir: string
  let file: string
  let now: number
  let store: PeerStore
  let audit: PeerAuditStore
  let service: PeerService

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-peersvc-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    store = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    service = new PeerService(store, audit, () => now, () => 'node-a')
  })
  afterEach(() => {
    store.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('adds a peer as a pending outbound request', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(peer.name).toBe('Studio')
    expect(peer.target).toBe('dev@my-box')
    expect(peer.direction).toBe('outbound')
    expect(peer.status).toBe('disconnected')
    expect(peer.nodeId).toBeNull()
    expect(peer.publicKeyFingerprint).toBeNull()
    expect(peer.lastContactAt).toBeNull()
    expect(peer.createdAt).toBe(now)
    expect(store.list()).toHaveLength(1)
    // The trail marks the pairing's completion, not its opening request (FR-10).
    expect(audit.list({ kind: 'peer_pair_created' })).toHaveLength(0)
  })

  it('pairs the peer when the other node confirms its identity', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const paired = service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    expect(paired.status).toBe('paired')
    expect(paired.nodeId).toBe('node-b')
    expect(paired.publicKeyFingerprint).toBe('fp-b')
    expect(paired.lastContactAt).toBe(now)
    // The audit trail records the moment it became trusted.
    expect(audit.list({ kind: 'peer_pair_created', peerId: peer.id })).toHaveLength(1)
  })

  it('pairs the peer at once when autoAccept is on', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    expect(peer.status).toBe('paired')
    expect(peer.lastContactAt).toBe(now)
  })

  it('pairs the inbound request without asking (autoAccept answers the other side)', () => {
    const peer = service.answerRequest({
      requestId: '11111111-1111-4111-8111-111111111111', name: 'Studio', target: 'dev@my-box', autoAccept: true,
      identity: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' }
    })
    expect(peer.direction).toBe('inbound')
    expect(peer.status).toBe('paired')
    expect(peer.nodeId).toBe('node-b')
  })

  it('holds an inbound request open but keeps the identity the owner will confirm', () => {
    const peer = service.answerRequest({
      requestId: '22222222-2222-4222-8222-222222222222', name: 'Studio', target: 'dev@my-box', autoAccept: false,
      identity: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' }
    })
    expect(peer.direction).toBe('inbound')
    expect(peer.status).toBe('disconnected')
    expect(peer.nodeId).toBe('node-b')
    expect(peer.publicKeyFingerprint).toBe('fp-b')
    expect(peer.lastContactAt).toBeNull()
  })

  it('pairs a manual inbound request using the identity saved at answer time', () => {
    // The owner's confirm button reads nodeId/fingerprint off the record (PeerSettings.tsx); had
    // the answer dropped them, confirm would parse an empty id and the pairing would time out.
    const peer = service.answerRequest({
      requestId: '66666666-6666-4666-8666-666666666667', name: 'Studio', target: 'dev@my-box', autoAccept: false,
      identity: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' }
    })
    const paired = service.confirm({
      requestId: peer.id, nodeId: peer.nodeId ?? '', publicKeyFingerprint: peer.publicKeyFingerprint ?? ''
    })
    expect(paired.status).toBe('paired')
    expect(paired.nodeId).toBe('node-b')
    expect(audit.list({ kind: 'peer_pair_created', peerId: peer.id })).toHaveLength(1)
  })

  it('refuses to confirm a request that is not open', () => {
    service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    expect(() => service.confirm({ requestId: '33333333-3333-4333-8333-333333333333', nodeId: 'node-b', publicKeyFingerprint: 'fp' })).toThrow(/配对请求|pairing request/)
  })

  it('refuses a malformed identity from the other node', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(() => service.confirm({ requestId: peer.id, nodeId: '', publicKeyFingerprint: 'fp' })).toThrow(/invalid-identity|身份/)
  })

  it('refuses an identity already held by another peer', () => {
    const first = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: first.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const second = service.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    expect(() => service.confirm({ requestId: second.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-c' })).toThrow(/peer-node-taken|节点身份/)
  })

  it('refuses a request whose target another peer already holds', () => {
    service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(() => service.answerRequest({ requestId: '44444444-4444-4444-8444-444444444444', name: 'Lab', target: 'dev@my-box', autoAccept: false })).toThrow(/already-paired|已配对/)
  })

  it('answers an inbound request again without doubling it (the bridge dials twice)', () => {
    // The other node's bridge dials in twice for one request (a reconnect, a retry): the second
    // answer finds the record already held and returns it, rather than refusing the target as taken.
    const first = service.answerRequest({ requestId: '88888888-8888-4888-8888-888888888888', name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const again = service.answerRequest({ requestId: '88888888-8888-4888-8888-888888888888', name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(again.id).toBe(first.id)
    expect(store.list().filter((peer) => peer.target === 'dev@my-box')).toHaveLength(1)
  })

  it('answers an inbound request whose own record already holds the target (a reconnect)', () => {
    // This node already holds the request; the other node dials again. The record is its own, so the
    // target check does not refuse it — the answer returns the record it holds.
    const held = service.answerRequest({ requestId: '99999999-9999-4999-9999-999999999999', name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const again = service.answerRequest({ requestId: '99999999-9999-4999-9999-999999999999', name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(again.id).toBe(held.id)
    expect(store.list()).toHaveLength(1)
  })

  it('refuses to remove a peer that is still pending', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(() => service.remove(peer.id)).toThrow(/not-paired|尚未配对/)
  })

  it('keeps a refused peer gone for good', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.refuse({ requestId: peer.id })
    expect(store.find(peer.id)).toBeNull()
    expect(() => service.remove(peer.id)).toThrow(/not-found|不存在/)
  })

  it('revokes a paired peer and records it', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    now = 5_000
    service.remove(peer.id)
    const stored = store.get(peer.id)
    expect(stored.status).toBe('revoked')
    expect(stored.revokedAt).toBe(5_000)
    expect(audit.list({ kind: 'peer_pair_removed', peerId: peer.id })).toHaveLength(1)
  })

  it('refuses a request that is already refused', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.refuse({ requestId: peer.id })
    expect(() => service.refuse({ requestId: peer.id })).toThrow(/配对请求|pairing request|不存在/)
  })

  it('records a refusal and drops the request', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.refuse({ requestId: peer.id })
    expect(store.find(peer.id)).toBeNull()
    expect(audit.list({ kind: 'peer_pair_refused', peerId: peer.id })).toHaveLength(1)
  })

  it('marks a paired peer disconnected when it drops off', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    service.markDisconnected(peer.id)
    expect(store.get(peer.id).status).toBe('disconnected')
  })

  it('refuses to mark a revoked peer disconnected', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    service.remove(peer.id)
    expect(() => service.markDisconnected(peer.id)).toThrow(/未配对|not paired/)
  })

  it('notes the last contact of a paired peer', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    now = 9_000
    service.touch(peer.id)
    expect(store.get(peer.id).lastContactAt).toBe(9_000)
  })

  it('refuses to pair a second peer onto the same node id', () => {
    const first = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: first.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const second = service.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    expect(() => service.confirm({ requestId: second.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })).toThrow(/peer-node-taken|节点身份/)
  })

  it('pairs the two sides of one exchange', () => {
    const outbound = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: outbound.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    // The other node did the same to us: its answer arrives as an inbound request we accept.
    const inbound = service.answerRequest({
      requestId: '55555555-5555-4555-8555-555555555555', name: 'Lab', target: 'dev@lab-box', autoAccept: true,
      identity: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }
    })
    expect(inbound.status).toBe('paired')
    expect(store.paired().map((peer: Peer) => peer.nodeId).sort()).toEqual(['node-a', 'node-b'])
  })

  it('sets the manual bridge path on a paired peer', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    const updated = service.setBridgePath(peer.id, '/opt/antumi/peer-bridge.mjs')
    expect(updated.bridgePath).toBe('/opt/antumi/peer-bridge.mjs')
    expect(store.get(peer.id).bridgePath).toBe('/opt/antumi/peer-bridge.mjs')
  })

  it('clears the manual bridge path with null', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    service.setBridgePath(peer.id, '/opt/antumi/peer-bridge.mjs')
    const cleared = service.setBridgePath(peer.id, null)
    expect(cleared.bridgePath).toBeNull()
    expect(store.get(peer.id).bridgePath).toBeNull()
  })

  it('notifies onBridgePathChanged when the path is set', () => {
    const notified: string[] = []
    const svc = new PeerService(store, audit, () => now, () => 'node-a', () => {}, (target) => notified.push(target))
    const peer = svc.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    svc.setBridgePath(peer.id, '/opt/x.mjs')
    expect(notified).toEqual(['dev@my-box'])
  })

  it('refuses to set a bridge path on a revoked peer', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
    service.remove(peer.id)
    expect(() => service.setBridgePath(peer.id, '/opt/x.mjs')).toThrow(/peer-revoked|撤销/)
  })

  it('lists the trail filtered by kind, peer and time (FR-10, the node-activity page)', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    // The filter's own queries still read the whole trail; the page narrows it.
    expect(service.auditList({ kind: 'peer_pair_created' })).toHaveLength(1)
    expect(service.auditList({ peerId: peer.id })).toHaveLength(1)
    expect(service.auditList({ since: now + 1 })).toHaveLength(0)
    expect(service.auditList({ since: now })).toHaveLength(1)
  })

  it('exports the whole trail oldest first (FR-10)', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    service.remove(peer.id)
    const exported = service.auditExport()
    expect(exported.map((event) => event.kind)).toEqual(['peer_pair_created', 'peer_pair_removed'])
    expect(exported.at(0)!.at).toBeLessThanOrEqual(exported.at(-1)!.at)
  })

  it('tells the node after every event lands, so its clients refresh without re-reading (FR-10)', () => {
    const seen: string[] = []
    const watch = new PeerAuditStore(file, undefined, () => now, (event) => seen.push(event.kind))
    try {
      const svc = new PeerService(store, watch, () => now, () => 'node-a')
      const peer = svc.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
      svc.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
      expect(seen).toEqual(['peer_pair_created'])
    } finally {
      watch.close()
    }
  })
})

// The bridge claims the loopback connection it opens as a peer's (design-T9b §6.2/§6.3): core checks
// the record exists and is paired, the node id matches, and the direction follows this side's own
// record — an inbound record means the other node dialed in, so it is the initiator.
describe('PeerService.claim', () => {
  let dir: string
  let file: string
  let now: number
  let store: PeerStore
  let audit: PeerAuditStore
  let service: PeerService
  const closed: Array<() => void> = []

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-peer-claim-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    store = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    service = new PeerService(store, audit, () => now, () => 'node-a')
    closed.length = 0
  })
  afterEach(() => {
    store.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  // A minimal connection stand-in: claim only needs onClose to register the drop.
  function fakeConnection() {
    const listeners: Array<() => void> = []
    return {
      onClose: (listener: () => void) => { listeners.push(listener); closed.push(listener); return () => {} },
      listeners
    }
  }

  it('claims a paired inbound record as the initiator side', () => {
    const peer = service.answerRequest({
      requestId: '66666666-6666-4666-8666-666666666666', name: 'Studio', target: 'dev@my-box', autoAccept: true,
      identity: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' }
    })
    const connection = fakeConnection()
    const held = service.claim(connection as never, { peerId: peer.id, nodeId: 'node-b', direction: 'initiator' })
    expect(held.peerId).toBe(peer.id)
    expect(held.direction).toBe('initiator')
    expect(held.nodeId).toBe('node-b')
    // This side's record is inbound: the other node dialed in, so it is the initiator.
    expect(store.get(peer.id).direction).toBe('inbound')
  })

  it('claims a paired outbound record as the executor side', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    // An outbound record holds the other node's id only once it confirms; paired means it has one.
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const connection = fakeConnection()
    const held = service.claim(connection as never, { peerId: peer.id, nodeId: 'node-b', direction: 'initiator' })
    expect(held.direction).toBe('executor')
    expect(store.get(peer.id).direction).toBe('outbound')
  })

  it('refuses a record that is not paired', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const connection = fakeConnection()
    expect(() => service.claim(connection as never, { peerId: peer.id, nodeId: 'node-b', direction: 'initiator' })).toThrow(/not-paired|未配对/)
  })

  it('refuses a record whose node id does not match (FR-10)', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const connection = fakeConnection()
    expect(() => service.claim(connection as never, { peerId: peer.id, nodeId: 'node-other', direction: 'initiator' })).toThrow(/node-id-mismatch|身份/)
    expect(audit.list({ kind: 'node_id_mismatch', peerId: peer.id })).toHaveLength(1)
  })

  it('refuses a record that is gone', () => {
    const connection = fakeConnection()
    expect(() => service.claim(connection as never, { peerId: '77777777-7777-4777-8777-777777777777', nodeId: 'node-b', direction: 'initiator' })).toThrow(/peer-not-found|节点不存在/)
  })

  it('marks the record disconnected when the connection drops', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const connection = fakeConnection()
    service.claim(connection as never, { peerId: peer.id, nodeId: 'node-b', direction: 'initiator' })
    for (const listener of closed) listener()
    expect(store.get(peer.id).status).toBe('disconnected')
  })
})