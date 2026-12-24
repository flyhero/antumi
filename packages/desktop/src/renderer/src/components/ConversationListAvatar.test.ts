import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { AgentProfile, Conversation, SquadRun, Task, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { useWindow } from '../window-store'
import { usePreferences } from '../preferences'
import { ConversationList } from './ConversationList'
import { testCore, renderToStaticMarkup, TEST_HOST } from '../test-host'
import { useHostPreferences } from '../host-preferences'

// Read the live store instead of Zustand's fixed SSR hydration snapshot.
vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  return { ...zustand, create: <T>() => (initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
const profile = AgentProfile.parse({ id: id(9), name: '代码审查', agent: 'claude', archivedAt: null, createdAt: 1, updatedAt: 1 })
const chat = (n: number, title: string, patch: Partial<Conversation> = {}) => Conversation.parse({
  id: id(n), title, titleLocked: false, agent: 'claude', workspacePath: '/w', projectPaths: ['/code/app'], managedWorkspace: false,
  sessionId: null, createdAt: n, updatedAt: n, profile, ...patch
})
const task = (n: number) => Task.parse({
  id: id(n), title: '审查任务', details: '', status: 'running', repos: [{ path: '/code/app', worktreePath: null, branch: null }],
  dependsOn: [], agent: 'claude', createdAt: n, updatedAt: n, conversationId: id(n)
})

beforeEach(() => {
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  const client = createRpcClient(() => {})
  const rpc: RpcConnection = { ...client, features: ['conversation-archive', 'agent-profiles', 'task-conversation-summaries', 'task-conversation-rows'], close: () => {}, closed: new Promise(() => {}) }
  testCore.setState({ connection: 'connected', rpc, agentProfiles: { [profile.id]: profile } })
  usePreferences.setState({ conversationKinds: 'all', conversationGroup: 'none', conversationSort: 'created' })
  useHostPreferences.of(TEST_HOST).setState({ foldedConversationGroups: [], expandedConversationFamilies: [] })
})

function row(html: string, attribute: string, value: string): string {
  const start = html.indexOf(`${attribute}="${value}"`)
  const end = html.indexOf('</button>', start)
  return html.slice(start, end)
}

describe('an agent\'s face in the conversation list', () => {
  it('shows a working member and a pending question on the idle leader’s task, without a PR button', () => {
    const run = SquadRun.parse({ id: id(4), taskId: id(2), leaderConversationId: id(2), state: 'running',
      permissionMode: 'ask', allowBypass: false, summary: null, createdAt: 1, updatedAt: 1,
      squad: { id: id(3), name: 'Team', leaderId: id(5), createdAt: 1, updatedAt: 1, archivedAt: null, members: [
        { id: id(5), name: 'Lead', agent: 'claude' }, { id: id(6), name: 'Dev', agent: 'codex', capability: 'develop' }
      ] },
      works: [{ id: id(8), memberId: id(6), conversationId: id(7), instruction: 'test', capability: 'develop',
        state: 'running', result: null, error: null, delivered: false, createdAt: 1, updatedAt: 1 }]
    })
    const leader = chat(2, '审查任务', { taskId: id(2), sessionId: 'lead', chat: { turn: 'idle' } })
    const member = chat(7, '成员', { squadRunId: run.id, sessionId: 'dev', chat: { turn: 'running' } })
    testCore.setState({
      conversations: { [leader.id]: leader, [member.id]: member }, squadRuns: { [run.id]: run },
      tasks: { [id(2)]: { ...task(2), squadId: run.squad.id } },
      pullRequests: { [id(2)]: [{ taskId: id(2), repoPath: '/code/app', repo: { host: 'github', owner: 'owner', name: 'app' },
        number: 42, url: 'https://github.com/owner/app/pull/42', headBranch: 'test', base: 'main', status: null, problem: null, fetchedAt: null, refreshing: false }] }
    })
    const render = () => row(renderToStaticMarkup(createElement(ConversationList)), 'data-task-id', id(2))
    expect(render()).toContain('团队工作中')
    expect(render()).not.toContain('空闲')
    expect(render()).not.toContain('pr-chip')
    const request = { requestId: 'q', kind: 'question' as const, title: 'Which?', tool: null, decisions: [], open: 1 }
    testCore.setState({ conversations: { [leader.id]: leader, [member.id]: { ...member, chat: { turn: 'awaiting', request } } } })
    expect(render()).toContain('data-glyph="awaiting"')
    expect(render()).toContain('等你回复')
  })

  it('draws a saved agent\'s own face, and still says which agent it runs on', () => {
    testCore.setState({
      conversations: { [id(1)]: chat(1, '审查会话'), [id(2)]: chat(2, '审查任务') },
      tasks: { [id(2)]: task(2) }
    })
    const html = renderToStaticMarkup(createElement(ConversationList))
    // A chat's row leads with the face, its meta line names the agent.
    const chatRow = row(html, 'data-conversation-id', id(1))
    expect(chatRow).toContain('class="agent-avatar"')
    expect(chatRow).toContain('agent-mark-claude')
    // A task's row leads with the board's icon, so its meta line shows the face.
    const taskRow = row(html, 'data-task-id', id(2))
    expect(taskRow).toContain('class="agent-avatar"')
    expect(taskRow).not.toContain('agent-mark-claude')
  })
})
