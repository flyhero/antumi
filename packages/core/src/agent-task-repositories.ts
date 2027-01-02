import { agentBypassMode, type AgentKind, type ChatDecision, type ChatPermissionMode } from '@antumi/protocol'
import { adapterOf } from './agents'
import { TERMINAL_DECISION_WAIT_MS } from './agent-terminals'
import { LateAnswers } from './late-answers'
import { Rejection } from './rejection'

// Asks the user before a task goes to a repository found inside the conversation's folder. Laying
// out its worktree has core run what that repository's own .git names (hooks, filters), outside the
// sandbox an agent runs in. A sandbox keeps the .git of the folder it was opened on from being
// written, not one further in, which the agent may have changed or made itself. An agent that asks
// before it acts had the user settle those changes; for one that works in a sandbox and asks
// nothing (Codex), Antumi asks in the chat: this once, or these repositories in the conversation.
// Allowed everything, an agent has no sandbox to get out of, and is not asked about.
export class AgentTaskRepositories {
  private readonly answers: LateAnswers
  // Repositories allowed for a conversation, each on its own: a later task may go to fewer of them.
  private readonly allowed = new Set<string>()

  constructor(
    private readonly caller: (conversationId: string) => { agent: AgentKind; mode: ChatPermissionMode | null },
    private readonly ask: (conversationId: string, repositories: readonly string[]) => Promise<ChatDecision>,
    waitMs = TERMINAL_DECISION_WAIT_MS
  ) {
    this.answers = new LateAnswers(waitMs)
  }

  asks(conversationId: string): boolean {
    const { agent, mode } = this.caller(conversationId)
    return adapterOf(agent).mcpApproval === 'antumi' && mode !== agentBypassMode(agent)
  }

  async clear(conversationId: string, repositories: readonly string[]): Promise<void> {
    const keyOf = (repository: string) => JSON.stringify([conversationId, repository])
    const left = repositories.filter((repository) => !this.allowed.has(keyOf(repository)))
    if (left.length === 0) return
    const key = JSON.stringify([conversationId, ...[...left].sort()])
    const outcome = await this.answers.settle(key, key, async () => {
      const decision = await this.ask(conversationId, left)
      if (decision === 'allowForSession') for (const repository of left) this.allowed.add(keyOf(repository))
      return decision
    })
    if (outcome === 'awaiting') throw new Rejection('task-repository-awaiting-user', '还没有派出：在等用户在 Antumi 里确认能不能用这些仓库。用户同意后用同样的参数再调用一次。')
    if (outcome === 'denied') throw new Rejection('task-repository-denied', '没有得到同意，任务没有派出。不要换一种方式去做同一件事。')
  }
}
