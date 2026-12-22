import { agentDescriptor, type AgentKind, type ChatItem, type Conversation } from '@antumi/protocol'

export const backgroundWork = (items: readonly ChatItem[]) => items.flatMap((item) =>
  item.kind === 'tool' && item.background && item.status === 'running' ? [(item.title || item.name).slice(0, 160)] : [])

// How long a member's or delegate's work waits, after its turn, on background work it left running
// (a long build or test) and the turn that work wakes, before it is stopped as unfinished.
export const BACKGROUND_WAIT_MS = 30 * 60_000

// What a member or delegate is told of work it leaves in the background as its turn ends.
export function backgroundWorkNote(agent: AgentKind): string {
  return agentDescriptor(agent).capabilities.backgroundWake
    ? `耗时的构建或测试可以放到后台：回合结束时后台命令还在跑，系统会等它跑完、你接着回复后再交出结果（最多 ${BACKGROUND_WAIT_MS / 60_000} 分钟）。开发服务器这类不会自己结束的命令，交结果前自己停掉。`
    : '回合结束后系统会收尾你的会话，仍在运行的后台命令会随会话停止。'
}

// wait: the turn's end is not the work's yet. Otherwise left: what still runs in the background, to
// be stopped with the agent; timedOut: the wait ran out first.
// userStopped: background work it was waited on for that the user stopped, which its result may still
// speak of as running.
export type BackgroundVerdict = { wait: true } | { wait: false; left: string[]; timedOut: boolean; userStopped: string[] }

type Wait = { turnId: string; tools: readonly string[]; deadline: number; timer: NodeJS.Timeout }

// A managed conversation's turn that ends with background work still running, on an agent that
// starts a turn of its own when that work ends, is not the end of its work: that next turn is. The
// chat's own events wake the caller as the work ends and the turn runs; the timer is only for the cap.
export class BackgroundWaits {
  private readonly waits = new Map<string, Wait>()
  constructor(private readonly wake: () => void, private readonly limitMs = BACKGROUND_WAIT_MS) {}

  // The conversation's last turn, `turnId`, has ended: whether to read its work's result now.
  judge(conversation: Pick<Conversation, 'id' | 'agent' | 'sessionId'>, items: readonly ChatItem[], turnId: string, now = Date.now()): BackgroundVerdict {
    this.sweep(now)
    const running = items.filter((item) => item.kind === 'tool' && item.background && item.status === 'running')
    const left = backgroundWork(running)
    const prior = this.waits.get(conversation.id)
    const userStopped = items.flatMap((item) => item.kind === 'tool' && item.stopReason === 'user' && prior?.tools.includes(item.id) ? [(item.title || item.name).slice(0, 160)] : [])
    // An agent gone wakes nothing: what it left is read as it stands.
    if (!agentDescriptor(conversation.agent).capabilities.backgroundWake || !conversation.sessionId) return this.done(conversation.id, left, false, userStopped)
    const deadline = prior?.deadline ?? now + this.limitMs
    if (now >= deadline) return this.done(conversation.id, left, true, userStopped)
    // Settled but its turn not begun yet: the agent is woken just after the work reports. Work the
    // user stopped wakes nothing.
    const due = prior?.turnId === turnId && prior.tools.some((id) => {
      const tool = items.find((item) => item.id === id)
      return tool?.kind === 'tool' && tool.status !== 'running' && tool.stopReason !== 'user'
    })
    if (!running.length && !due) return this.done(conversation.id, left, false, userStopped)
    const timer = prior?.timer ?? setTimeout(this.wake, deadline - now)
    timer.unref?.()
    this.waits.set(conversation.id, { turnId, tools: running.length ? running.map((item) => item.id) : prior?.tools ?? [], deadline, timer })
    return { wait: true }
  }

  close(): void {
    for (const wait of this.waits.values()) clearTimeout(wait.timer)
    this.waits.clear()
  }

  private done(id: string, left: string[], timedOut: boolean, userStopped: string[] = []): BackgroundVerdict {
    const wait = this.waits.get(id)
    if (wait) clearTimeout(wait.timer)
    this.waits.delete(id)
    return { wait: false, left, timedOut, userStopped }
  }

  // A wait whose work was stopped or ended elsewhere is judged no more: it goes once long past its cap.
  private sweep(now: number): void {
    for (const [id, wait] of this.waits) if (now >= wait.deadline + this.limitMs) this.done(id, [], false)
  }
}
