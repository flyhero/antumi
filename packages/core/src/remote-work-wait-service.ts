import { randomUUID } from 'node:crypto'
import {
  DEFAULT_APPROVAL_WAIT_MS, autoConfirmReason, checkWaitTransition, remoteWorkOpen, remoteWorkStateAllows,
  type RemoteWaitKind, type RemoteWaitMode, type RemoteWaitState, type RemoteWaitUpdate,
  type RemoteWork, type RemoteWorkWait, type RemoteWorkState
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

// The persistence the wait service needs; main.ts hands it the SQLite store so a wait survives a
// restart (PRD 十节, `remote_work_waits`), while unit tests can pass a small in-memory one.
export type WaitStore = {
  save(wait: RemoteWorkWait): RemoteWorkWait
  forWork(workId: string): RemoteWorkWait | null
  waiting(workId: string): RemoteWorkWait | null
  list(): RemoteWorkWait[]
  open(): RemoteWorkWait[]
}

export class MemoryWaitStore implements WaitStore {
  private readonly waits = new Map<string, RemoteWorkWait>()
  save(wait: RemoteWorkWait): RemoteWorkWait {
    this.waits.set(wait.id, wait)
    return wait
  }
  forWork(workId: string): RemoteWorkWait | null {
    const found = [...this.waits.values()].reverse().find((wait) => wait.workId === workId)
    return found ?? null
  }
  waiting(workId: string): RemoteWorkWait | null {
    return [...this.waits.values()].reverse().find((wait) => wait.workId === workId && wait.state === 'waiting') ?? null
  }
  list(): RemoteWorkWait[] { return [...this.waits.values()].reverse() }
  open(): RemoteWorkWait[] { return this.list().filter((wait) => wait.state === 'waiting') }
}

export type RemoteWorkWaitServiceOptions = {
  now?: () => number
  waitLimitMs?: number
  // Live configurable timeout (D8②); wins over waitLimitMs when present.
  waitLimit?: () => number
  store?: WaitStore
  // Broadcasts each wait change so the desktop's node-activity page stays current.
  onChanged?: (wait: RemoteWorkWait) => void
  // Where the timeout goes when the node's settings name a channel; nothing when it names none.
  onNotify?: (notice: WaitNotice) => void
}

// The wait a remote work holds while its member sits on an approval or a question the remote human
// must answer (docs/PRD 跨主机智能体团队, FR-04, D8②). The work goes to `awaiting` for the wait and
// back to `running` when the remote human answers; the waiting mode expires the work when the
// remote human never does, and the auto-confirm mode settles it by a preset once the extreme
// timeout passes. Every outcome rides into the audit trail (FR-10). The same service holds the
// initiator's card for a question the remote owner forwarded (side: 'initiator').
export class RemoteWorkWaitService {
  private readonly now: () => number
  private readonly waitLimitMs: number
  private readonly waitLimit?: () => number
  private readonly store: WaitStore
  private readonly onChanged?: (wait: RemoteWorkWait) => void
  private readonly onNotify?: (notice: WaitNotice) => void

  constructor(
    private readonly works: RemoteWorkStore,
    private readonly audit: PeerAuditStore,
    options: RemoteWorkWaitServiceOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.waitLimitMs = options.waitLimitMs ?? DEFAULT_APPROVAL_WAIT_MS
    this.waitLimit = options.waitLimit
    this.store = options.store ?? new MemoryWaitStore()
    this.onChanged = options.onChanged
    this.onNotify = options.onNotify
  }

  // The member stopped on an approval or a question: the work goes on hold and the wait opens.
  enter(workId: string, kind: RemoteWaitKind, mode: RemoteWaitMode = 'wait', prompt?: Pick<RemoteWaitUpdate, 'requestId' | 'title' | 'detail'>): RemoteWorkWait {
    const work = this.works.get(workId)
    if (work.state !== 'running' && work.state !== 'awaiting') throw new Rejection('not-running', '这项工作不在运行，不能进入等待')
    if (this.waiting(workId)) throw new Rejection('already-waiting', '这项工作已在等待')
    const at = this.now()
    const wait: RemoteWorkWait = {
      id: randomUUID(), workId, kind, mode, state: 'waiting', side: 'executor',
      startedAt: at, requestedAt: at, seenAt: null, endedAt: null, autoConfirmedAt: null,
      ...(prompt?.requestId ? { requestId: prompt.requestId } : {}),
      ...(prompt?.title !== undefined ? { title: prompt.title } : {}),
      ...(prompt?.detail !== undefined ? { detail: prompt.detail } : {})
    }
    this.save(wait)
    this.works.patch(workId, { state: 'awaiting' })
    return wait
  }

  // The remote human's approval or question card became visible: the push round-trip ends here
  // (`seenAt - requestedAt`), separate from how long the human then took (PRD 二节/HC-06).
  seen(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.seenAt !== null && wait.seenAt !== undefined) return wait
    return this.save({ ...wait, seenAt: this.now() })
  }

  // The remote human answered: the wait closes and the work goes on.
  handle(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    const settled = this.settle(wait, 'handled')
    // A late answer never reopens a work that already ended (FR-09 state machine): the wait still
    // closes, the terminal work keeps its state.
    this.moveWork(workId, 'running')
    this.trail(wait, wait.kind === 'approval' ? 'approval_handled' : 'question_answered', 'handled', 'executor')
    return settled
  }

  // The remote human handed a question to the initiator (FR-04, D8①): the work goes on, the
  // initiator answers it and the answer rides back over the channel.
  forward(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.kind !== 'question') throw new Rejection('not-question', '只有提问可以转交发起方，审批必须由远端主人类处理')
    const settled = this.save({ ...this.settle(wait, 'handled'), forwardedAt: this.now() })
    this.moveWork(workId, 'running')
    this.trail(wait, 'question_forwarded', 'forwarded', 'executor')
    return settled
  }

  // The work ended elsewhere (cancelled, settled, refused): its open wait closes quietly, with no
  // work change and no timeout notice, so a later sweep cannot act on a finished work.
  close(workId: string): RemoteWorkWait | null {
    const wait = this.store.waiting(workId)
    if (!wait) return null
    try {
      return this.settle(wait, 'handled')
    } catch {
      return null
    }
  }

  // A question forwarded by the remote owner shows up as a card on the initiator (FR-04, D8①):
  // read-only apart from answering, never an approval button.
  receiveForward(workId: string, update: RemoteWaitUpdate): RemoteWorkWait {
    const held = this.store.waiting(workId)
    if (held && held.side === 'initiator') return this.save({ ...held, requestId: update.requestId ?? held.requestId, title: update.title ?? held.title, detail: update.detail ?? held.detail })
    const at = this.now()
    return this.save({
      id: randomUUID(), workId, kind: update.kind ?? 'question', mode: 'wait', state: 'waiting', side: 'initiator',
      startedAt: at, requestedAt: at, seenAt: null, endedAt: null, autoConfirmedAt: null,
      ...(update.requestId ? { requestId: update.requestId } : {}),
      ...(update.title !== undefined ? { title: update.title } : {}),
      ...(update.detail !== undefined ? { detail: update.detail } : {}),
      forwardedAt: at
    })
  }

  // The initiator answered a forwarded question: the card closes and the caller carries the text
  // back to the executor's member session.
  answer(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.side !== 'initiator') throw new Rejection('not-forwarded', '这不是转交发起方的提问')
    const settled = this.settle(wait, 'handled')
    this.trail(wait, 'question_answered', 'answered', 'initiator')
    return settled
  }

  // The remote human never answered and the wait ran out (FR-04): the work fails for the leader to
  // retry or reassign, and the configured channels are told.
  expire(workId: string): RemoteWorkWait {
    const wait = this.open(workId)
    if (wait.mode !== 'wait') throw new Rejection('not-waiting', '自动确认模式不等待超时')
    const settled = this.settle(wait, 'expired')
    // A work that already ended (cancelled by the leader, settled elsewhere) keeps its terminal
    // state; the wait closes without rewriting it or sending a timeout notice.
    if (this.moveWork(workId, 'failed', { error: { reason: 'timeout', detail: '等待远端主人类处理超时' } })) {
      this.trail(wait, 'remote_work_failed', 'expired', 'system')
      this.notify(wait, 'expired')
    }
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
    // A work already terminal keeps its own state.
    if (this.moveWork(workId, 'autoConfirmed', {
      result: autoConfirmReason(wait.kind),
      error: { reason: 'timeout', detail: autoConfirmReason(wait.kind) }
    })) {
      this.trail(wait, 'auto_confirmed', 'autoConfirmed', 'system')
      this.notify(wait, 'autoConfirmed')
    }
    return settled
  }

  // The scheduler pass (FR-04): an executor wait past its mode's timeout is expired or
  // auto-confirmed, by mode alone — the leader and the remote human decide nothing here. A card
  // forwarded to the initiator expires on its own without rewriting the remote work's state.
  sweep(): RemoteWorkWait[] {
    const done: RemoteWorkWait[] = []
    for (const wait of this.store.open()) {
      if (this.limitFor(wait) === null) continue
      const waited = this.now() - wait.startedAt
      const limit = this.limitFor(wait)!
      if (waited < limit) continue
      if (wait.side === 'initiator') {
        done.push(this.settle(wait, 'expired'))
      } else {
        done.push(wait.mode === 'autoConfirm' ? this.autoConfirm(wait.workId) : this.expire(wait.workId))
      }
    }
    return done
  }

  list(): RemoteWorkWait[] { return this.store.list() }
  waiting(workId: string): RemoteWorkWait | null { return this.store.waiting(workId) }
  latest(workId: string): RemoteWorkWait | null { return this.store.forWork(workId) }

  private limitFor(wait: RemoteWorkWait): number | null {
    if (wait.side === 'initiator') return this.waitLimit ? this.waitLimit() : this.waitLimitMs
    const limit = this.waitLimit ? this.waitLimit() : this.waitLimitMs
    return wait.mode === 'autoConfirm' ? limit * 2 : limit
  }

  private open(workId: string): RemoteWorkWait {
    const wait = this.store.waiting(workId)
    if (!wait) throw new Rejection('not-waiting', '这项工作没有在等待')
    return wait
  }

  private save(wait: RemoteWorkWait): RemoteWorkWait {
    const saved = this.store.save(wait)
    this.onChanged?.(saved)
    return saved
  }

  private settle(wait: RemoteWorkWait, state: RemoteWaitState, at = this.now()): RemoteWorkWait {
    const blocked = checkWaitTransition(wait.state, state)
    if (blocked) throw new Rejection(blocked, '等待状态不允许该动作')
    return this.save({ ...wait, state, endedAt: at, autoConfirmedAt: state === 'autoConfirmed' ? at : null })
  }

  // Moves the work only along a legal forward edge from an open state (FR-09 state machine): a
  // wait outcome that arrives after the work already ended never rewrites its terminal state.
  private moveWork(workId: string, to: RemoteWorkState, fields: Partial<RemoteWork> = {}): RemoteWork | null {
    const work = this.works.get(workId)
    if (!remoteWorkOpen(work)) return null
    if (work.state !== to && !remoteWorkStateAllows(work.state, to)) return null
    return this.works.patch(workId, { ...fields, state: to })
  }

  // FR-10: every approval/question action records who handled it and the enumerated outcome —
  // never the question's text, only the operation's facts.
  private trail(
    wait: RemoteWorkWait,
    kind: Parameters<PeerAuditStore['record']>[0]['kind'],
    outcome: 'handled' | 'forwarded' | 'answered' | 'expired' | 'autoConfirmed',
    handler: 'executor' | 'initiator' | 'system' = wait.side === 'initiator' ? 'initiator' : 'executor'
  ): void {
    const work = this.works.get(wait.workId)
    this.audit.record({
      kind, peerId: work.peerId,
      data: {
        workId: wait.workId, kind: wait.kind, mode: wait.mode, side: wait.side,
        handler, outcome,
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
