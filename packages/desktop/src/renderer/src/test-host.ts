import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup as renderBare } from 'react-dom/server'
import { Conversation, Discussion, Task } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { HostScope } from './host-scope'
import { registerHost } from './hosts'

// One host for tests that need no more than that: registered as this is imported, its store to seed
// and read, and the scope a component under test is drawn in.
export const TEST_HOST: HostKey = 'local'
export const testCore = registerHost(TEST_HOST)

export const inTestHost = (node: ReactNode) => createElement(HostScope, { host: TEST_HOST }, node)

export const renderToStaticMarkup = (node: ReactNode): string => renderBare(inTestHost(node))

// Actions on an id go to the host that has it, so what a test acts on is put there first.
export function seedConversation(id: string): Conversation {
  const conversation: Conversation = { id, title: 'Chat', titleLocked: false, agent: 'claude', workspacePath: '/repo', projectPaths: ['/repo'], managedWorkspace: false, sessionId: 'session', createdAt: 0, updatedAt: 0 }
  testCore.setState((state) => ({ conversations: { ...state.conversations, [id]: conversation } }))
  return conversation
}

export function seedTask(id: string): Task {
  const task = Task.parse({ id, title: 'Task', details: '', status: 'pending', repos: [], dependsOn: [], agent: 'claude', createdAt: 0, updatedAt: 0 })
  testCore.setState((state) => ({ tasks: { ...state.tasks, [id]: task } }))
  return task
}

export function seedDiscussion(id: string): Discussion {
  const discussion = Discussion.parse({
    id, title: 'Group', topic: 'Topic', projectPaths: [], members: [], chairId: '00000000-0000-4000-8000-000000000001', format: 'free', maxRounds: 1, anonymous: false,
    state: 'done', step: null, round: 1, lastRound: 1, pinnedAt: null, archivedAt: null, createdAt: 0, updatedAt: 0
  })
  testCore.setState((state) => ({ discussions: { ...state.discussions, [id]: discussion } }))
  return discussion
}

// Calls a component or a hook as a function, for tests that read what it answers rather than draw it.
export function insideTestHost<T>(read: () => T): T {
  const answers: T[] = []
  function Reader() {
    answers.push(read())
    return null
  }
  renderToStaticMarkup(createElement(Reader))
  const [answer] = answers
  if (answer === undefined) throw new Error('nothing was read')
  return answer
}
