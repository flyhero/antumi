import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_REMOTE_WORK_RETRIES, PEER_AUDIT_RETENTION_MS, type RemoteWork, type RemoteWorkDispatch } from '@antumi/protocol'
import { TaskStore } from './task-store'
import { PeerStore } from './peer-store'
import { RemoteWorkStore } from './remote-work-store'
import { PeerAuditStore } from './peer-audit-store'
import { PeerService } from './peer-service'
import { RemoteWorkService, remoteWorkFailureOf } from './remote-work-service'
import { SquadStore } from './squad-store'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('RemoteWorkService', () => {
  let dir: string
  let file: string
  let now: number
  let peers: PeerStore
  let works: RemoteWorkStore
  let audit: PeerAuditStore
  let peerService: PeerService
  let service: RemoteWorkService
  let peerId: string
  let squadStore: SquadStore

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-rwsvc-'))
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
    squadStore = new SquadStore(file, () => now)
    // A run holding its leader's conversation, so the delivery source can resolve where a settled
    // result rides to (FR-05).
    squadStore.saveRun({
      id: id(1), taskId: 'task-1', leaderConversationId: id(3), state: 'running', permissionMode: 'ask',
      allowBypass: false, summary: null, works: [], delivery: null, createdAt: now, updatedAt: now,
      squad: {
        id: id(7), name: 'Team', description: '', instructions: '', leaderId: id(1), archivedAt: null, createdAt: now, updatedAt: now,
        members: [
          { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly', model: null, effort: null, role: '' },
          { id: id(2), name: 'Dev', agent: 'codex', capability: 'develop', model: null, effort: null, role: '' }
        ]
      }
    })
    service = new RemoteWorkService(works, peers, audit, { now: () => now, leaderOf: (runId) => { try { return squadStore.run(runId).leaderConversationId } catch { return null } } })
  })
  afterEach(() => {
    peers.close()
    works.close()
    audit.close()
    squadStore.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const dispatch = (fields: Partial<RemoteWorkDispatch> = {}): RemoteWork => service.dispatch({
    squadRunId: id(1), memberId: id(2), peerId, ref: 'r-1', instruction: 'do it', capability: 'develop', ...fields
  })

  // The leader accepts a settled work: the delivery service carries it to the run's leader
  // conversation and moves a completed work to delivered (FR-05).
  const accept = (workId: string): RemoteWork => {
    const source = service.deliverySource()
    source.acknowledge(source.pending(id(3)))
    return works.get(workId)
  }

  it('dispatches a work as running when the peer is paired', () => {
    const work = dispatch()
    expect(work.state).toBe('running')
    expect(work.attempts).toBe(1)
    expect(work.ref).toBe('r-1')
    expect(work.delivered).toBe(false)
    expect(works.list()).toHaveLength(1)
    expect(audit.list({ kind: 'remote_work_dispatched', peerId })).toHaveLength(1)
  })

  it('records a work under the id the initiator named, so its result finds it (FR-05)', () => {
    const named = id(42)
    const work = dispatch({ workId: named })
    expect(work.id).toBe(named)
    expect(works.get(named).id).toBe(named)
    // A result carrying that id settles the record; an unknown id finds nothing.
    expect(service.deliverResult({ workId: named, state: 'completed', result: 'done', error: null, git: null }).state).toBe('completed')
    expect(() => works.get(id(43))).toThrow(/远端工作不存在/)
  })

  it('takes one work per ref per run, and never the same peer twice (防重放)', () => {
    const first = dispatch()
    // A replayed dispatch with the same ref returns the work it made, not a second one.
    const again = dispatch()
    expect(again.id).toBe(first.id)
    expect(works.list()).toHaveLength(1)
    // Another run's ref is another work.
    const other = dispatch({ squadRunId: id(9), ref: 'r-2' })
    expect(other.id).not.toBe(first.id)
    expect(works.list()).toHaveLength(2)
  })

  it('refuses a dispatch to a peer that is not paired', () => {
    const pending = peerService.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    expect(() => dispatch({ peerId: pending.id })).toThrow(/not-paired|未配对/)
  })

  it('refuses a dispatch to a revoked peer', () => {
    peerService.remove(peerId)
    expect(() => dispatch()).toThrow(/撤销互信|revoked/)
  })

  it('queues a dispatch when the peer is unreachable, and fails it when the queue times out', () => {
    const offline = peerService.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    peerService.confirm({ requestId: offline.id, nodeId: 'node-lab', publicKeyFingerprint: 'fp-lab' })
    service.setReachable(offline.id, false)
    const queued = dispatch({ peerId: offline.id })
    expect(queued.state).toBe('queued')
    // The queue waits its default five minutes, then the work fails for the leader to retry (FR-06).
    now = 1_000 + 4 * 60_000
    expect(service.sweep()).toHaveLength(0)
    now = 1_000 + 5 * 60_000
    const swept = service.sweep()
    expect(swept).toHaveLength(1)
    expect(swept[0]?.id).toBe(queued.id)
    expect(swept[0]?.state).toBe('failed')
    expect(swept[0]?.error?.reason).toBe('timeout')
  })

  it('starts a queued work when its channel comes back, and only from the queue (FR-06)', () => {
    const offline = peerService.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    peerService.confirm({ requestId: offline.id, nodeId: 'node-lab', publicKeyFingerprint: 'fp-lab' })
    service.setReachable(offline.id, false)
    const queued = dispatch({ peerId: offline.id })
    expect(queued.state).toBe('queued')
    const started = service.start(queued.id)
    expect(started.state).toBe('running')
    expect(() => service.start(queued.id)).toThrow(/排队|not-queued/)
  })

  it('keeps the pairing record intact when a channel fails transiently (FR-06/FR-10)', () => {
    service.setReachable(peerId, false)
    // The durable pairing stays paired: a connection blip never rewrites trust.
    expect(peers.get(peerId).status).toBe('paired')
    expect(dispatch().state).toBe('queued')
    service.setReachable(peerId, true)
    expect(peers.get(peerId).status).toBe('paired')
  })

  it('never revives a revoked pairing through reachability (FR-10)', () => {
    peerService.remove(peerId)
    service.setReachable(peerId, true)
    expect(peers.get(peerId).status).toBe('revoked')
    expect(() => dispatch()).toThrow(/撤销互信|revoked/)
  })

  it('keeps the git facts read before a work is cancelled (FR-05/FR-06)', () => {
    const work = dispatch()
    const cancelled = service.cancel(work.id, { branch: 'antumi/x', head: 'abc123', commits: 2, changes: 0, error: null })
    expect(cancelled.state).toBe('cancelled')
    expect(cancelled.git).toMatchObject({ branch: 'antumi/x', commits: 2 })
  })

  it('keeps validation failures apart from a refusal in the protocol enum (FR-06/FR-07)', () => {
    expect(remoteWorkFailureOf('permission-widened')).toBe('permission-widened')
    expect(remoteWorkFailureOf('agent-missing')).toBe('agent-missing')
    expect(remoteWorkFailureOf('agent-capacity')).toBe('timeout')
    expect(remoteWorkFailureOf('some-internal-code')).toBe('refused')
  })

  it('times out a queued work even when its peer shows paired again without a forward', () => {
    const offline = peerService.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    peerService.confirm({ requestId: offline.id, nodeId: 'node-lab', publicKeyFingerprint: 'fp-lab' })
    service.setReachable(offline.id, false)
    const queued = dispatch({ peerId: offline.id })
    // The channel came back (paired) but the work was never forwarded: it still may not sit in the
    // queue forever past its timeout (FR-06).
    service.setReachable(offline.id, true)
    now = 1_000 + 5 * 60_000
    const swept = service.sweep()
    expect(swept.map((work) => work.id)).toEqual([queued.id])
    expect(swept[0]?.state).toBe('failed')
    expect(swept[0]?.error?.reason).toBe('timeout')
  })

  it('takes the queue timeout from the options', () => {
    const offline = peerService.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    peerService.confirm({ requestId: offline.id, nodeId: 'node-lab', publicKeyFingerprint: 'fp-lab' })
    const quick = new RemoteWorkService(works, peers, audit, { now: () => now, queueTimeoutMs: 10_000 })
    quick.setReachable(offline.id, false)
    const queued = quick.dispatch({ squadRunId: id(2), memberId: id(2), peerId: offline.id, ref: 'q-1', instruction: 'go', capability: 'develop' })
    expect(queued.state).toBe('queued')
    now = 1_000 + 10_000
    expect(quick.sweep().map((work) => work.id)).toEqual([queued.id])
  })

  it('retries a settled work up to three times, then refuses (FR-06)', () => {
    const first = dispatch()
    service.fail(first.id, { reason: 'refused', detail: '拒绝' })
    // One retry: a new work under the same ref, pointing at the one it replaces. The peer is
    // paired, so the retry starts right away (FR-06). The attempts count up the chain.
    const second = service.retry(first.id)
    expect(second.retryOf).toBe(first.id)
    expect(second.state).toBe('running')
    expect(second.attempts).toBe(2)
    // The retried work is settled; a second retry of it is refused once its own three are spent.
    service.fail(second.id, { reason: 'refused', detail: '拒绝' })
    const third = service.retry(second.id)
    expect(third.retryOf).toBe(second.id)
    service.fail(third.id, { reason: 'refused', detail: '拒绝' })
    const fourth = service.retry(third.id)
    expect(fourth.retryOf).toBe(third.id)
    // The fourth attempt is the last: its retry is refused.
    service.fail(fourth.id, { reason: 'refused', detail: '拒绝' })
    expect(() => service.retry(fourth.id)).toThrow(/retry-exhausted|重试/)
    expect(works.list()).toHaveLength(4)
  })

  it('refuses to retry a work that is still open', () => {
    const work = dispatch()
    expect(() => service.retry(work.id)).toThrow(/not-settled|未结束/)
  })

  it('cancels an open work and refuses a settled one', () => {
    const work = dispatch()
    const cancelled = service.cancel(work.id)
    expect(cancelled.state).toBe('cancelled')
    expect(() => service.cancel(work.id)).toThrow(/已结束/)
  })

  it('delivers a result with its git facts (FR-05)', () => {
    const work = dispatch()
    const delivered = service.deliverResult({
      workId: work.id, state: 'completed', result: 'done',
      error: null, git: { branch: 'main', head: 'abc123', commits: 2, changes: 0, error: null }
    })
    expect(delivered.state).toBe('completed')
    expect(delivered.git?.commits).toBe(2)
    expect(delivered.result).toBe('done')
    expect(audit.list({ kind: 'remote_work_dispatched', peerId })).toHaveLength(1)
  })

  it('turns a completed work delivered once its result reaches the leader, so a send-back can reopen it (FR-05)', () => {
    const work = dispatch()
    service.deliverResult({ workId: work.id, state: 'completed', result: 'done', error: null, git: null })
    const source = service.deliverySource()
    source.acknowledge(source.pending(id(3)))
    expect(works.get(work.id)).toMatchObject({ state: 'delivered', delivered: true })
    // Only a delivered work accepts the leader's word back (HC-03).
    expect(service.sendBack(work.id, '再改一下').state).toBe('running')
  })

  it('keeps a failed result terminal when it is acknowledged, only marking it delivered', () => {
    const work = dispatch()
    service.fail(work.id, { reason: 'refused', detail: '拒绝' })
    const source = service.deliverySource()
    source.acknowledge(source.pending(id(3)))
    expect(works.get(work.id)).toMatchObject({ state: 'failed', delivered: true })
    expect(() => service.sendBack(work.id, '继续')).toThrow(/待验收/)
  })

  it('settles a delivered work as completed and marks it delivered when the leader accepts', () => {
    const work = dispatch()
    service.deliverResult({ workId: work.id, state: 'completed', result: 'done', error: null, git: null })
    // The leader accepts it: the work is delivered, not just completed.
    const delivered = accept(work.id)
    expect(delivered.state).toBe('delivered')
    expect(delivered.delivered).toBe(true)
  })

  it('keeps a result whose git facts could not be read, with the reason (FR-05)', () => {
    const work = dispatch()
    const settled = service.deliverResult({
      workId: work.id, state: 'completed', result: 'done', error: null,
      git: { branch: 'main', head: 'abc123', commits: 0, changes: 0, error: 'git 不可读' }
    })
    expect(settled.git?.error).toBe('git 不可读')
    expect(settled.state).toBe('completed')
  })

  it('marks a running work unreachable when the channel drops, and recovers it', () => {
    const work = dispatch()
    const lost = service.markUnreachable(work.id)
    expect(lost.state).toBe('unreachable')
    // Recovery brings it back to running, not to a settled state.
    const back = service.reconnect(work.id)
    expect(back.state).toBe('running')
  })

  it('fails an unreachable work once the tolerance runs out (FR-06)', () => {
    const work = dispatch()
    service.markUnreachable(work.id)
    now = 1_000 + 24 * 60 * 60 * 1000
    const swept = service.sweep()
    expect(swept.map((each) => each.id)).toEqual([work.id])
    expect(swept[0]?.state).toBe('failed')
    expect(swept[0]?.error?.reason).toBe('offline')
  })

  it('takes the unreachable tolerance from the options', () => {
    const work = dispatch()
    service.markUnreachable(work.id)
    const quick = new RemoteWorkService(works, peers, audit, { now: () => now, unreachableToleranceMs: 1_000 })
    now = 1_000 + 1_000
    expect(quick.sweep().map((each) => each.id)).toEqual([work.id])
  })

  it('sends a leader\'s word back into a delivered work (FR-05/HC-03)', () => {
    const work = dispatch()
    service.deliverResult({ workId: work.id, state: 'completed', result: 'done', error: null, git: null })
    accept(work.id)
    const sent = service.sendBack(work.id, '再改一下')
    expect(sent.state).toBe('running')
    expect(sent.result).toBeNull()
  })

  it('marks a delivered work failed when its remote session is gone (FR-05 acceptance)', () => {
    const work = dispatch()
    service.deliverResult({ workId: work.id, state: 'completed', result: 'done', error: null, git: null })
    accept(work.id)
    expect(() => service.sendBack(work.id, '再改一下', { sessionGone: true })).toThrow(/session-gone|无法继续/)
    expect(works.get(work.id).state).toBe('failed')
    expect(works.get(work.id).error).toMatchObject({ reason: 'offline' })
    expect(audit.list({ kind: 'remote_work_refused' })).toHaveLength(1)
  })

  it('allows only delivered → running on send-back, and never reopens other terminal states (HC-03)', () => {
    const work = dispatch()
    expect(() => service.sendBack(work.id, '再改一下')).toThrow(/待验收/)
    service.cancel(work.id)
    expect(() => service.sendBack(work.id, '再改一下')).toThrow(/待验收/)
    expect(works.get(work.id).state).toBe('cancelled')
  })

  it('settles an unreachable work when its result arrives after the channel comes back (FR-06)', () => {
    const work = dispatch()
    service.markUnreachable(work.id)
    const settled = service.deliverResult({ workId: work.id, state: 'completed', result: 'done', error: null, git: null })
    expect(settled.state).toBe('completed')
    expect(settled.result).toBe('done')
  })

  it('lists works by run and reads one by id', () => {
    const first = dispatch()
    dispatch({ squadRunId: id(9), ref: 'r-2' })
    expect(service.list()).toHaveLength(2)
    expect(service.list(id(1))).toHaveLength(1)
    expect(service.get(first.id).id).toBe(first.id)
  })

  it('refuses a deliverResult for a work that is not running', () => {
    const work = dispatch()
    service.cancel(work.id)
    expect(() => service.deliverResult({ workId: work.id, state: 'completed', result: 'x', error: null, git: null })).toThrow(/不在运行/)
  })

  it('gives a retry a fresh ref so the executor takes a new session (FR-06)', () => {
    const first = dispatch()
    service.fail(first.id, { reason: 'refused', detail: '拒绝' })
    const second = service.retry(first.id)
    expect(second.ref).not.toBe(first.ref)
    expect(second.ref).toMatch(/^r-1#r[0-9a-f]{8}$/)
    expect(second.retryOf).toBe(first.id)
    expect(works.forRef(first.squadRunId, second.ref)?.id).toBe(second.id)
    // The settled ref still resolves to its own record, so a replay returns it, never a new work.
    expect(works.forRef(first.squadRunId, first.ref)?.id).toBe(first.id)
  })

  it('never resurrects a settled work through a replayed dispatch (防重放, FR-10)', () => {
    const first = dispatch({ workId: id(42) })
    service.deliverResult({ workId: first.id, state: 'completed', result: 'done', error: null, git: null })
    // The same ref and id come back as the settled record they made, state untouched.
    const replayed = dispatch({ workId: id(42) })
    expect(replayed.id).toBe(first.id)
    expect(replayed.state).toBe('completed')
    expect(replayed.result).toBe('done')
    expect(works.list()).toHaveLength(1)
    // A settled id under a different ref is a forged replay, refused.
    expect(() => dispatch({ workId: id(42), ref: 'r-2' })).toThrow(/replay-refused|不匹配/)
    // A settled ref under a different id is refused too.
    expect(() => dispatch({ workId: id(43), ref: 'r-1' })).toThrow(/replay-refused|不匹配/)
  })

  it('takes a settled result for a queued work whose dispatch answer was lost (FR-06)', () => {
    const offline = peerService.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    peerService.confirm({ requestId: offline.id, nodeId: 'node-lab', publicKeyFingerprint: 'fp-lab' })
    service.setReachable(offline.id, false)
    const queued = dispatch({ peerId: offline.id, workId: id(42) })
    expect(queued.state).toBe('queued')
    // The executor ran the work before the answer reached this node: its result settles the
    // queued record instead of leaving it hanging in the queue (FR-06).
    const settled = service.deliverResult({ workId: id(42), state: 'completed', result: 'done', error: null, git: null })
    expect(settled.state).toBe('completed')
    expect(settled.result).toBe('done')
  })

  it('refuses a second retry of a work that already has one (FR-06)', () => {
    const first = dispatch()
    service.fail(first.id, { reason: 'refused', detail: '拒绝' })
    service.retry(first.id)
    // Retrying the same settled node again would fork the chain, duplicate the ref and reset the
    // attempt count — the retry continues from the chain's newest work only.
    expect(() => service.retry(first.id)).toThrow(/retry-exists|已重试过/)
  })

  it('exposes the retry ceiling it holds (FR-06)', () => {
    expect(MAX_REMOTE_WORK_RETRIES).toBe(3)
  })

  // The delivery source a cross-host work rides to the leader's conversation (FR-05): settled and
  // not yet delivered, mapped onto the delivery service's entry shape with its git facts; the
  // leader conversation resolved through the run; acknowledge marks it delivered so it rides once.
  it('delivers a settled work to the leader conversation through the delivery source (FR-05)', () => {
    const work = dispatch()
    service.deliverResult({
      workId: work.id, state: 'completed', result: 'done', error: null,
      git: { branch: 'main', head: 'abc123', commits: 2, changes: 1, error: null }
    })
    const source = service.deliverySource()
    expect(source.name).toBe('remote-work')
    // The leader conversation of the work's run is the parent.
    expect(source.parents()).toContain(id(3))
    const entries = source.pending(id(3))
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      source: 'remote-work', key: work.id, version: 1,
      body: { workId: work.id, state: 'completed', result: 'done', git: { branch: 'main', head: 'abc123', commits: 2, changes: 1 } }
    })
    // Active while the work runs, not once it is settled.
    expect(source.active(id(3))).toBe(false)
    expect(source.writing(id(3))).toBe(false)
    // Acknowledged: the work is delivered and rides once, not again.
    source.acknowledge(entries)
    expect(works.get(work.id).delivered).toBe(true)
    expect(source.pending(id(3))).toHaveLength(0)
    expect(source.parents()).not.toContain(id(3))
  })

  it('reports an active work as active and holds it back until it settles (FR-05)', () => {
    const work = dispatch()
    const source = service.deliverySource()
    expect(source.parents()).toContain(id(3))
    expect(source.active(id(3))).toBe(true)
    // A running work is not a result yet: nothing to deliver, but the leader conversation stays a
    // parent so the delivery service keeps watching it.
    expect(source.pending(id(3))).toHaveLength(0)
    // A failed work carries its reason and still rides to the leader.
    service.fail(work.id, { reason: 'refused', detail: '拒绝' })
    const failed = source.pending(id(3))
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ body: { state: 'failed', error: { reason: 'refused', detail: '拒绝' } } })
  })

  it('carries the git facts a work could not read, with the reason (FR-05)', () => {
    const work = dispatch()
    service.deliverResult({
      workId: work.id, state: 'completed', result: 'done', error: null,
      git: { branch: 'main', head: 'abc123', commits: 0, changes: 0, error: 'git 不可读' }
    })
    const entries = service.deliverySource().pending(id(3))
    expect(entries[0]).toMatchObject({ body: { git: { error: 'git 不可读' } } })
  })

  it('holds a settled work whose run has no leader conversation back (FR-05)', () => {
    const work = dispatch({ squadRunId: id(9), ref: 'r-9' })
    service.deliverResult({ workId: work.id, state: 'completed', result: 'done', error: null, git: null })
    const source = service.deliverySource()
    // The run of this work was never saved, so there is no leader conversation to ride to.
    expect(source.parents()).not.toContain(id(3))
    expect(source.pending(id(3))).toHaveLength(0)
  })

  it('refuses a dispatch on the executor side and records the audit reason (HC-04)', () => {
    const work = dispatch()
    const refused = service.refuse(work.id, 'refused')
    expect(refused.state).toBe('failed')
    expect(refused.error?.reason).toBe('refused')
    expect(audit.list({ kind: 'remote_work_refused', peerId })).toHaveLength(1)
    expect(() => service.refuse(work.id, 'cancelled')).toThrow(/已结束/)
  })

  it('cancels a work as a terminal state without consuming the explicit retry chain (HC-03)', () => {
    const work = dispatch()
    service.refuse(work.id, 'cancelled')
    expect(works.get(work.id).state).toBe('cancelled')
    // A cancelled work is retried as a fresh chain, not as attempt 2 of the old one.
    const fresh = service.retry(work.id)
    expect(fresh.retryOf).toBeNull()
    expect(fresh.attempts).toBe(1)
  })

  it('reopens the executor\'s local completed record on a send-back (HC-03)', () => {
    const work = dispatch()
    service.deliverResult({ workId: work.id, state: 'completed', result: 'done', error: null, git: null })
    const resumed = service.reopen(work.id)
    expect(resumed.state).toBe('running')
    expect(resumed.result).toBeNull()
    service.deliverResult({ workId: work.id, state: 'completed', result: 'again', error: null, git: null })
    expect(works.get(work.id).result).toBe('again')
  })

  it('prunes settled result cards on the same window as the audit trail (FR-11)', () => {
    const work = (n: number, state: RemoteWork['state']): RemoteWork => ({
      id: id(n), squadRunId: id(8), memberId: id(9), peerId, ref: `r-${n}`, state,
      repoPath: '/repo/delivery', instruction: 'x', capability: 'develop', agent: 'codex',
      retryOf: null, attempts: 1, result: state === 'completed' ? 'done' : null,
      error: null, git: null, delivered: false, createdAt: now, updatedAt: now
    })
    works.save(work(1, 'completed'))
    works.save(work(2, 'running'))
    audit.record({ kind: 'remote_work_dispatched', peerId, data: {} })
    // Inside the shared 180-day window, both the result card and the audit stay queryable.
    now += PEER_AUDIT_RETENTION_MS
    expect(works.prune()).toBe(0)
    expect(audit.prune()).toBe(0)
    expect(works.list()).toHaveLength(2)

    now += 1
    expect(works.prune()).toBe(1)
    // The pairing event from beforeEach and the dispatch event here share the same window.
    expect(audit.prune()).toBe(2)
    expect(works.list().map((entry) => entry.state)).toEqual(['running'])
    expect(audit.list()).toEqual([])
  })
})