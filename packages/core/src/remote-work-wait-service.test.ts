import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_APPROVAL_WAIT_MS, type RemoteWork, type RemoteWorkWait } from '@antumi/protocol'
import { TaskStore } from './task-store'
import { PeerStore } from './peer-store'
import { RemoteWorkStore } from './remote-work-store'
import { PeerAuditStore } from './peer-audit-store'
import { PeerService } from './peer-service'
import { RemoteWorkService } from './remote-work-service'
import { RemoteWorkWaitService, type WaitNotice } from './remote-work-wait-service'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('RemoteWorkWaitService', () => {
  let dir: string
  let file: string
  let now: number
  let peers: PeerStore
  let works: RemoteWorkStore
  let audit: PeerAuditStore
  let peerService: PeerService
  let remoteWorks: RemoteWorkService
  let service: RemoteWorkWaitService
  let peerId: string
  let work: RemoteWork

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-rwwait-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    peers = new PeerStore(file, () => now)
    works = new RemoteWorkStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    peerService = new PeerService(peers, audit, () => now)
    const peer = peerService.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    peerService.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    peerId = peer.id
    remoteWorks = new RemoteWorkService(works, peers, audit, { now: () => now })
    service = new RemoteWorkWaitService(works, audit, { now: () => now })
    work = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(2), peerId, ref: 'r-1', instruction: 'do it', capability: 'develop' })
  })
  afterEach(() => {
    peers.close()
    works.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('puts the work on hold when its member stops on an approval (FR-04)', () => {
    const wait = service.enter(work.id, 'approval')
    expect(wait.kind).toBe('approval')
    expect(wait.mode).toBe('wait')
    expect(wait.state).toBe('waiting')
    expect(works.get(work.id).state).toBe('awaiting')
    expect(audit.list({ kind: 'approval_handled' })).toHaveLength(0)
  })

  it('puts the work on hold when its member asks a question (FR-04)', () => {
    const wait = service.enter(work.id, 'question')
    expect(wait.kind).toBe('question')
    expect(works.get(work.id).state).toBe('awaiting')
  })

  it('lets the remote human handle the wait and the work goes on (FR-04)', () => {
    service.enter(work.id, 'approval')
    const handled = service.handle(work.id)
    expect(handled.state).toBe('handled')
    expect(works.get(work.id).state).toBe('running')
    expect(audit.list({ kind: 'approval_handled', peerId })).toHaveLength(1)
  })

  it('hands a question to the initiator and marks the work answered-on-behalf (FR-04, D8①)', () => {
    service.enter(work.id, 'question')
    const forwarded = service.forward(work.id)
    expect(forwarded.state).toBe('handled')
    expect(works.get(work.id).state).toBe('running')
    expect(audit.list({ kind: 'question_forwarded', peerId })).toHaveLength(1)
  })

  it('refuses to hand an approval to the initiator (FR-04, D3)', () => {
    service.enter(work.id, 'approval')
    expect(() => service.forward(work.id)).toThrow(/只有提问/)
  })

  it('expires a wait the remote human never answered, and fails the work (FR-04)', () => {
    service.enter(work.id, 'approval')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS
    const expired = service.expire(work.id)
    expect(expired.state).toBe('expired')
    const settled = works.get(work.id)
    expect(settled.state).toBe('failed')
    expect(settled.error?.reason).toBe('timeout')
  })

  it('auto-confirms a wait past the extreme timeout, and records it (FR-04, D8②)', () => {
    service.enter(work.id, 'approval', 'autoConfirm')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS * 2
    const confirmed = service.autoConfirm(work.id)
    expect(confirmed.state).toBe('autoConfirmed')
    const settled = works.get(work.id)
    expect(settled.state).toBe('autoConfirmed')
    expect(audit.list({ kind: 'auto_confirmed', peerId })).toHaveLength(1)
  })

  it('settles an auto-confirmed question as returned unanswered (FR-04)', () => {
    service.enter(work.id, 'question', 'autoConfirm')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS * 2
    service.autoConfirm(work.id)
    expect(audit.list({ kind: 'auto_confirmed', peerId })[0]?.data).toMatchObject({ kind: 'question' })
  })

  it('sweeps the waits that ran past their mode (FR-04)', () => {
    const waiting = service.enter(work.id, 'approval')
    const other = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(3), peerId, ref: 'r-2', instruction: 'go', capability: 'develop' })
    service.enter(other.id, 'question', 'autoConfirm')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS
    const swept = service.sweep()
    expect(swept.map((wait) => wait.id)).toEqual([waiting.id])
    expect(works.get(work.id).state).toBe('failed')
    expect(works.get(other.id).state).toBe('awaiting')
  })

  it('refuses to enter a wait for a work that is not running', () => {
    remoteWorks.cancel(work.id)
    expect(() => service.enter(work.id, 'approval')).toThrow(/不在运行/)
  })

  it('leaves a cancelled work cancelled when its wait later expires (FR-06/FR-09)', () => {
    const notices: WaitNotice[] = []
    const notifying = new RemoteWorkWaitService(works, audit, { now: () => now, onNotify: (event) => notices.push(event) })
    notifying.enter(work.id, 'approval')
    remoteWorks.cancel(work.id)
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS
    notifying.sweep()
    expect(works.get(work.id).state).toBe('cancelled')
    expect(notices).toHaveLength(0)
  })

  it('does not rewrite a cancelled work when a late answer or auto-confirm arrives (FR-09)', () => {
    service.enter(work.id, 'question', 'autoConfirm')
    remoteWorks.cancel(work.id)
    service.handle(work.id)
    expect(works.get(work.id).state).toBe('cancelled')
    const other = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(3), peerId, ref: 'r-2', instruction: 'go', capability: 'develop' })
    service.enter(other.id, 'approval', 'autoConfirm')
    remoteWorks.cancel(other.id)
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS * 2
    service.sweep()
    expect(works.get(other.id).state).toBe('cancelled')
  })

  it('closes an open wait quietly when the work ends elsewhere', () => {
    service.enter(work.id, 'approval')
    remoteWorks.cancel(work.id)
    const closed = service.close(work.id)
    expect(closed?.state).toBe('handled')
    expect(service.waiting(work.id)).toBeNull()
    expect(works.get(work.id).state).toBe('cancelled')
    expect(service.close(work.id)).toBeNull()
  })

  it('refuses to handle a wait that is not waiting', () => {
    service.enter(work.id, 'approval')
    service.handle(work.id)
    expect(() => service.handle(work.id)).toThrow(/没有在等待/)
  })

  it('refuses to auto-confirm a wait that is not in auto-confirm mode', () => {
    service.enter(work.id, 'approval', 'wait')
    expect(() => service.autoConfirm(work.id)).toThrow(/不是自动确认/)
  })

  it('refuses to expire a wait that is not in the waiting mode', () => {
    service.enter(work.id, 'approval', 'autoConfirm')
    expect(() => service.expire(work.id)).toThrow(/不等待超时/)
  })

  it('notifies the configured channels when a wait expires or auto-confirms (FR-04, D8②)', () => {
    const notices: WaitNotice[] = []
    const notifying = new RemoteWorkWaitService(works, audit, { now: () => now, onNotify: (event) => notices.push(event) })
    notifying.enter(work.id, 'approval')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS
    notifying.sweep()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ workId: work.id, kind: 'approval', outcome: 'expired' })
    // An auto-confirm notifies too, with its own outcome.
    const other = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(3), peerId, ref: 'r-2', instruction: 'go', capability: 'develop' })
    notifying.enter(other.id, 'question', 'autoConfirm')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS + DEFAULT_APPROVAL_WAIT_MS * 2
    notifying.sweep()
    expect(notices).toHaveLength(2)
    expect(notices[1]).toMatchObject({ workId: other.id, kind: 'question', outcome: 'autoConfirmed' })
  })

  it('notifies nobody when no channel is configured', () => {
    service.enter(work.id, 'approval')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS
    expect(() => service.sweep()).not.toThrow()
  })

  it('records requestedAt and seenAt so push latency and human handling time stay separate (HC-06)', () => {
    const notices: WaitNotice[] = []
    const timed = new RemoteWorkWaitService(works, audit, { now: () => now, onNotify: (event) => notices.push(event) })
    const entered = timed.enter(work.id, 'approval')
    expect(entered.requestedAt).toBe(1_000)
    expect(entered.seenAt).toBeNull()
    now = 1_000 + 2_000
    const seen = timed.seen(work.id)
    expect(seen.seenAt).toBe(3_000)
    expect(timed.seen(work.id).seenAt).toBe(3_000)
    now = 3_000 + 5_000
    timed.handle(work.id)
    expect(audit.list({ kind: 'approval_handled' })[0]?.data).toMatchObject({ requestedAt: 1_000, seenAt: 3_000, waitedMs: 7_000 })
  })

  it('delivers the preset result when auto-confirmed so the work is not an empty hang (HC-03)', () => {
    service.enter(work.id, 'approval', 'autoConfirm')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS * 2
    service.autoConfirm(work.id)
    expect(works.get(work.id).result).toBe('审批按拒绝自动确认')
    expect(works.get(work.id).error?.reason).toBe('timeout')
    // A terminal autoConfirmed work is never reopened by send-back; the leader retries or reassigns.
    expect(() => remoteWorks.sendBack(work.id, '继续')).toThrow(/待验收/)
  })

  it('records who handled a wait and the enumerated outcome (FR-10)', () => {
    service.enter(work.id, 'approval')
    service.handle(work.id)
    expect(audit.list({ kind: 'approval_handled', peerId })[0]?.data).toMatchObject({ handler: 'executor', outcome: 'handled' })
  })

  it('audits a forwarded question answered by the initiator and a timeout auto-confirm (FR-10)', () => {
    service.enter(work.id, 'question')
    service.forward(work.id)
    expect(audit.list({ kind: 'question_forwarded', peerId })[0]?.data).toMatchObject({ handler: 'executor', outcome: 'forwarded' })
    const initiatorWait = service.receiveForward(work.id, { workId: work.id, state: 'forwarded', kind: 'question', title: 'Which API?' })
    service.answer(initiatorWait.workId)
    expect(audit.list({ kind: 'question_answered', peerId })[0]?.data).toMatchObject({ handler: 'initiator', outcome: 'answered' })

    const other = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(2), peerId, ref: 'r-2', instruction: 'go', capability: 'develop' })
    service.enter(other.id, 'approval', 'autoConfirm')
    now = 1_000 + DEFAULT_APPROVAL_WAIT_MS * 2
    service.autoConfirm(other.id)
    expect(audit.list({ kind: 'auto_confirmed', peerId })[0]?.data).toMatchObject({ handler: 'system', outcome: 'autoConfirmed', mode: 'autoConfirm' })
  })
})