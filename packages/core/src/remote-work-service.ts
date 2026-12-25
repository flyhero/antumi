import { randomUUID } from 'node:crypto'
import {
  DEFAULT_QUEUE_TIMEOUT_MS, DEFAULT_UNREACHABLE_TOLERANCE_MS,
  MAX_REMOTE_WORK_RETRIES, RemoteWorkFailure, remoteWorkActive, remoteWorkOpen, remoteWorkRetryOf, remoteWorkStateAllows,
  type GitFacts, type RemoteWork, type RemoteWorkDispatch, type RemoteWorkError, type RemoteWorkResult
} from '@antumi/protocol'
import type { DelegationEntry, DelegationResultSource } from './delegation-delivery-service'
import { PeerAuditStore } from './peer-audit-store'
import { PeerStore } from './peer-store'
import { RemoteWorkStore } from './remote-work-store'
import { Rejection } from './rejection'

// The protocol failure a refused dispatch or retry settles its work with (FR-06/FR-07): a capacity
// wait reads as a timeout, reasons the protocol names ride as they are, and anything else is a
// refusal by the far node — never the raw code, which would fail RemoteWork parsing.
export function remoteWorkFailureOf(reason: string): RemoteWorkFailure {
  if (reason === 'agent-capacity') return 'timeout'
  const parsed = RemoteWorkFailure.safeParse(reason)
  return parsed.success ? parsed.data : 'refused'
}

export type RemoteWorkServiceOptions = {
  now?: () => number
  queueTimeoutMs?: number
  unreachableToleranceMs?: number
  // Live configurable timeouts (D8②/FR-06); when set, they win over the fixed options.
  timeouts?: () => { queueTimeoutMs: number; unreachableToleranceMs: number }
  // Told after every work change, so the node's clients re-read the list (FR-03/FR-05/FR-06).
  onChanged?: (work: RemoteWork) => void
  // Where a work's team run keeps its leader's conversation, so a settled result can ride the
  // delivery service to the leader (FR-05). Null when the run has no leader conversation yet.
  leaderOf?: (squadRunId: string) => string | null
}

// Cross-host work (docs/PRD 跨主机智能体团队, FR-03/FR-05/FR-06): the leader dispatches a member's
// work to the node it runs on; the executor takes it under its ref, once; the result comes back with
// its git facts; the leader accepts, sends it back, or retries it — at most three times.
export class RemoteWorkService {
  private readonly now: () => number
  private readonly queueTimeoutMs: number
  private readonly unreachableToleranceMs: number
  private readonly timeouts?: () => { queueTimeoutMs: number; unreachableToleranceMs: number }
  private readonly onChanged: (work: RemoteWork) => void
  private readonly leaderOf: (squadRunId: string) => string | null
  // Peers whose channel failed transiently, kept in memory only: pairing status is durable trust
  // and is never rewritten by a connection blip (FR-06/FR-10).
  private readonly unreachable = new Set<string>()

  constructor(
    private readonly works: RemoteWorkStore,
    private readonly peers: PeerStore,
    private readonly audit: PeerAuditStore,
    options: RemoteWorkServiceOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS
    this.unreachableToleranceMs = options.unreachableToleranceMs ?? DEFAULT_UNREACHABLE_TOLERANCE_MS
    this.timeouts = options.timeouts
    this.onChanged = options.onChanged ?? (() => {})
    this.leaderOf = options.leaderOf ?? (() => null)
  }

  // The leader hands a work to the node its member runs on. The dispatch is idempotent under the
  // run's ref: the same ref again returns the work it made, never a second one (防重放, FR-10).
  // A peer that never paired is refused; a paired one whose connection is down holds the work in
  // the queue instead (FR-06). A request that never paired holds no identity and no contact time.
  dispatch(fields: RemoteWorkDispatch): RemoteWork {
    const peer = this.peers.get(fields.peerId)
    if (peer.status === 'revoked') throw new Rejection('not-paired', '该节点已撤销互信，不能派发工作')
    if (peer.nodeId === null && peer.lastContactAt === null) throw new Rejection('not-paired', '该节点未配对，不能派发工作')
    // Idempotent under both keys, settled works included (防重放, FR-10): the record the id or the
    // ref already made comes back as it is — a settled one too, never a second work whose save
    // would overwrite the settled record and resurrect it as running. A mismatch between the two
    // keys is a forged replay, refused.
    const byId = fields.workId ? this.works.find(fields.workId) : null
    if (byId) {
      if (byId.squadRunId !== fields.squadRunId || byId.ref !== fields.ref) throw new Rejection('replay-refused', '工作 id 与 ref 不匹配')
      return byId
    }
    const held = this.works.forRef(fields.squadRunId, fields.ref)
    if (held) {
      if (fields.workId && held.id !== fields.workId) throw new Rejection('replay-refused', '工作 id 与 ref 不匹配')
      return held
    }
    const at = this.now()
    const work: RemoteWork = {
      // When the initiator named the id, keep it: both sides then record the work under one id and
      // its settled result — which rides back by id — finds the initiator's record (FR-05).
      id: fields.workId ?? randomUUID(), squadRunId: fields.squadRunId, memberId: fields.memberId, peerId: fields.peerId,
      ref: fields.ref, state: this.reachable(peer) ? 'running' : 'queued',
      repoPath: fields.repoPath,
      instruction: fields.instruction, capability: fields.capability, agent: fields.agent,
      permissionMode: fields.permissionMode, model: fields.model, modelProvider: fields.modelProvider,
      effort: fields.effort, memberName: fields.memberName,
      retryOf: null, attempts: 1,
      result: null, error: null, git: null, delivered: false, createdAt: at, updatedAt: at
    }
    this.works.save(work)
    this.trail('remote_work_dispatched', fields.peerId, { squadRunId: fields.squadRunId, ref: fields.ref, capability: fields.capability })
    this.onChanged(work)
    return work
  }

  list(squadRunId?: string): RemoteWork[] { return this.works.list(squadRunId) }
  get(id: string): RemoteWork { return this.works.get(id) }
  find(id: string): RemoteWork | null { return this.works.find(id) }
  forRef(squadRunId: string, ref: string): RemoteWork | null { return this.works.forRef(squadRunId, ref) }

  // The executor resolves `repoPath` against its own declared projects (FR-03/HC-02). Keep that
  // path on the initiator's record too, so the one-shot branch fetch reads the executor's checkout
  // rather than the initiator's own (FR-05).
  setRepoPath(id: string, repoPath: string | undefined): RemoteWork {
    const existing = this.works.get(id)
    if (!repoPath || existing.repoPath === repoPath) return existing
    const updated = this.works.patch(id, { repoPath })
    this.onChanged(updated)
    return updated
  }

  // One successor per work (FR-06): retrying an older node again would fork the chain — two
  // retries under one ref shape, the attempt count reset each time so the ceiling is never
  // reached. The retry always continues from the chain's newest work.
  retry(id: string): RemoteWork {
    const previous = this.works.get(id)
    if (remoteWorkOpen(previous)) throw new Rejection('not-settled', '这项工作尚未结束，不能重试')
    const exhausted = remoteWorkRetryOf(previous)
    if (exhausted) throw new Rejection(exhausted, '重试次数已用尽，请改派其他成员或终止')
    const continued = this.works.list(previous.squadRunId)
      .some((work) => work.retryOf === previous.id || work.ref.startsWith(`${previous.ref}#`))
    if (continued) throw new Rejection('retry-exists', '这项工作已重试过，请重试最新一次工作')
    const peer = this.peers.get(previous.peerId)
    const at = this.now()
    // The executor takes a work once per ref. A retry runs in a fresh session, so it must carry a
    // new ref: forwarding the old one would hit the executor's settled record and take nothing.
    // The suffix is random, not the attempt count — a count-derived ref repeats when an older node
    // is retried. Truncate the base so the suffix cannot push the ref past the protocol's limit.
    const suffix = `#r${randomUUID().slice(0, 8)}`
    const ref = `${previous.ref.slice(0, 200 - suffix.length)}${suffix}`
    // A cancelled work does not consume the three explicit retries (PRD 九, HC-03): retrying it
    // starts a fresh chain at its first attempt, while a failed or timed-out work keeps its count.
    const fresh = previous.state === 'cancelled'
    // The attempts count up the chain: the first work and its three retries are four attempts of
    // one work (FR-06), so the retry carries the count the one before it reached.
    const retry: RemoteWork = {
      ...previous, id: randomUUID(), ref, state: this.reachable(peer) ? 'running' : 'queued',
      retryOf: fresh ? null : previous.id, attempts: fresh ? 1 : previous.attempts + 1,
      result: null, error: null, git: null, delivered: false, createdAt: at, updatedAt: at
    }
    this.works.save(retry)
    this.trail('remote_work_dispatched', previous.peerId, { squadRunId: previous.squadRunId, ref: previous.ref, capability: previous.capability, retryOf: previous.id })
    this.onChanged(retry)
    return retry
  }

  // The leader stops an open work (FR-06): it goes to cancelled, never to a settled state by itself.
  // The git facts the executor read before stopping ride along, so a committed branch is still named.
  cancel(id: string, git?: GitFacts | null): RemoteWork {
    const work = this.works.get(id)
    if (!remoteWorkOpen(work)) throw new Rejection('not-open', '这项工作已结束')
    const cancelled = this.works.patch(id, { state: 'cancelled', ...(git ? { git } : {}) })
    this.onChanged(cancelled)
    return cancelled
  }

  // The executor settles a work and delivers its result with the git facts (FR-05). A work already
  // settled is refused — the states move forward only. A queued work takes a result too: the
  // executor can run the work before its dispatch answer reaches this node (the channel dropped in
  // between), and that result is the forward move, never a reason to hang in the queue (FR-06).
  deliverResult(result: RemoteWorkResult): RemoteWork {
    const work = this.works.get(result.workId)
    if (!remoteWorkOpen(work)) {
      throw new Rejection('not-running', '这项工作不在运行，不能回传结果')
    }
    if (!remoteWorkStateAllows(work.state, result.state)) {
      throw new Rejection('invalid-transition', '工作状态不允许回传该结果')
    }
    const settled = this.works.patch(work.id, { state: result.state, result: result.result, error: result.error, git: result.git })
    this.onChanged(settled)
    return settled
  }

  // Records a failed recovery after an in-place model switch (HC-05): with neither the old turn
  // nor the resumed one running, the work sits stalled — the node-activity page must say why
  // (FR-10) instead of the failure passing silently.
  recordSwitchRecovery(workId: string, detail: string): void {
    const work = this.works.find(workId)
    this.trail('remote_work_failed', work?.peerId ?? null, { workId, reason: 'model-switch-recovery', detail })
  }

  // A leader's word back into a delivered work's conversation (FR-05/HC-03): the explicit
  // `delivered→running` recovery is the only way out of delivered. When the executor's session is
  // gone, the work is recorded as failed and unable to continue (FR-05 acceptance), and the caller
  // tells the leader the word could not be carried.
  sendBack(id: string, text: string, options: { sessionGone?: boolean } = {}): RemoteWork {
    const work = this.works.get(id)
    if (work.state !== 'delivered') throw new Rejection('not-delivered', '只有待验收的远端工作可以打回')
    if (options.sessionGone) {
      const failed = this.works.patch(id, { state: 'failed', error: { reason: 'offline', detail: '远端会话已结束，无法继续' } })
      this.trail('remote_work_refused', work.peerId, { workId: id, reason: 'session-gone' })
      this.onChanged(failed)
      throw new Rejection('session-gone', '远端会话已结束，无法继续')
    }
    if (!remoteWorkStateAllows(work.state, 'running')) throw new Rejection('invalid-transition', '工作状态不允许打回')
    const resumed = this.works.patch(id, { state: 'running', result: null, error: null, git: null, delivered: false })
    this.onChanged(resumed)
    return resumed
  }

  // The executor's own record resuming when the initiator sends a word back (FR-05/HC-03): the
  // executor's work settled at `completed` locally, while the initiator holds the authoritative
  // `delivered` state. A controlled `completed→running` lets the next turn settle again.
  reopen(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.state !== 'completed' && work.state !== 'delivered') throw new Rejection('not-settled', '这项工作尚未结束，不能恢复')
    if (!remoteWorkStateAllows(work.state, 'running')) throw new Rejection('invalid-transition', '工作状态不允许恢复')
    const resumed = this.works.patch(id, { state: 'running', result: null, error: null, git: null, delivered: false })
    this.onChanged(resumed)
    return resumed
  }

  // The executor's human refuses this dispatch or stops this node's session (FR-06/HC-04):
  // `refused` settles the work failed for the leader to reassign; `cancelled` is a terminal state
  // that does not consume the three explicit retries. A terminal work is never rewritten.
  refuse(id: string, reason: 'refused' | 'cancelled'): RemoteWork {
    const work = this.works.get(id)
    if (!remoteWorkOpen(work)) throw new Rejection('not-open', '这项工作已结束')
    if (!remoteWorkStateAllows(work.state, reason === 'refused' ? 'failed' : 'cancelled')) {
      throw new Rejection('invalid-transition', '工作状态不允许该操作')
    }
    const settled = reason === 'refused'
      ? this.works.patch(id, { state: 'failed', error: { reason: 'refused', detail: '远端主人类拒绝本次派活' } })
      : this.works.patch(id, { state: 'cancelled' })
    this.trail('remote_work_refused', work.peerId, { workId: id, reason, squadRunId: work.squadRunId, ref: work.ref })
    this.onChanged(settled)
    return settled
  }

  // The channel to a peer dropped (FR-06): its running work goes unreachable; the peer's own work
  // keeps running there, untouched.
  markUnreachable(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.state !== 'running' && work.state !== 'awaiting') throw new Rejection('not-running', '这项工作不在运行')
    const lost = this.works.patch(id, { state: 'unreachable' })
    this.onChanged(lost)
    return lost
  }

  // The channel came back: the work resumes where it left off (FR-06), never to a settled state.
  reconnect(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.state !== 'unreachable') throw new Rejection('not-unreachable', '这项工作未失联')
    const resumed = this.works.patch(id, { state: 'running' })
    this.onChanged(resumed)
    return resumed
  }

  // A queued work reached its peer once the channel came back (FR-06): it starts now, never to a
  // settled state, and only from the queue.
  start(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.state !== 'queued') throw new Rejection('not-queued', '这项工作未在排队')
    const started = this.works.patch(id, { state: 'running' })
    this.onChanged(started)
    return started
  }

  // The executor tells the initiator its member stopped on an approval or a question (FR-04):
  // the initiator shows `awaiting` and has no button to answer the executor's owner.
  markAwaiting(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.state === 'awaiting') return work
    if (!remoteWorkStateAllows(work.state, 'awaiting')) throw new Rejection('invalid-transition', '工作状态不允许进入等待')
    const awaiting = this.works.patch(id, { state: 'awaiting' })
    this.onChanged(awaiting)
    return awaiting
  }

  // The wait ended on the executor and the member is working again (FR-04).
  markRunning(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.state === 'running') return work
    if (!remoteWorkStateAllows(work.state, 'running')) throw new Rejection('invalid-transition', '工作状态不允许恢复运行')
    const resumed = this.works.patch(id, { state: 'running' })
    this.onChanged(resumed)
    return resumed
  }

  // Marks a peer's channel down or up in memory, so its dispatches queue or start (FR-06) without
  // rewriting the pairing record: a failed dial is not a lost pairing, and a revoked peer must stay
  // revoked whatever the channel said.
  setReachable(peerId: string, reachable: boolean): void {
    if (reachable) this.unreachable.delete(peerId)
    else this.unreachable.add(peerId)
  }

  private reachable(peer: { id: string; status: string }): boolean {
    return peer.status === 'paired' && !this.unreachable.has(peer.id)
  }

  // Within the tolerance, the human may explicitly stop waiting on a lost work (FR-06).
  stopWaiting(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.state !== 'unreachable') throw new Rejection('not-unreachable', '这项工作未失联')
    const stopped = this.works.patch(id, { state: 'failed', error: { reason: 'offline', detail: '人类停止等待' } })
    this.trail('remote_work_failed', work.peerId, { workId: id, reason: 'stop-waiting' })
    this.onChanged(stopped)
    return stopped
  }

  // The scheduler pass (FR-06): a queued work that sat past the queue timeout fails for the
  // leader to retry — whether or not the peer's status says it is back, since only a forward that
  // actually started it takes it out of the queue; a work left unreachable past the tolerance
  // fails for the human to stop or wait on. Everything else is left to the leader and the
  // executor.
  sweep(): RemoteWork[] {
    const failed: RemoteWork[] = []
    const { queueTimeoutMs, unreachableToleranceMs } = this.timeouts?.() ?? {
      queueTimeoutMs: this.queueTimeoutMs, unreachableToleranceMs: this.unreachableToleranceMs
    }
    for (const work of this.works.open()) {
      if (work.state === 'queued' && this.now() - work.createdAt >= queueTimeoutMs) {
        const timedOut = this.works.patch(work.id, { state: 'failed', error: { reason: 'timeout', detail: '远端离线，排队超时' } })
        failed.push(timedOut)
        this.onChanged(timedOut)
        continue
      }
      if (work.state === 'unreachable' && this.now() - work.updatedAt >= unreachableToleranceMs) {
        const lost = this.works.patch(work.id, { state: 'failed', error: { reason: 'offline', detail: '失联超过容忍期' } })
        failed.push(lost)
        this.onChanged(lost)
      }
    }
    return failed
  }

  // What came back, failed or was cancelled, after the caller's turn, as any result is (FR-05):
  // the work rides the delivery service to the leader conversation its run holds. A settled work
  // that has not been delivered yet is the entry; the leader conversation is the parent. A run with
  // no leader conversation holds its works back — there is nowhere to ride to.
  deliverySource(): DelegationResultSource {
    const parentOf = (work: RemoteWork): string | null => this.leaderOf(work.squadRunId)
    return {
      name: 'remote-work',
      parents: () => [...new Set(this.works.list().filter((work) => remoteWorkActive(work) || (!remoteWorkOpen(work) && !work.delivered)).map(parentOf).filter((parent): parent is string => parent !== null))],
      pending: (id) => this.works.list()
        .filter((work) => !remoteWorkOpen(work) && !work.delivered && parentOf(work) === id)
        .map((work) => ({
          source: 'remote-work', key: work.id, version: 1,
          body: { kind: 'remote-work', workId: work.id, squadRunId: work.squadRunId, memberId: work.memberId, peerId: work.peerId, ref: work.ref, state: work.state, result: work.result, error: work.error, git: work.git }
        })),
      acknowledge: (entries) => {
        for (const entry of entries) {
          const work = this.works.get(entry.key)
          if (work.delivered) continue
          // The result reached the leader conversation: a completed work becomes delivered (FR-05),
          // the only state from which a send-back can reopen it. Other settled states keep their
          // terminal state and only note the delivery.
          const next = work.state === 'completed'
            ? this.works.patch(work.id, { state: 'delivered', delivered: true })
            : this.works.patch(work.id, { delivered: true })
          this.onChanged(next)
        }
      },
      active: (id) => this.works.list().some((work) => parentOf(work) === id && remoteWorkActive(work)),
      writing: () => false
    }
  }

  // A settled result has reached the initiator: the executor stops replaying it after a reconnect.
  markResultDelivered(id: string): RemoteWork {
    const work = this.works.get(id)
    if (work.delivered) return work
    const marked = this.works.patch(id, { delivered: true })
    this.onChanged(marked)
    return marked
  }

  // A retry whose channel could not be opened goes back to the queue instead of hanging in
  // running; the queue sweep fails it after the configured timeout if the peer stays offline.
  requeue(id: string): RemoteWork {
    const work = this.works.get(id)
    if (!remoteWorkOpen(work)) throw new Rejection('not-open', '这项工作已结束')
    if (work.state === 'queued') return work
    const queued = this.works.patch(id, { state: 'queued' })
    this.onChanged(queued)
    return queued
  }

  // Settles a work as failed from the executor's side (a validation refusal, a run that died): the
  // reason rides as the protocol's own enum, never the executor's path or detail (FR-07).
  fail(id: string, error: RemoteWorkError): RemoteWork {
    const work = this.works.get(id)
    if (!remoteWorkOpen(work)) throw new Rejection('not-open', '这项工作已结束')
    const settled = this.works.patch(id, { state: 'failed', error })
    this.trail('remote_work_failed', work.peerId, { squadRunId: work.squadRunId, ref: work.ref, reason: error.reason })
    this.onChanged(settled)
    return settled
  }

  private trail(kind: Parameters<PeerAuditStore['record']>[0]['kind'], peerId: string | null, data: Record<string, unknown>): void {
    this.audit.record({ kind, peerId, data })
  }
}