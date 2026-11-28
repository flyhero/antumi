import type { Conversation, CompletedConversationTurn } from '@antumi/protocol'

export type ConversationNotice = 'approval' | 'question' | 'finished'
export type NotificationTarget = { computer: string; pairedAt: number; conversation: string }
type Pairing = { key: string; pairedAt: number; paused?: string | undefined }

export function samePairing(target: NotificationTarget, computer: Pairing | undefined): boolean {
  return computer?.key === target.computer && computer.pairedAt === target.pairedAt && !computer.paused
}

type RouteCheck = 'ready' | 'drop' | 'wait'
export async function routeNotification(
  target: NotificationTarget,
  eligible: () => RouteCheck,
  lookup: (target: NotificationTarget) => Promise<boolean>
): Promise<RouteCheck> {
  const before = eligible()
  if (before !== 'ready') return before
  const found = await lookup(target)
  const after = eligible()
  return after === 'ready' && !found ? 'drop' : after
}

function requestOf(conversation: Conversation) {
  const request = conversation.chat?.request
  return conversation.sessionId && request?.requestId && (conversation.chat?.turn === 'awaiting' || request.async === true) ? request : null
}

export class ConversationNotifications {
  private seen = new Set<string>()

  baseline(computer: string, conversation: Conversation): void {
    const request = requestOf(conversation)
    if (request) this.remember(this.requestKey(computer, conversation, request.requestId, 'baseline'))
  }

  changed(computer: string, conversation: Conversation, completed: readonly CompletedConversationTurn[], requestOpened?: boolean): ConversationNotice[] {
    if (conversation.archivedAt != null || conversation.channel || conversation.helperOf || conversation.routineId || conversation.discussionId) return []
    const request = requestOf(conversation)
    const newRequest = request && requestOpened !== false &&
      (requestOpened === true || !this.seen.has(this.requestKey(computer, conversation, request.requestId, 'baseline'))) &&
      this.remember(this.requestKey(computer, conversation, request.requestId, 'request'))
    const finished = conversation.parentConversationId || conversation.squadRunId ? [] : completed.filter((turn) =>
      this.remember(JSON.stringify([computer, conversation.id, 'turn', turn.stageId, turn.itemId])))
    if (request) return newRequest ? [request.kind] : []
    return finished.map(() => 'finished')
  }

  private requestKey(computer: string, conversation: Conversation, id: string, kind: 'baseline' | 'request'): string {
    // Some adapters restart their request counter with each agent session.
    return JSON.stringify([computer, conversation.id, kind, conversation.sessionId, id])
  }

  private remember(id: string): boolean {
    if (this.seen.has(id)) return false
    this.seen.add(id)
    if (this.seen.size > 4096) {
      const oldest = this.seen.values().next().value
      if (oldest !== undefined) this.seen.delete(oldest)
    }
    return true
  }
}

// A live frame received during a list request takes priority over that request's snapshot.
export class ConversationUpdates {
  hasSnapshot = false
  private revision = 0
  private latest = new Map<string, { at: number; conversation: Conversation | null }>()

  changed(conversation: Conversation): void {
    this.latest.set(conversation.id, { at: ++this.revision, conversation })
  }

  deleted(id: string): void {
    this.latest.set(id, { at: ++this.revision, conversation: null })
  }

  snapshot(): (list: Conversation[]) => Record<string, Conversation> {
    const requested = this.revision
    return (list) => {
      this.hasSnapshot = true
      const merged = Object.fromEntries(list.map((conversation) => [conversation.id, conversation]))
      for (const [id, change] of this.latest) {
        if (change.at <= requested) continue
        if (change.conversation) merged[id] = change.conversation
        else delete merged[id]
      }
      return merged
    }
  }
}
