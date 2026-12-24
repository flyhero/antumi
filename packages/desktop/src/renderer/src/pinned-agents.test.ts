import { beforeEach, describe, expect, it } from 'vitest'
import { AgentProfile, Conversation } from '@antumi/protocol'
import { useWindow } from './window-store'
import { agentConversation, newAgentConversation, openPinnedAgent, pinAgent, pinnedAgents } from './pinned-agents'
import { TEST_HOST, testCore } from './test-host'
import { useHostPreferences } from './host-preferences'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
const agent = AgentProfile.parse({ id: id(1), name: '代码审查', agent: 'claude', archivedAt: null, createdAt: 1, updatedAt: 1 })
const chat = (n: number, profile = agent) => Conversation.parse({
  id: id(n), title: `会话 ${n}`, titleLocked: false, agent: 'claude', profile, workspacePath: '/project',
  projectPaths: ['/project'], managedWorkspace: false, sessionId: null, createdAt: n, updatedAt: n
})

beforeEach(() => {
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  testCore.setState({ agentProfiles: { [agent.id]: agent } })
  useHostPreferences.of(TEST_HOST).setState({ pinnedAgentIds: [] })
})

describe('pinned agents', () => {
  it('keeps pin order, removes duplicates and hides unavailable or archived agents', () => {
    const second = { ...agent, id: id(2), name: '第二位' }
    const archived = { ...agent, id: id(3), archivedAt: 10 }
    const profiles = { [agent.id]: agent, [second.id]: second, [archived.id]: archived }
    expect(pinnedAgents([second.id, id(99), archived.id, agent.id, second.id], profiles)).toEqual([second, agent])
  })

  it('pins an agent once and unpins it without changing its conversations', () => {
    const conversation = chat(10)
    testCore.setState({ conversations: { [conversation.id]: conversation } })
    pinAgent(TEST_HOST, agent.id, true)
    pinAgent(TEST_HOST, agent.id, true)
    expect(useHostPreferences.of(TEST_HOST).getState().pinnedAgentIds).toEqual([agent.id])
    pinAgent(TEST_HOST, agent.id, false)
    expect(useHostPreferences.of(TEST_HOST).getState().pinnedAgentIds).toEqual([])
    expect(testCore.getState().conversations[conversation.id]).toEqual(conversation)
  })

  it('continues the latest ordinary chat, ignoring tasks, delegated, routine, chat platform and archived chats', () => {
    const older = chat(10)
    const latest = chat(11)
    const excluded = [
      { ...chat(12), archivedAt: 20 },
      { ...chat(13), taskId: id(50) },
      { ...chat(14), parentConversationId: id(51) },
      { ...chat(15), routineId: id(52) },
      chat(16, { ...agent, id: id(2) }),
      { ...chat(17), channel: { channelId: id(53), platform: 'slack' as const, asker: 'U1', place: 'C1', open: true } }
    ]
    expect(agentConversation(agent.id, [older, ...excluded, latest], null)).toEqual(latest)
    expect(agentConversation(agent.id, [older, latest], older.id)).toEqual(older)
    testCore.setState({ conversations: { [older.id]: older, [latest.id]: latest } })
    openPinnedAgent(TEST_HOST, agent.id)
    expect(useWindow.getState()).toMatchObject({ section: 'conversations', selectedConversationId: latest.id, overviewOpen: false, conversationDraft: false })
  })

  it('opens an agent draft when no ordinary chat exists and preserves an existing draft', () => {
    openPinnedAgent(TEST_HOST, agent.id)
    expect(useWindow.getState()).toMatchObject({ section: 'conversations', conversationDraft: true, selectedConversationId: null, draftProfileId: agent.id })
    const carry = { text: '还没发送的内容', projects: ['/project'], agent: null, model: null }
    useWindow.setState({ worktreesOpen: true, conversationDraftCarry: carry })
    openPinnedAgent(TEST_HOST, agent.id)
    expect(useWindow.getState().conversationDraftCarry).toEqual(carry)
    expect(useWindow.getState()).toMatchObject({ conversationDraft: true, worktreesOpen: false, draftProfileId: agent.id })
  })

  it('can explicitly start another chat and does nothing for a missing or archived agent', () => {
    const conversation = chat(10)
    testCore.setState({ conversations: { [conversation.id]: conversation } })
    openPinnedAgent(TEST_HOST, agent.id)
    newAgentConversation(TEST_HOST, agent.id)
    expect(useWindow.getState()).toMatchObject({ conversationDraft: true, selectedConversationId: null, draftProfileId: agent.id })
    testCore.setState({ agentProfiles: { [agent.id]: { ...agent, archivedAt: 20 } } })
    useWindow.setState({ overviewOpen: true })
    openPinnedAgent(TEST_HOST, agent.id)
    openPinnedAgent(TEST_HOST, id(99))
    expect(useWindow.getState().overviewOpen).toBe(true)
  })
})
