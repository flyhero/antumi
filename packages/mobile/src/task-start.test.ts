import { describe, expect, it } from 'vitest'
import { AgentProfile, type Task } from '@antumi/protocol'
import { startBlockerOf, startModeOf } from './task-start'

const BUILDER = '99999999-9999-4999-8999-999999999999'
const builder = AgentProfile.parse({ id: BUILDER, name: 'Builder', agent: 'claude', capability: 'develop', archivedAt: null, createdAt: 0, updatedAt: 0 })

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Coupon check',
    details: '',
    status: 'pending',
    repos: [{ path: '/shop', worktreePath: null, branch: null, startRef: null, start: null }],
    dependsOn: [],
    agent: 'claude',
    slug: null,
    derivedFrom: null,
    abandonReason: null,
    attempts: [],
    source: null,
    sourceSnapshot: null,
    images: [],
    awaitingInput: false,
    conversationId: null,
    plan: null,
    launch: {},
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  }
}

const dependency = task({ id: '00000000-0000-4000-8000-000000000002', status: 'review' })

describe('starting a task from the phone', () => {
  it('plans when the task keeps no mode, and otherwise takes its own', () => {
    expect(startModeOf(task(), {})).toBe('plan')
    expect(startModeOf(task({ launch: { permissionMode: 'acceptEdits' } }), {})).toBe('acceptEdits')
  })

  it('plans while what the task builds on is not yet accepted', () => {
    const waiting = task({ dependsOn: [dependency.id], launch: { permissionMode: 'acceptEdits' } })
    expect(startModeOf(waiting, { [dependency.id]: dependency })).toBe('plan')
    expect(startModeOf(waiting, { [dependency.id]: { ...dependency, status: 'done' } })).toBe('acceptEdits')
  })

  it('says why a task cannot start, by the same rules as the computer', () => {
    expect(startBlockerOf(task(), {})).toBeNull()
    expect(startBlockerOf(task({ agent: null }), {})).toBe('missing-agent')
    expect(startBlockerOf(task({ repos: [] }), {})).toBe('missing-repo')
    expect(startBlockerOf(task({ status: 'running' }), {})).toBe('not-pending')
  })

  it('says why a saved agent cannot take the task, once the phone has the saved agents', () => {
    const saved = task({ profileId: BUILDER })
    expect(startBlockerOf(saved, {}, [builder])).toBeNull()
    expect(startBlockerOf(saved, {}, [{ ...builder, archivedAt: 1 }])).toBe('profile-archived')
    expect(startBlockerOf(saved, {}, [{ ...builder, capability: 'readOnly' }])).toBe('profile-read-only')
    expect(startBlockerOf(saved, {}, [{ ...builder, coordinator: true }])).toBe('profile-coordinator')
    expect(startBlockerOf(saved, {}, [])).toBe('profile-not-found')
    // Before the saved agents arrive, the phone does not pretend the agent is gone.
    expect(startBlockerOf(saved, {})).toBeNull()
  })
})
