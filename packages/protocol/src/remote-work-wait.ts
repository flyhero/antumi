import { z } from 'zod'
import { PEER_RATE_LIMIT } from './peer'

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
// The other timeouts the PRD fixes (FR-06): five minutes in the offline queue, a day of tolerance
// before a disconnected work is called lost, and 30 seconds between repeated remote notices.
export const DEFAULT_QUEUE_TIMEOUT_MS = 5 * 60_000
export const DEFAULT_UNREACHABLE_TOLERANCE_MS = 24 * 60 * 60 * 1000
export const REMOTE_NOTICE_GAP_MS = 30_000

// The node's configurable wait mode and timeouts (D8②/FR-06), persisted in its own database.
export const RemoteWorkSettings = z.object({
  waitMode: RemoteWaitMode.default('wait'),
  approvalWaitTimeoutMs: z.number().int().min(60_000).max(7 * 24 * 60 * 60_000).default(DEFAULT_APPROVAL_WAIT_MS),
  queueTimeoutMs: z.number().int().min(10_000).max(24 * 60 * 60_000).default(DEFAULT_QUEUE_TIMEOUT_MS),
  unreachableToleranceMs: z.number().int().min(60_000).max(30 * 24 * 60 * 60_000).default(DEFAULT_UNREACHABLE_TOLERANCE_MS),
  // FR-10: the per-minute ceiling on calls from one paired node; default 60, configurable.
  peerRateLimit: z.number().int().min(1).max(10_000).default(PEER_RATE_LIMIT)
})
export type RemoteWorkSettings = z.infer<typeof RemoteWorkSettings>
export const RemoteWorkSettingsInput = RemoteWorkSettings.partial()
export type RemoteWorkSettingsInput = z.infer<typeof RemoteWorkSettingsInput>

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
  autoConfirmedAt: z.number().nullable(),
  // Which side owns this wait's card: the executor holds the member's approval/question, the
  // initiator holds a question the remote owner forwarded to it (FR-04, D8①).
  side: z.enum(['executor', 'initiator']).optional(),
  // The member's request as the owner's card shows it; `detail` carries the question's wording or
  // the approval's command, never a credential.
  requestId: z.string().optional(),
  title: z.string().max(500).optional(),
  detail: z.string().max(4000).nullable().optional(),
  forwardedAt: z.number().nullable().optional()
})
export type RemoteWorkWait = z.infer<typeof RemoteWorkWait>

// What the executor tells the initiator about its member's wait, and the initiator's answer to a
// forwarded question (FR-04, D8①). Both ride the paired channel's small allowlist.
export const RemoteWaitUpdate = z.object({
  workId: z.string().uuid(),
  state: z.enum(['awaiting', 'running', 'forwarded']),
  kind: RemoteWaitKind.optional(),
  requestId: z.string().optional(),
  title: z.string().max(500).optional(),
  detail: z.string().max(4000).nullable().optional()
})
export type RemoteWaitUpdate = z.infer<typeof RemoteWaitUpdate>

export const RemoteWaitAnswer = z.object({
  workId: z.string().uuid(),
  requestId: z.string().optional(),
  text: z.string().trim().min(1).max(4000)
})
export type RemoteWaitAnswer = z.infer<typeof RemoteWaitAnswer>

// A timeout notice for the owning human (FR-04/FR-06, MC-01): who should see it, what happened,
// and the work's member and node, without any path or instruction text in the webhook.
export const RemoteNotice = z.object({
  event: z.enum(['waitExpired', 'autoConfirmed', 'queueTimedOut', 'unreachable']),
  side: z.enum(['executor', 'initiator']),
  workId: z.string().uuid(),
  peerId: z.string().uuid().nullable(),
  memberName: z.string().max(200).optional(),
  peerName: z.string().max(80).optional(),
  kind: RemoteWaitKind.optional(),
  waitedMs: z.number().int().nonnegative().optional(),
  outcome: z.enum(['expired', 'autoConfirmed']).optional()
})
export type RemoteNotice = z.infer<typeof RemoteNotice>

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