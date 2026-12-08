import { describe, expect, it } from 'vitest'
import { Task } from '@antumi/protocol'
import { taskActionKeys } from './task-actions'

const repo = (path: string) => ({ path, worktreePath: null, branch: null, startRef: null, start: null })

function task(fields: Record<string, unknown> = {}): Task {
  return Task.parse({
    id: '00000000-0000-4000-8000-000000000001', title: 'Coupon check', details: '', status: 'pending',
    repos: [repo('/shop')], dependsOn: [], agent: 'claude', createdAt: 0, updatedAt: 0, ...fields
  })
}

const facts = (over: Partial<Parameters<typeof taskActionKeys>[0]> = {}) => ({ task: task(), dependencies: [], turn: null, redoneAs: null, startBlocker: null, ...over })

describe('what a task offers on its page', () => {
  it('starts a pending task that can start, closes it without starting, or gives it up', () => {
    expect(taskActionKeys(facts())).toEqual(['start', 'accept', 'cancel', 'delete'])
    expect(taskActionKeys(facts({ startBlocker: 'missing-agent' }))).toEqual(['accept', 'cancel', 'delete'])
  })

  it('hands a running task in, accepts it or gives it to another agent', () => {
    expect(taskActionKeys(facts({ task: task({ status: 'running', conversationId: 'c1' }) })))
      .toEqual(['open', 'submit', 'accept', 'handoff', 'cancel', 'delete'])
    // Its agent mid-turn cannot hand it over yet.
    expect(taskActionKeys(facts({ task: task({ status: 'running', conversationId: 'c1' }), turn: 'running' })))
      .toEqual(['open', 'accept', 'cancel', 'delete'])
  })

  it('accepts a task under review, or redoes it, but not one given to a saved agent or a team', () => {
    const review = task({ status: 'review', conversationId: 'c1' })
    expect(taskActionKeys(facts({ task: review }))).toEqual(['open', 'accept', 'handoff', 'redo', 'cancel', 'delete'])
    expect(taskActionKeys(facts({ task: task({ ...review, profileId: '99999999-9999-4999-8999-999999999999' }) })))
      .toEqual(['open', 'accept', 'redo', 'cancel', 'delete'])
    expect(taskActionKeys(facts({ task: task({ ...review, squadId: '88888888-8888-4888-8888-888888888888' }) })))
      .toEqual(['open', 'accept', 'redo', 'cancel', 'delete'])
  })

  it('redoes an accepted task, or reopens a cancelled one unless a redo took its place', () => {
    expect(taskActionKeys(facts({ task: task({ status: 'done', conversationId: 'c1' }) }))).toEqual(['open', 'handoff', 'redo', 'delete'])
    const abandoned = task({ status: 'abandoned', conversationId: 'c1' })
    expect(taskActionKeys(facts({ task: abandoned }))).toEqual(['open', 'reopen', 'delete'])
    expect(taskActionKeys(facts({ task: abandoned, redoneAs: task({ id: '00000000-0000-4000-8000-000000000002' }) }))).toEqual(['open', 'delete'])
  })
})
