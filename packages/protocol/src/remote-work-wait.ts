import { z } from 'zod'

// The wait a remote work holds while its member sits on an approval or a question the remote
// human must answer (docs/PRD 跨主机智能体团队, FR-04, D8②). The wait has two modes: the work
// always waits for the remote human, or it settles by a preset once the extreme timeout passes.
export const RemoteWaitMode = z.enum(['wait', 'autoConfirm'])
export type RemoteWaitMode = z.infer<typeof RemoteWaitMode>

// What the member stopped on: an approval only the remote human may grant, or a question the
// remote human may hand to the initiator (FR-04, D8①).
export const RemoteWaitKind = z.enum(['approval', 'question'])
export type RemoteWaitKind = z.infer<typeof RemoteWaitKind>

// The wait's defaults (FR-04): thirty minutes of waiting, and the extreme timeout at twice that.
export const DEFAULT_APPROVAL_WAIT_MS = 30 * 60_000
export const AUTO_CONFIRM_MULTIPLIER = 2

// The states a wait moves through, forward only: waiting to handled, expired or autoConfirmed.
export const RemoteWaitState = z.enum(['waiting', 'handled', 'expired', 'autoConfirmed'])
export type RemoteWaitState = z.infer<typeof RemoteWaitState>
const WAIT_MOVES: Record<RemoteWaitState, readonly RemoteWaitState[]> = {
  waiting: ['handled', 'expired', 'autoConfirmed'],
  handled: [], expired: [], autoConfirmed: []
}
export function checkWaitTransition(from: RemoteWaitState, to: RemoteWaitState): string | null {
  return WAIT_MOVES[from].includes(to) ? null : 'wait-not-open'
}

export const RemoteWaitEvent = z.object({
  workId: z.string().min(1).max(200),
  kind: RemoteWaitKind,
  mode: RemoteWaitMode,
  // The push round-trip (审批往返时延 = seenAt - requestedAt) and the human's own handling time
  // (waitedMs) are separate measures (PRD 二节/HC-06).
  requestedAt: z.number().optional(),
  seenAt: z.number().nullable().optional(),
  waitedMs: z.number().int().nonnegative(),
  outcome: z.enum(['handled', 'expired', 'autoConfirmed'])
})
export type RemoteWaitEvent = z.infer<typeof RemoteWaitEvent>
export function waitEvent(event: Omit<RemoteWaitEvent, 'outcome'> & { outcome: RemoteWaitEvent['outcome'] }): RemoteWaitEvent {
  return RemoteWaitEvent.parse(event)
}

// The wait one remote work holds, by its id. Its times say how long the remote human was given and
// how long the wait actually ran (FR-10's audit reads them).
export const RemoteWorkWait = z.object({
  id: z.string().min(1).max(200),
  workId: z.string().min(1).max(200),
  kind: RemoteWaitKind,
  mode: RemoteWaitMode,
  state: RemoteWaitState,
  startedAt: z.number(),
  // When the remote human's card became visible; null until then (HC-06).
  requestedAt: z.number().optional(),
  seenAt: z.number().nullable().optional(),
  endedAt: z.number().nullable(),
  autoConfirmedAt: z.number().nullable()
})
export type RemoteWorkWait = z.infer<typeof RemoteWorkWait>

// Whether a wait has run past its mode's timeout (FR-04): the waiting mode expires at the wait's
// own limit, the auto-confirm mode at twice it.
export function waitExpired(wait: Pick<RemoteWorkWait, 'mode'>, waitedMs: number, limitMs: number = DEFAULT_APPROVAL_WAIT_MS): boolean {
  return waitedMs >= (wait.mode === 'autoConfirm' ? limitMs * AUTO_CONFIRM_MULTIPLIER : limitMs)
}

// The preset the extreme timeout settles with (FR-04): an approval is refused, a question is
// returned unanswered — never a guess the initiator never made.
export function autoConfirmReason(kind: RemoteWaitKind): string {
  return kind === 'approval' ? '审批按拒绝自动确认' : '远端未确认'
}