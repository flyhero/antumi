import { randomUUID } from 'node:crypto'
import {
  DEFAULT_APPROVAL_WAIT_MS, autoConfirmReason, checkWaitTransition,
  type RemoteWaitKind, type RemoteWaitMode, type RemoteWaitState, type RemoteWorkWait
} from '@antumi/protocol'
import { PeerAuditStore } from './peer-audit-store'
import { RemoteWorkStore } from './remote-work-store'
import { Rejection } from './rejection'

// What the wait's timeout says about the work it caught (FR-04, D8②): the channels the node's
// settings name are told, with the work, the kind, the mode and how long it waited.
export type WaitNotice = {
  workId: string
  kind: RemoteWaitKind
  mode: RemoteWaitMode
  waitedMs: number
  requestedAt?: number
  seenAt?: number | null
  outcome: 'expired' | 'autoConfirmed'
}

export type RemoteWorkWaitServiceOptions = {
  now?: () => number
  waitLimitMs?: number
  // Where the timeout goes when the node's settings name a channel; nothing when it names none.
  onNotify?: (notice: WaitNotice) => void
}

// The wait a remote work holds while its member sits on an approval or a question the remote human
// must answer (docs/PRD 跨主机智能体团队, FR-04, D8②). The work goes to `awaiting` for the wait and
// back to `running` when the remote human answers; the waiting mode expires the work when the
// remote human never does, and the auto-confirm mode settles it by a preset once the extreme
// timeout passes. Every outcome rides into the audit trail (FR-10).
export class RemoteWorkWaitService {
  private readonly now: () => number
  private readonly waitLimitMs: number
  private readonly onNotify?: (notice: WaitNotice) => void
  private readonly waits = new Map<string, RemoteWorkWait>()

  constructor(
    private readonly works: RemoteWorkStore,
    private readonly audit: PeerAuditStore,
    options: RemoteWorkWaitServiceOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.waitLimitMs = options.waitLimitMs ?? DEFAULT_APPROVAL_WAIT_MS
    this.onNotify = options.onNotify
  }

  // The member stopped on an approval or a question: the work goes on hold and the wait opens.
  enter(workId: string, kind: RemoteWaitKind, mode: RemoteWaitMode = 'wait'): RemoteWorkWait {
    const work = this.works.get(workId)
    if (work.state !== 'running' && work.state !== 'awaiting') throw new Rejection('not-running', '这项工作不在运行，不能进入等待')
    if (this.waiting(workId)) throw new Rejection('already-waiting', '这项工作已在等待')
    const at = this.now()
    const wait: RemoteWorkWait = { id: randomUUID(), workId, kind, mode, state: 'waiting', startedAt: at, requestedAt: at, seenAt: null, endedAt: null, autoConfirmedAt: null }
    this.waits.set(workId, wait)
    this.works.patch(workId, { state: 'awaiting' })
    return wait
  }

  // The remote human's approval or question card became visible: the push round-trip ends here
  // (`seenAt - requestedAt`), separate from how long the human then took (PRD 二节/HC-06).
  seen(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.seenAt !== null && wait.seenAt !== undefined) return wait
    const seen: RemoteWorkWait = { ...wait, seenAt: this.now() }
    this.waits.set(workId, seen)
    return seen
  }

  // The remote human answered: the wait closes and the work goes on.
  handle(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    const settled = this.settle(wait, 'handled')
    this.works.patch(workId, { state: 'running' })
    this.trail(wait, wait.kind === 'approval' ? 'approval_handled' : 'question_forwarded')
    return settled
  }

  // The remote human handed a question to the initiator (FR-04, D8①): the work goes on, the
  // initiator answers it and the answer rides back over the channel.
  forward(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.kind !== 'question') throw new Rejection('not-question', '只有提问可以转交发起方，审批必须由远端主人类处理')
    const settled = this.settle(wait, 'handled')
    this.works.patch(workId, { state: 'running' })
    this.trail(wait, 'question_forwarded')
    return settled
  }

  // The remote human never answered and the wait ran out (FR-04): the work fails for the leader to
  // retry or reassign, and the configured channels are told.
  expire(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.mode !== 'wait') throw new Rejection('not-waiting', '自动确认模式不等待超时')
    const settled = this.settle(wait, 'expired')
    this.works.patch(workId, { state: 'failed', error: { reason: 'timeout', detail: '等待远端主人类处理超时' } })
    this.trail(wait, 'remote_work_failed')
    this.notify(wait, 'expired')
    return settled
  }

  // The extreme timeout passed (FR-04, D8②): the wait settles by its preset — an approval is
  // refused, a question is returned unanswered — and the work no longer hangs.
  autoConfirm(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.mode !== 'autoConfirm') throw new Rejection('not-auto-confirm', '该等待不是自动确认模式')
    const settled = this.settle(wait, 'autoConfirmed', this.now())
    // `autoConfirmed` is terminal: the preset result is delivered to the leader through the work's
    // result source, so the leader sees why the work ended instead of an empty hang (PRD 九/HC-03).
    this.works.patch(workId, {
      state: 'autoConfirmed',
      result: autoConfirmReason(wait.kind),
      error: { reason: 'timeout', detail: autoConfirmReason(wait.kind) }
    })
    this.trail(wait, 'auto_confirmed')
    this.notify(wait, 'autoConfirmed')
    return settled
  }

  // The scheduler pass (FR-04): a wait past its mode's timeout is expired or auto-confirmed, by
  // mode alone — the leader and the remote human decide nothing here.
  sweep(): RemoteWorkWait[] {
    const done: RemoteWorkWait[] = []
    for (const wait of this.waits.values()) {
      if (wait.state !== 'waiting') continue
      const waited = this.now() - wait.startedAt
      const limit = wait.mode === 'autoConfirm' ? this.waitLimitMs * 2 : this.waitLimitMs
      if (waited < limit) continue
      done.push(wait.mode === 'autoConfirm' ? this.autoConfirm(wait.workId) : this.expire(wait.workId))
    }
    return done
  }

  waiting(workId: string): RemoteWorkWait | null {
    const wait = this.waits.get(workId)
    return wait && wait.state === 'waiting' ? wait : null
  }

  private open(workId: string): RemoteWorkWait {
    const wait = this.waits.get(workId)
    if (!wait || wait.state !== 'waiting') throw new Rejection('not-waiting', '这项工作没有在等待')
    return wait
  }

  private settle(wait: RemoteWorkWait, state: RemoteWaitState, at = this.now()): RemoteWorkWait {
    const blocked = checkWaitTransition(wait.state, state)
    if (blocked) throw new Rejection(blocked, '等待状态不允许该动作')
    const settled: RemoteWorkWait = { ...wait, state, endedAt: at, autoConfirmedAt: state === 'autoConfirmed' ? at : null }
    this.waits.set(wait.workId, settled)
    return settled
  }

  private trail(wait: RemoteWorkWait, kind: Parameters<PeerAuditStore['record']>[0]['kind']): void {
    const work = this.works.get(wait.workId)
    this.audit.record({
      kind, peerId: work.peerId,
      data: {
        workId: wait.workId, kind: wait.kind, mode: wait.mode,
        requestedAt: wait.requestedAt, seenAt: wait.seenAt ?? null,
        waitedMs: this.now() - wait.startedAt
      }
    })
  }

  private notify(wait: RemoteWorkWait, outcome: WaitNotice['outcome']): void {
    this.onNotify?.({
      workId: wait.workId, kind: wait.kind, mode: wait.mode,
      waitedMs: this.now() - wait.startedAt,
      requestedAt: wait.requestedAt, seenAt: wait.seenAt ?? null,
      outcome
    })
  }
}