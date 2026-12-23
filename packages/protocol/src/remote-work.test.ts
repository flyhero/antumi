import { describe, expect, it } from 'vitest'
import {
  RemoteWorkState, RemoteWork, RemoteWorkDispatch, RemoteWorkResult, GitFacts, RemoteWorkFailure,
  remoteWorkOpen, remoteWorkActive, remoteWorkRetryOf, remoteWorkStateAllows, MAX_REMOTE_WORK_RETRIES
} from './remote-work'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

const work = (fields: Partial<RemoteWork> = {}): RemoteWork => RemoteWork.parse({
  id: id(1), squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', state: 'queued',
  instruction: 'do it', capability: 'develop', retryOf: null, attempts: 1, result: null, error: null,
  git: null, delivered: false, createdAt: 0, updatedAt: 0, ...fields
})

describe('the remote work state machine (FR-03/FR-06, PRD 九)', () => {
  it('names the states of the initiator side', () => {
    expect(RemoteWorkState.options).toEqual([
      'queued', 'running', 'awaiting', 'completed', 'failed', 'cancelled', 'delivered', 'unreachable', 'autoConfirmed'
    ])
  })

  it('opens a work while it is not settled', () => {
    expect(remoteWorkOpen(work({ state: 'queued' }))).toBe(true)
    expect(remoteWorkOpen(work({ state: 'running' }))).toBe(true)
    expect(remoteWorkOpen(work({ state: 'awaiting' }))).toBe(true)
    expect(remoteWorkOpen(work({ state: 'unreachable' }))).toBe(true)
    expect(remoteWorkOpen(work({ state: 'completed' }))).toBe(false)
    expect(remoteWorkOpen(work({ state: 'failed' }))).toBe(false)
    expect(remoteWorkOpen(work({ state: 'cancelled' }))).toBe(false)
    expect(remoteWorkOpen(work({ state: 'delivered' }))).toBe(false)
    expect(remoteWorkOpen(work({ state: 'autoConfirmed' }))).toBe(false)
  })

  it('counts a work as active while it still runs', () => {
    expect(remoteWorkActive(work({ state: 'running' }))).toBe(true)
    expect(remoteWorkActive(work({ state: 'awaiting' }))).toBe(true)
    expect(remoteWorkActive(work({ state: 'queued' }))).toBe(false)
    expect(remoteWorkActive(work({ state: 'failed' }))).toBe(false)
  })

  it('moves only forward, never back (防重放)', () => {
    // queued → running → completed → delivered; failed and cancelled are terminal.
    expect(remoteWorkStateAllows('queued', 'running')).toBe(true)
    expect(remoteWorkStateAllows('running', 'completed')).toBe(true)
    expect(remoteWorkStateAllows('running', 'awaiting')).toBe(true)
    expect(remoteWorkStateAllows('awaiting', 'running')).toBe(true)
    expect(remoteWorkStateAllows('awaiting', 'failed')).toBe(true)
    expect(remoteWorkStateAllows('awaiting', 'autoConfirmed')).toBe(true)
    expect(remoteWorkStateAllows('running', 'unreachable')).toBe(true)
    expect(remoteWorkStateAllows('unreachable', 'running')).toBe(true)
    expect(remoteWorkStateAllows('unreachable', 'failed')).toBe(true)
    // A result that arrives after the channel comes back settles an unreachable work (FR-06).
    expect(remoteWorkStateAllows('unreachable', 'completed')).toBe(true)
    expect(remoteWorkStateAllows('unreachable', 'cancelled')).toBe(true)
    expect(remoteWorkStateAllows('unreachable', 'autoConfirmed')).toBe(true)
    expect(remoteWorkStateAllows('completed', 'delivered')).toBe(true)
    // PRD 九/HC-03: the controlled recoveries are allowed, but no terminal state is reopened by a
    // replay or an out-of-order frame.
    expect(remoteWorkStateAllows('completed', 'running')).toBe(true)
    expect(remoteWorkStateAllows('delivered', 'running')).toBe(true)
    // A send-back whose remote session is gone records the work as unable to continue (FR-05).
    expect(remoteWorkStateAllows('delivered', 'failed')).toBe(true)
    expect(remoteWorkStateAllows('running', 'queued')).toBe(false)
    expect(remoteWorkStateAllows('failed', 'queued')).toBe(false)
    expect(remoteWorkStateAllows('autoConfirmed', 'running')).toBe(false)
    expect(remoteWorkStateAllows('cancelled', 'running')).toBe(false)
  })

  it('bounds explicit retries at three (FR-06)', () => {
    expect(MAX_REMOTE_WORK_RETRIES).toBe(3)
    // The first attempt and its three retries: a fourth attempt is the last, never retried again.
    expect(remoteWorkRetryOf(work({ attempts: 1 }))).toBeNull()
    expect(remoteWorkRetryOf(work({ attempts: 3 }))).toBeNull()
    expect(remoteWorkRetryOf(work({ attempts: 4 }))).toBe('remote-work-retry-exhausted')
    expect(remoteWorkRetryOf(work({ attempts: 5 }))).toBe('remote-work-retry-exhausted')
    expect(remoteWorkRetryOf(work({ retryOf: id(5), attempts: 2 }))).toBeNull()
  })

  it('parses a work with its git facts and failure reason', () => {
    const parsed = work({
      state: 'completed',
      result: 'done',
      git: { branch: 'feat/x', head: 'abc1234', commits: 3, changes: 2, error: null }
    })
    expect(parsed.git?.branch).toBe('feat/x')
    expect(parsed.git?.commits).toBe(3)
    const failed = work({ state: 'failed', error: { reason: 'agent-missing', detail: '智能体不存在' } })
    expect(failed.error?.reason).toBe('agent-missing')
  })

  it('refuses a work whose state is unknown', () => {
    expect(RemoteWork.safeParse({ ...work(), state: 'exploded' }).success).toBe(false)
  })

  it('takes a dispatch request with its ref, member and instruction', () => {
    const dispatch = RemoteWorkDispatch.parse({ squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: 'do it', capability: 'develop' })
    expect(dispatch.ref).toBe('r-1')
    expect(RemoteWorkDispatch.safeParse({ squadRunId: id(2), memberId: id(3), peerId: id(4), ref: ' ', instruction: 'do it', capability: 'develop' }).success).toBe(false)
    expect(RemoteWorkDispatch.safeParse({ squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: '', capability: 'develop' }).success).toBe(false)
  })

  it('carries the agent and the repository a remote work runs on (FR-03)', () => {
    // The executor takes the work under its ref and builds a session of its own: it needs to know
    // which agent to run and which repository the work is about. An older dispatch without them is
    // still accepted — the fields are optional, the executor falls back to its own judgement.
    const full = RemoteWorkDispatch.parse({ squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: 'do it', capability: 'develop', agent: 'codex', repoPath: '/repo/delivery' })
    expect(full.agent).toBe('codex')
    expect(full.repoPath).toBe('/repo/delivery')
    const bare = RemoteWorkDispatch.parse({ squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: 'do it', capability: 'develop' })
    expect(bare.agent).toBeUndefined()
    expect(bare.repoPath).toBeUndefined()
  })

  it('carries the git facts of a finished work, with the reason it could not read them', () => {
    const facts = GitFacts.parse({ branch: 'main', head: 'abc', commits: 0, changes: 1, error: 'worktree gone' })
    expect(facts.commits).toBe(0)
    expect(facts.error).toBe('worktree gone')
    const broken = GitFacts.safeParse({ branch: 'main', head: 'abc', commits: -1, changes: 1, error: null })
    expect(broken.success).toBe(false)
  })

  it('keeps the failure reason to the protocol enum (FR-07)', () => {
    expect(RemoteWorkFailure.options).toEqual(['agent-missing', 'project-missing', 'project-not-git', 'project-ambiguous', 'project-dirty', 'permission-widened', 'agent-failed', 'refused', 'timeout', 'offline', 'node-revoked', 'rate-limited'])
    expect(RemoteWork.safeParse({ ...work(), state: 'failed', error: { reason: 'secret-path-leak', detail: '/home/x' } }).success).toBe(false)
  })
})