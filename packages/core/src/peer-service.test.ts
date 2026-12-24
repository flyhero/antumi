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

  // An inbound answer carries the initiator's side; this node's own callback target is what the
  // far node can dial back to. Defaults are the initiator's facts, not this node's autoAccept.
  const inbound = (overrides: Partial<Parameters<PeerService['answerRequest']>[0]> = {}) => service.answerRequest({
    requestId: '11111111-1111-4111-8111-111111111111', name: 'Studio', target: 'dev@my-box',
    autoAccept: false, callbackTarget: 'me@laptop', callbackName: 'Laptop',
    identity: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' },
    ...overrides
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

  it('keeps an outbound request pending even when autoAccept is on (FR-01 双向确认)', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: true, callbackTarget: 'me@laptop' })
    expect(peer.status).toBe('disconnected')
    expect(peer.autoAccept).toBe(true)
    expect(peer.callbackTarget).toBe('me@laptop')
    expect(peer.lastContactAt).toBeNull()
    expect(audit.list({ kind: 'peer_pair_created', peerId: peer.id })).toHaveLength(0)
  })

  it('never lets the initiator\'s autoAccept skip this node\'s confirmation', () => {
    const peer = inbound({ autoAccept: true })
    expect(peer.direction).toBe('inbound')
    expect(peer.status).toBe('disconnected')
    expect(peer.autoAccept).toBe(false)
    expect(peer.target).toBe('me@laptop')
    expect(peer.name).toBe('Laptop')
    expect(peer.nodeId).toBe('node-a')
  })

  it('pairs the inbound request using this node\'s own autoAccept and callback target', () => {
    // The operator pre-added the initiator with this node's own target and autoAccept flag.
    service.add({ name: 'My laptop', target: 'me@laptop', autoAccept: true })
    const peer = inbound({ autoAccept: false, callbackName: 'ignored' })
    expect(peer.direction).toBe('inbound')
    expect(peer.status).toBe('paired')
    expect(peer.autoAccept).toBe(true)
    expect(peer.name).toBe('My laptop')
    expect(peer.target).toBe('me@laptop')
    expect(peer.nodeId).toBe('node-a')
    expect(store.list()).toHaveLength(1)
  })

  it('requires a reachable callback target before pairing', () => {
    expect(() => inbound({ callbackTarget: undefined })).toThrow(/callback-target-missing|回拨/)
  })

  it('holds an inbound request open but keeps the identity the owner will confirm', () => {
    const peer = inbound({ requestId: '22222222-2222-4222-8222-222222222222', identity: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })
    expect(peer.direction).toBe('inbound')
    expect(peer.status).toBe('disconnected')
    expect(peer.nodeId).toBe('node-b')
    expect(peer.publicKeyFingerprint).toBe('fp-b')
    expect(peer.lastContactAt).toBeNull()
  })

  it('pairs a manual inbound request using the identity saved at answer time', () => {
    // The owner's confirm button reads nodeId/fingerprint off the record (PeerSettings.tsx); had
    // the answer dropped them, confirm would parse an empty id and the pairing would time out.
    const peer = inbound({ requestId: '66666666-6666-4666-8666-666666666667', identity: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })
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

  it('refuses a request whose callback target another peer already holds', () => {
    const held = service.add({ name: 'Old', target: 'me@laptop', autoAccept: false })
    service.confirm({ requestId: held.id, nodeId: 'node-old', publicKeyFingerprint: 'fp-old' })
    expect(() => inbound({ requestId: '44444444-4444-4444-8444-444444444444', identity: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' } })).toThrow(/already-paired|已配对/)
  })

  it('answers an inbound request again without doubling it (the bridge dials twice)', () => {
    // The other node's bridge dials in twice for one request (a reconnect, a retry): the second
    // answer finds the record already held and returns it, rather than refusing the target as taken.
    const first = inbound({ requestId: '88888888-8888-4888-8888-888888888888' })
    const again = inbound({ requestId: '88888888-8888-4888-8888-888888888888' })
    expect(again.id).toBe(first.id)
    expect(store.list().filter((peer) => peer.target === 'me@laptop')).toHaveLength(1)
  })

  it('brings a dropped pairing back on reconnect without asking the owner again (FR-06)', () => {
    const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const first = inbound({ requestId })
    service.confirm({ requestId: first.id, nodeId: 'node-a', publicKeyFingerprint: 'fp-a' })
    service.markDisconnected(first.id)
    now += 5_000
    // The far node reconnects: the same identity gets the pair back at once, never a new request.
    const back = inbound({ requestId })
    expect(back.status).toBe('paired')
    expect(store.get(first.id).lastContactAt).toBe(now)
  })

  it('keeps an unconfirmed inbound request waiting for the owner on a second dial', () => {
    const requestId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const first = inbound({ requestId })
    expect(first.status).toBe('disconnected')
    const again = inbound({ requestId })
    expect(again.status).toBe('disconnected')
    expect(store.get(first.id).lastContactAt).toBeNull()
  })

  it('refuses a reconnect whose hello identity differs from the held record (FR-10)', () => {
    inbound({ requestId: '99999999-9999-4999-9999-999999999999' })
    expect(() => inbound({ requestId: '99999999-9999-4999-9999-999999999999', identity: { nodeId: 'node-other', publicKeyFingerprint: 'fp-other' } })).toThrow(/node-id-mismatch|身份/)
    expect(audit.list({ kind: 'node_id_mismatch', peerId: '99999999-9999-4999-9999-999999999999' })).toHaveLength(1)
  })

  it('refuses a reconnect whose hello fingerprint differs from the held record (FR-10)', () => {
    const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    inbound({ requestId })
    expect(() => inbound({ requestId, identity: { nodeId: 'node-a', publicKeyFingerprint: 'fp-other' } })).toThrow(/node-id-mismatch|身份/)
    expect(audit.list({ kind: 'node_id_mismatch', peerId: requestId })).toHaveLength(1)
  })

  it('refuses to re-pair a dropped record without a complete identity (FR-10)', () => {
    const requestId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const first = inbound({ requestId })
    service.confirm({ requestId: first.id, nodeId: 'node-a', publicKeyFingerprint: 'fp-a' })
    service.markDisconnected(first.id)
    expect(() => inbound({ requestId, identity: undefined })).toThrow(/invalid-identity|身份不完整/)
    expect(store.get(first.id).status).toBe('disconnected')
  })

  it('never auto re-pairs a dropped record whose stored fingerprint is missing (FR-10)', () => {
    const requestId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const first = inbound({ requestId })
    service.confirm({ requestId: first.id, nodeId: 'node-a', publicKeyFingerprint: 'fp-a' })
    service.markDisconnected(first.id)
    store.update(first.id, { publicKeyFingerprint: null })
    expect(() => inbound({ requestId, identity: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' } })).toThrow(/node-id-mismatch|身份/)
    expect(store.get(first.id).status).toBe('disconnected')
  })

  it('pairs the same target again after the pairing was revoked (FR-01)', () => {
    const first = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: first.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    service.remove(first.id)
    expect(store.get(first.id).status).toBe('revoked')
    const again = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(again.id).not.toBe(first.id)
    expect(again.status).toBe('disconnected')
    // The revoked record is history only: it no longer holds the target, so the new request stands.
    expect(store.find(first.id)).toBeNull()
    const paired = service.confirm({ requestId: again.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    expect(paired.status).toBe('paired')
  })

  it('lets the initiator cancel its own request that the far node never answered', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.remove(peer.id)
    // Nothing has paired, so the record goes entirely: no half-held request lingers to trap the user.
    expect(store.find(peer.id)).toBeNull()
    expect(audit.list({ kind: 'peer_pair_removed', peerId: peer.id })).toHaveLength(1)
    // The same target can be added again afterwards.
    expect(service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false }).status).toBe('disconnected')
  })

  it('still refuses to remove an inbound request before its owner settles it', () => {
    const peer = inbound()
    expect(() => service.remove(peer.id)).toThrow(/not-paired|尚未处理/)
  })

  it('revokes an inbound pairing that only dropped offline (it was settled before)', () => {
    const peer = inbound()
    service.confirm({ requestId: peer.id, nodeId: 'node-a', publicKeyFingerprint: 'fp-a' })
    service.markDisconnected(peer.id)
    expect(store.get(peer.id).status).toBe('disconnected')
    const revoked = service.remove(peer.id)
    expect(revoked.status).toBe('revoked')
    expect(store.get(peer.id).status).toBe('revoked')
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
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    service.markDisconnected(peer.id)
    expect(store.get(peer.id).status).toBe('disconnected')
  })

  it('refuses to mark a revoked peer disconnected', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    service.remove(peer.id)
    expect(() => service.markDisconnected(peer.id)).toThrow(/未配对|not paired/)
  })

  it('notes the last contact of a paired peer', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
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
    service.add({ name: 'My laptop', target: 'me@laptop', autoAccept: true })
    const received = inbound({ requestId: '55555555-5555-4555-8555-555555555555', autoAccept: true })
    expect(received.status).toBe('paired')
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
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    service.remove(peer.id)
    expect(() => service.setBridgePath(peer.id, '/opt/x.mjs')).toThrow(/peer-revoked|撤销/)
  })

  it('sets the callback target on an open request without redoing the pairing', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(peer.callbackTarget).toBeNull()
    const updated = service.setCallbackTarget(peer.id, 'me@studio')
    expect(updated.callbackTarget).toBe('me@studio')
    expect(store.get(peer.id).callbackTarget).toBe('me@studio')
  })

  it('clears the callback target with null', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false, callbackTarget: 'me@studio' })
    const cleared = service.setCallbackTarget(peer.id, null)
    expect(cleared.callbackTarget).toBeNull()
    expect(store.get(peer.id).callbackTarget).toBeNull()
  })

  it('refuses to set a callback target on a revoked peer', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    service.remove(peer.id)
    expect(() => service.setCallbackTarget(peer.id, 'me@studio')).toThrow(/peer-revoked|撤销/)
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
    service.add({ name: 'My laptop', target: 'me@laptop', autoAccept: true })
    const peer = service.answerRequest({
      requestId: '66666666-6666-4666-8666-666666666666', name: 'Studio', target: 'dev@my-box',
      autoAccept: false, callbackTarget: 'me@laptop', callbackName: 'Laptop',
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

  it('keeps the pairing connected while another connection of the pairing is live (FR-06)', () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    // The outbound work channel is live; the callback bridge claims a second connection.
    const channel = { id: 'outbound-channel' }
    service.holdChannel(peer.id, channel)
    const connection = fakeConnection()
    service.claim(connection as never, { peerId: peer.id, nodeId: 'node-b', direction: 'initiator' })
    // The callback channel closes: the work channel is still up, so the record stays paired.
    for (const listener of closed) listener()
    expect(store.get(peer.id).status).toBe('paired')
    // Only when the last connection drops does the record go disconnected.
    service.releaseChannel(peer.id, channel)
    expect(store.get(peer.id).status).toBe('disconnected')
  })
})