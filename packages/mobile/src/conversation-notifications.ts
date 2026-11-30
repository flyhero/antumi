import type { Conversation, ConversationAlert } from '@antumi/protocol'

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

// A live frame received during a list request takes priority over that request's snapshot.
export class ConversationUpdates {
  hasSnapshot = false
  hasTasks = false
  readonly taskNotices = new Map<string, { target: NotificationTarget; taskId: string; alert: ConversationAlert; title: string }>()
  private revision = 0
  private latest = new Map<string, { at: number; conversation: Conversation | null }>()

  changed(conversation: Conversation): void {
    this.latest.set(conversation.id, { at: ++this.revision, conversation })
  }

  deleted(id: string): void {
    this.taskNotices.delete(id)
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
