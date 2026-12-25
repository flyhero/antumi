import { z } from 'zod'
import { AgentKind } from './agent'
import { ChatPermissionMode } from './chat'
import { ModelProviderId } from './model-provider-id'

// A piece of work a team's leader handed to a member on another node (docs/PRD 跨主机智能体团队,
// FR-03/FR-06). It runs as a conversation of its own on the executor's node; the initiator holds its
// state, its result and its delivery to the leader. The states move forward only (PRD 九).
export const RemoteWorkState = z.enum([
  'queued', 'running', 'awaiting', 'completed', 'failed', 'cancelled', 'delivered', 'unreachable', 'autoConfirmed'
])
export type RemoteWorkState = z.infer<typeof RemoteWorkState>

// The failure reasons a work may end with, as the protocol says them (FR-07): a node's path, token
// or internal detail never rides along.
export const RemoteWorkFailure = z.enum([
  'agent-missing', 'project-missing', 'project-not-git', 'project-ambiguous', 'project-dirty',
  'permission-widened', 'agent-failed', 'refused', 'timeout', 'offline', 'node-revoked', 'rate-limited'
])
export type RemoteWorkFailure = z.infer<typeof RemoteWorkFailure>
export const RemoteWorkError = z.object({ reason: RemoteWorkFailure, detail: z.string().max(500) })
export type RemoteWorkError = z.infer<typeof RemoteWorkError>

// What git says of where the work ended (FR-05): the branch it committed to, its head, the commits
// since the start and the files left uncommitted. `error` carries the reason when git could not be
// read, and the work still settles with it.
export const GitFacts = z.object({
  branch: z.string().trim().min(1).max(500),
  head: z.string().trim().min(1).max(64),
  commits: z.number().int().nonnegative(),
  changes: z.number().int().nonnegative(),
  error: z.string().trim().max(500).nullable().default(null)
})
export type GitFacts = z.infer<typeof GitFacts>

// How many times one work may be retried by hand (FR-06): three, four attempts in all.
export const MAX_REMOTE_WORK_RETRIES = 3

export const RemoteWork = z.object({
  id: z.string().uuid(),
  // The team run it was dispatched from.
  squadRunId: z.string().uuid(),
  memberId: z.string().uuid(),
  // The peer it went to.
  peerId: z.string().uuid(),
  // The leader's idempotency key: the executor never takes one work twice under the same ref.
  ref: z.string().trim().min(1).max(200),
  state: RemoteWorkState,
  // The executor's declared project path this work runs in, kept so the initiator can fetch its
  // branch back after the result (FR-03/FR-05/HC-01, HC-02).
  repoPath: z.string().trim().min(1).max(2000).optional(),
  instruction: z.string().trim().min(1).max(20000),
  capability: z.enum(['readOnly', 'develop']),
  // The agent this work runs with on the executor, kept so a retry can hand the work back under a
  // new ref without asking the leader to name it again (FR-06). Optional for older records.
  agent: AgentKind.optional(),
  // The member's permission mode and local profile match, so the executor starts the session with
  // the team's permission and its own local LLM config (FR-07/FR-09). Optional for older records.
  permissionMode: ChatPermissionMode.nullable().optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  modelProvider: ModelProviderId.nullable().optional(),
  effort: z.string().trim().min(1).max(200).nullable().optional(),
  memberName: z.string().trim().min(1).max(60).optional(),
  // The work a retry replaces, for a leader that retried by hand.
  retryOf: z.string().uuid().nullable(),
  // Attempts so far, the first one included.
  attempts: z.number().int().positive(),
  result: z.string().nullable(),
  error: RemoteWorkError.nullable(),
  git: GitFacts.nullable(),
  delivered: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number()
})
export type RemoteWork = z.infer<typeof RemoteWork>

// What the leader hands the executor when it dispatches a work (FR-03). The agent and the
// repository are what the executor needs to take the work under its ref and build a session of its
// own; an older dispatch without them is still accepted — the fields are optional, the executor
// falls back to its own judgement (FR-08, older cores ignore what they do not know).
export const RemoteWorkDispatch = z.object({
  squadRunId: z.string().uuid(),
  memberId: z.string().uuid(),
  peerId: z.string().uuid(),
  // The initiator's id for this work. The executor records the work under the same id, so its
  // settled result — which names the work by id — finds the initiator's record (FR-05). Optional
  // so an older initiator's dispatch still works; then the executor keeps its own generated id.
  workId: z.string().uuid().optional(),
  ref: z.string().trim().min(1).max(200),
  instruction: z.string().trim().min(1).max(20000),
  capability: z.enum(['readOnly', 'develop']),
  // Which agent the executor runs the work with, and which repository it is about. The executor
  // checks both exist on its own node before it takes the work (FR-03).
  agent: AgentKind.optional(),
  repoPath: z.string().trim().min(1).max(2000).optional(),
  // 方案 A (FR-03/HC-02): instead of naming an absolute path on the executor, the initiator may
  // send a Git URL and a relative repo name. The executor derives the path under its pre-authorized
  // work root, clones it, and declares the derived path back via `projects.list`. The URL cross the
  // wire only to the executor, which checks its own allowlist and never sends it to any peer.
  repoUrl: z.string().trim().min(1).max(2000).optional(),
  repoDir: z.string().trim().min(1).max(200).optional(),
  // The member's permission mode (FR-07), and the member's name and LLM snapshot. The executor
  // prefers its own local profile for the agent+name pair (FR-09: LLM follows the remote node's
  // config), falling back to the snapshot only when no local profile matches.
  permissionMode: ChatPermissionMode.nullable().optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  modelProvider: ModelProviderId.nullable().optional(),
  effort: z.string().trim().min(1).max(200).nullable().optional(),
  memberName: z.string().trim().min(1).max(60).optional()
})
export type RemoteWorkDispatch = z.infer<typeof RemoteWorkDispatch>

// 方案 A (FR-03/HC-02): the initiator asks the executor to derive a working directory under its
// pre-authorized root and clone a Git URL there, before or instead of dispatching a work. The
// result is the executor's own absolute path, which the initiator stores as the member's repoPath.
export const RemoteWorkPrepareRepo = z.object({
  peerId: z.string().uuid(),
  repoUrl: z.string().trim().min(1).max(2000),
  repoDir: z.string().trim().min(1).max(200).optional()
})
export type RemoteWorkPrepareRepo = z.infer<typeof RemoteWorkPrepareRepo>

// What the executor hands back when the work settles (FR-05).
export const RemoteWorkResult = z.object({
  workId: z.string().uuid(),
  state: z.enum(['completed', 'failed', 'cancelled', 'autoConfirmed']),
  result: z.string().nullable(),
  error: RemoteWorkError.nullable(),
  git: GitFacts.nullable()
})
export type RemoteWorkResult = z.infer<typeof RemoteWorkResult>

export function remoteWorkOpen(work: Pick<RemoteWork, 'state'>): boolean {
  return !['completed', 'failed', 'cancelled', 'delivered', 'autoConfirmed'].includes(work.state)
}

export function remoteWorkActive(work: Pick<RemoteWork, 'state'>): boolean {
  return work.state === 'running' || work.state === 'awaiting'
}

// The states a work may move to from here (PRD 九, HC-03): never back into a terminal state
// (`failed`, `cancelled`, `delivered`, `autoConfirmed`), so a replayed or reordered frame never
// reopens a settled work. `awaiting→running`, `unreachable→running` and the explicit `sentBack`
// recovery `delivered→running` are the controlled forward moves the PRD names; `completed→running`
// is the executor's local record resuming on a send-back.
const MOVES: Record<RemoteWorkState, readonly RemoteWorkState[]> = {
  // A queued work may take a settled result directly: the executor can run the work before its
  // answer reaches the initiator (a channel drop in between), and the result is then the forward
  // move — refusing it would leave the work running forever on a replayed answer (FR-05/FR-06).
  queued: ['running', 'completed', 'failed', 'cancelled', 'autoConfirmed'],
  running: ['awaiting', 'completed', 'failed', 'cancelled', 'unreachable'],
  awaiting: ['running', 'failed', 'cancelled', 'autoConfirmed'],
  // A result that arrives after the channel comes back settles an unreachable work too (FR-06).
  unreachable: ['running', 'completed', 'failed', 'cancelled', 'autoConfirmed'],
  completed: ['delivered', 'running'],
  // A send-back whose remote session is gone records the work as unable to continue (FR-05).
  delivered: ['running', 'failed'],
  failed: [],
  cancelled: [],
  autoConfirmed: []
}
export function remoteWorkStateAllows(from: RemoteWorkState, to: RemoteWorkState): boolean {
  return MOVES[from].includes(to)
}

// Whether a work may be retried by hand (FR-06): it must be settled and not yet spent its three.
export function remoteWorkRetryOf(work: Pick<RemoteWork, 'retryOf' | 'attempts'>): string | null {
  // Four attempts in all: the first and three retries (FR-06). A work that already made its fourth
  // is never retried again.
  if (work.attempts >= MAX_REMOTE_WORK_RETRIES + 1) return 'remote-work-retry-exhausted'
  return null
}