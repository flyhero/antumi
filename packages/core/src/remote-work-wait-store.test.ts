import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_APPROVAL_WAIT_MS, DEFAULT_QUEUE_TIMEOUT_MS, DEFAULT_UNREACHABLE_TOLERANCE_MS, PEER_RATE_LIMIT, type RemoteWorkWait } from '@antumi/protocol'
import { TaskStore } from './task-store'
import { PeerStore } from './peer-store'
import { PeerAuditStore } from './peer-audit-store'
import { RemoteWorkStore } from './remote-work-store'
import { RemoteWorkService } from './remote-work-service'
import { RemoteWorkWaitStore } from './remote-work-wait-store'
import { RemoteWorkSettingsStore } from './remote-work-settings'
import { RemoteWorkWaitService } from './remote-work-wait-service'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('cross-host wait persistence and settings (FR-04/FR-06, 十节)', () => {
  let dir: string
  let file: string
  beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-rwwaitdb-')); file = path.join(dir, 'antumi.db'); new TaskStore(file).close() })
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  it('keeps an open wait across a restart so its timeout still settles the work', () => {
    let now = 1_000
    const peers = new PeerStore(file, () => now)
    const works = new RemoteWorkStore(file, () => now)
    const audit = new PeerAuditStore(file, undefined, () => now)
    const store = new RemoteWorkWaitStore(file)
    const remoteWorks = new RemoteWorkService(works, peers, audit, { now: () => now })
    const peer = peers.save({ id: id(9), name: 'Box', target: 'dev@box', autoAccept: true, nodeId: 'node-b', publicKeyFingerprint: 'fp', direction: 'outbound', status: 'paired', createdAt: now, revokedAt: null, lastContactAt: now, bridgePath: null })
    const work = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(2), peerId: peer.id, ref: 'r-1', instruction: 'do it', capability: 'develop' })
    const opened = new RemoteWorkWaitService(works, audit, { now: () => now, store, waitLimitMs: 30_000 }).enter(work.id, 'approval', 'wait', { requestId: 'ask-1', title: 'Run tests', detail: 'npm test' })
    expect(opened.requestId).toBe('ask-1')
    store.close(); works.close(); audit.close(); peers.close()

    // Reopen everything at a time past the wait limit: the new service reads the persisted wait.
    now += 31_000
    const peers2 = new PeerStore(file, () => now)
    const works2 = new RemoteWorkStore(file, () => now)
    const audit2 = new PeerAuditStore(file, undefined, () => now)
    const store2 = new RemoteWorkWaitStore(file)
    const restarted = new RemoteWorkWaitService(works2, audit2, { now: () => now, store: store2, waitLimitMs: 30_000 })
    expect(restarted.waiting(work.id)).toMatchObject({ id: opened.id, state: 'waiting', title: 'Run tests' })
    expect(restarted.sweep()).toHaveLength(1)
    expect(works2.get(work.id).state).toBe('failed')
    expect(works2.get(work.id).error?.reason).toBe('timeout')
    store2.close(); works2.close(); audit2.close(); peers2.close()
  })

  it('auto-confirms an open wait by its preset after the extreme timeout (FR-04, D8②)', () => {
    let now = 1_000
    const peers = new PeerStore(file, () => now)
    const works = new RemoteWorkStore(file, () => now)
    const audit = new PeerAuditStore(file, undefined, () => now)
    const store = new RemoteWorkWaitStore(file)
    const remoteWorks = new RemoteWorkService(works, peers, audit, { now: () => now })
    const peer = peers.save({ id: id(9), name: 'Box', target: 'dev@box', autoAccept: true, nodeId: 'node-b', publicKeyFingerprint: 'fp', direction: 'outbound', status: 'paired', createdAt: now, revokedAt: null, lastContactAt: now, bridgePath: null })
    const work = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(2), peerId: peer.id, ref: 'r-1', instruction: 'do it', capability: 'develop' })
    const service = new RemoteWorkWaitService(works, audit, { now: () => now, store, waitLimitMs: 30_000 })
    service.enter(work.id, 'approval', 'autoConfirm')
    now += 59_000
    expect(service.sweep()).toHaveLength(0)
    now += 1_000
    expect(service.sweep()[0]).toMatchObject({ state: 'autoConfirmed', autoConfirmedAt: now })
    expect(works.get(work.id).state).toBe('autoConfirmed')
    expect(works.get(work.id).result).toBe('审批按拒绝自动确认')
    expect(audit.list({ kind: 'auto_confirmed' })).toHaveLength(1)
    store.close(); works.close(); audit.close(); peers.close()
  })

  it('holds a forwarded question on the initiator without rewriting the remote work (FR-04, D8①)', () => {
    let now = 1_000
    const peers = new PeerStore(file, () => now)
    const works = new RemoteWorkStore(file, () => now)
    const audit = new PeerAuditStore(file, undefined, () => now)
    const store = new RemoteWorkWaitStore(file)
    const remoteWorks = new RemoteWorkService(works, peers, audit, { now: () => now })
    const peer = peers.save({ id: id(9), name: 'Box', target: 'dev@box', autoAccept: true, nodeId: 'node-b', publicKeyFingerprint: 'fp', direction: 'outbound', status: 'paired', createdAt: now, revokedAt: null, lastContactAt: now, bridgePath: null })
    const work = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(2), peerId: peer.id, ref: 'r-1', instruction: 'do it', capability: 'develop' })
    const service = new RemoteWorkWaitService(works, audit, { now: () => now, store, waitLimitMs: 30_000 })
    service.enter(work.id, 'question', 'wait')
    service.forward(work.id)
    expect(works.get(work.id).state).toBe('running')
    const card = service.receiveForward(work.id, {
      workId: work.id, state: 'forwarded', kind: 'question', requestId: 'ask-3', title: 'Which branch?', detail: 'main or dev?'
    })
    expect(card.side).toBe('initiator')
    expect(service.list().filter((wait: RemoteWorkWait) => wait.state === 'waiting')).toHaveLength(1)
    expect(service.answer(work.id).state).toBe('handled')
    expect(service.waiting(work.id)).toBeNull()
    expect(works.get(work.id).state).toBe('running')
    store.close(); works.close(); audit.close(); peers.close()
  })

  it('persists the configurable wait mode and timeouts (D8②/FR-06)', () => {
    const settings = new RemoteWorkSettingsStore(file)
    expect(settings.get()).toEqual({
      waitMode: 'wait', approvalWaitTimeoutMs: DEFAULT_APPROVAL_WAIT_MS,
      queueTimeoutMs: DEFAULT_QUEUE_TIMEOUT_MS, unreachableToleranceMs: DEFAULT_UNREACHABLE_TOLERANCE_MS,
      peerRateLimit: PEER_RATE_LIMIT
    })
    settings.save({ waitMode: 'autoConfirm', approvalWaitTimeoutMs: 600_000, queueTimeoutMs: 60_000, unreachableToleranceMs: 3_600_000, peerRateLimit: 120 })
    settings.close()
    const reopened = new RemoteWorkSettingsStore(file)
    expect(reopened.get()).toEqual({
      waitMode: 'autoConfirm', approvalWaitTimeoutMs: 600_000,
      queueTimeoutMs: 60_000, unreachableToleranceMs: 3_600_000, peerRateLimit: 120
    })
    reopened.close()
  })
})
