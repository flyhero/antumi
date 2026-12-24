import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PEER_RATE_LIMIT } from '@antumi/protocol'
import { TaskStore } from './task-store'
import { PeerStore } from './peer-store'
import { PeerAuditStore } from './peer-audit-store'
import { PeerService } from './peer-service'
import { PeerConnectionGuard } from './peer-connection-guard'

describe('PeerConnectionGuard', () => {
  let dir: string
  let file: string
  let now: number
  let peers: PeerStore
  let audit: PeerAuditStore
  let peerService: PeerService
  let guard: PeerConnectionGuard
  let peerId: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-guard-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    peers = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    peerService = new PeerService(peers, audit, () => now)
    const peer = peerService.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    peerService.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    peerId = peer.id
    guard = new PeerConnectionGuard(peers, audit, { now: () => now })
  })
  afterEach(() => {
    peers.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('lets a paired peer call a method its side may (FR-07)', () => {
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).not.toThrow()
    expect(() => guard.check({ peerId, method: 'remoteWorks.deliverResult', direction: 'executor' })).not.toThrow()
  })

  it('refuses a method outside the whitelist (FR-07)', () => {
    expect(() => guard.check({ peerId, method: 'tasks.list', direction: 'initiator' })).toThrow(/not-allowed|白名单/)
  })

  it('lets either side call the whole whitelist — direction no longer gates methods (FR-07)', () => {
    // The executor pushes work in; the initiator delivers results back; both read inventory.
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'executor' })).not.toThrow()
    expect(() => guard.check({ peerId, method: 'remoteWorks.deliverResult', direction: 'initiator' })).not.toThrow()
    expect(() => guard.check({ peerId, method: 'projects.list', direction: 'executor' })).not.toThrow()
  })

  it('refuses a peer that is not paired (FR-01)', () => {
    const pending = peerService.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    expect(() => guard.check({ peerId: pending.id, method: 'remoteWorks.dispatch', direction: 'initiator' })).toThrow(/not-paired|未配对/)
  })

  it('refuses a revoked peer (FR-01)', () => {
    peerService.remove(peerId)
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).toThrow(/not-paired|未配对/)
  })

  it('refuses a channel whose node id does not match the pairing (FR-10, RV-05)', () => {
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator', identity: { nodeId: 'node-x', publicKeyFingerprint: 'fp-x' } })).toThrow(/node-id-mismatch|节点/)
    // The matching identity passes.
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator', identity: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })).not.toThrow()
  })

  it('records a mismatch and the refusal in the audit (FR-10)', () => {
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator', identity: { nodeId: 'node-x', publicKeyFingerprint: 'fp-x' } })).toThrow()
    expect(audit.list({ kind: 'node_id_mismatch', peerId })).toHaveLength(1)
  })

  it('refuses calls past the per-minute ceiling, and lets them through after the window rolls (FR-10)', () => {
    const limited = new PeerConnectionGuard(peers, audit, { now: () => now, rateLimit: 2 })
    limited.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })
    limited.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })
    expect(() => limited.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).toThrow(/频繁/)
    expect(audit.list({ kind: 'rate_limited', peerId })).toHaveLength(1)
    // The window rolls: a minute later the calls go through again.
    now += 60_000
    expect(() => limited.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).not.toThrow()
  })

  it('takes the ceiling from the options, defaulting to the protocol\'s (FR-10)', () => {
    expect(PEER_RATE_LIMIT).toBe(60)
    const plain = new PeerConnectionGuard(peers, audit, { now: () => now })
    for (let i = 0; i < PEER_RATE_LIMIT; i++) plain.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })
    expect(() => plain.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).toThrow(/频繁/)
  })

  it('refuses a replayed ref (FR-10, 防重放)', () => {
    // A ref the run already took is refused, whatever the method.
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator', ref: 'r-1', squadRunId: 'run-1', taken: new Set(['run-1:r-1']) })).toThrow(/重复派发/)
    // A fresh ref goes through.
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator', ref: 'r-2', squadRunId: 'run-1', taken: new Set(['run-1:r-1']) })).not.toThrow()
  })

  it('records a replay refusal in the audit (FR-10)', () => {
    expect(() => guard.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator', ref: 'r-1', squadRunId: 'run-1', taken: new Set(['run-1:r-1']) })).toThrow()
    expect(audit.list({ kind: 'replay_refused', peerId })).toHaveLength(1)
  })

  it('enforces the monotonic sequence and replay window, and audits refusals (FR-10/LP-04)', () => {
    guard.checkSequence(peerId, 'remoteWorks.dispatch', 'boot-a', 1, now)
    now += 1_000
    expect(() => guard.checkSequence(peerId, 'remoteWorks.dispatch', 'boot-a', 1, now)).toThrow(/stale-sequence|过期/)
    expect(audit.list({ kind: 'replay_refused', peerId })).toHaveLength(1)
    expect(() => guard.checkSequence(peerId, 'teamSync.push', 'boot-a', 102, now)).toThrow(/stale-sequence|过期/)
    expect(audit.list({ kind: 'replay_refused', peerId })).toHaveLength(2)
    // The peer's clock was stepped backwards mid-channel: the sequence still decides, not the wall
    // clock, so a drifted or poisoned timestamp never wedges a legitimate channel.
    now += 6 * 60 * 1000
    expect(() => guard.checkSequence(peerId, 'remoteWorks.deliverResult', 'boot-a', 2, now - 6 * 60 * 1000)).not.toThrow()
    // A new sender process may count from 0 again; only the age window bounds old frames.
    expect(() => guard.checkSequence(peerId, 'remoteWorks.deliverResult', 'boot-b', 1, now)).not.toThrow()
    expect(() => guard.checkSequence(peerId, 'remoteWorks.deliverResult', 'boot-b', 1, now - 25 * 60 * 60 * 1000)).toThrow(/stale-sequence|过期/)
    expect(audit.list({ kind: 'replay_refused', peerId })).toHaveLength(3)
  })

  it('reads a configurable ceiling and counts consecutive refusals for the alarm (FR-10)', () => {
    let limit = 1
    const dynamic = new PeerConnectionGuard(peers, audit, { now: () => now, rateLimit: () => limit })
    dynamic.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })
    expect(() => dynamic.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).toThrow(/频繁/)
    expect(() => dynamic.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).toThrow(/频繁/)
    const events = audit.list({ kind: 'rate_limited', peerId })
    expect(events.map((event) => event.data.consecutive)).toEqual([1, 2])
    // A later allowed call clears the streak.
    now += 60_000
    limit = 3
    expect(() => dynamic.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).not.toThrow()
    limit = 1
    expect(() => dynamic.check({ peerId, method: 'remoteWorks.dispatch', direction: 'initiator' })).toThrow(/频繁/)
    // `list` is newest-first; `export` is chronological, so `.at(-1)` is the latest refusal.
    expect(audit.export().filter((event) => event.kind === 'rate_limited' && event.peerId === peerId).at(-1)?.data.consecutive).toBe(1)
  })

  it('lets an older core that omits the envelope through (FR-08)', () => {
    expect(() => guard.checkSequence(peerId, 'remoteWorks.dispatch', undefined, undefined, undefined)).not.toThrow()
  })
})