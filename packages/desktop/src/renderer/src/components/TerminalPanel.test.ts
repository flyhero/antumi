import { describe, expect, it, vi } from 'vitest'
import type { Task, Terminal } from '@antumi/protocol'

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
})

import { useWindow } from '../window-store'
import { quoteTarget } from './TerminalPanel'

const task: Task = {
  id: 'task-1',
  title: 'Fix bug',
  details: '',
  status: 'running',
  repos: [],
  dependsOn: [],
  agent: 'codex',
  slug: null,
  derivedFrom: null,
  abandonReason: null,
  attempts: [],
  source: null,
  sourceSnapshot: null,
  images: [],
  awaitingInput: false,
  conversationId: 'task-chat-1',
  plan: null,
  launch: {},
  createdAt: 0,
  updatedAt: 0
}

describe('terminal quoteTarget', () => {
  it('routes to the terminal’s own conversation first, otherwise the active section’s open chat', () => {
    const base = { ...useWindow.getInitialState(), overviewOpen: false }
    const tasks = { [task.id]: task }
    const terminal: Terminal = {
      id: 'term-1',
      title: 'shell',
      cwd: '/repo',
      sessionId: 'sess-1',
      conversationId: 'agent-chat-1',
      createdAt: 0,
      exited: false
    }

    expect(quoteTarget({ ...base, section: 'tasks', selectedId: task.id, selectedConversationId: 'old-chat' }, { tasks }, terminal)).toBe('agent-chat-1')

    const userTerminal: Terminal = { ...terminal, conversationId: null }
    expect(quoteTarget({ ...base, section: 'tasks', selectedId: task.id, selectedConversationId: 'old-chat' }, { tasks }, userTerminal)).toBe('task-chat-1')
    expect(quoteTarget({ ...base, section: 'conversations', selectedId: task.id, selectedConversationId: 'active-chat' }, { tasks }, userTerminal)).toBe('active-chat')
    expect(quoteTarget({ ...base, section: 'discussions', selectedConversationId: 'old-chat' }, { tasks }, userTerminal)).toBeNull()
    expect(quoteTarget({ ...base, section: 'conversations', selectedConversationId: 'active-chat', settingsOpen: true }, { tasks }, userTerminal)).toBeNull()
    expect(quoteTarget({ ...base, section: 'tasks', selectedId: task.id, overviewOpen: true }, { tasks }, userTerminal)).toBeNull()
  })
})
