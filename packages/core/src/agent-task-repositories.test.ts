import { describe, expect, it, vi } from 'vitest'
import type { ChatDecision, ChatPermissionMode } from '@antumi/protocol'
import { AgentTaskRepositories } from './agent-task-repositories'

const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('AgentTaskRepositories', () => {
  it('asks for an agent that asks nothing itself, and leaves one that does to its mode', () => {
    const asks = (agent: 'codex' | 'claude', mode: ChatPermissionMode | null = 'acceptEdits') => new AgentTaskRepositories(() => ({ agent, mode }), async () => 'allow').asks('c')
    expect(asks('codex')).toBe(true)
    expect(asks('codex', null)).toBe(true)
    // Allowed everything, it has no sandbox to get out of.
    expect(asks('codex', 'bypass')).toBe(false)
    expect(asks('claude')).toBe(false)
  })

  it('takes a yes once, or for these repositories in this conversation', async () => {
    const answers: ChatDecision[] = ['allow', 'allowForSession', 'deny', 'deny']
    const ask = vi.fn(async () => answers.shift() ?? 'deny')
    const repositories = new AgentTaskRepositories(() => ({ agent: 'codex', mode: null }), ask)
    await repositories.clear('c', ['/a', '/b'])
    await repositories.clear('c', ['/a', '/b'])
    await repositories.clear('c', ['/b', '/a'])
    expect(ask).toHaveBeenCalledTimes(2)
    // Fewer of them were agreed to as well; one more was not, and only it is asked about.
    await repositories.clear('c', ['/b'])
    expect(ask).toHaveBeenCalledTimes(2)
    await expect(repositories.clear('c', ['/a', '/other'])).rejects.toMatchObject({ reason: 'task-repository-denied' })
    expect(ask).toHaveBeenLastCalledWith('c', ['/other'])
    await expect(repositories.clear('another', ['/a', '/b'])).rejects.toMatchObject({ reason: 'task-repository-denied' })
  })

  it('tells the agent to try again while the user has not answered, and takes the answer then', async () => {
    let answer: (decision: ChatDecision) => void = () => {}
    const ask = vi.fn(() => new Promise<ChatDecision>((resolve) => { answer = resolve }))
    const repositories = new AgentTaskRepositories(() => ({ agent: 'codex', mode: null }), ask, 5)
    await expect(repositories.clear('c', ['/a'])).rejects.toMatchObject({ reason: 'task-repository-awaiting-user' })
    answer('allow')
    await settled()
    await repositories.clear('c', ['/a'])
    expect(ask).toHaveBeenCalledTimes(1)
  })
})
