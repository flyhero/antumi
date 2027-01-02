import type { Conversation } from '@antumi/protocol'

// Display the active user first. A conversation using a checkout does not acquire it.
export function worktreeUser<C extends Pick<Conversation, 'id' | 'archivedAt' | 'updatedAt'>>(users: readonly C[], creator?: string): C | undefined {
  const rank = (conversation: C) => (conversation.archivedAt != null ? 2 : 0) + (conversation.id === creator ? 0 : 1)
  return [...users].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)[0]
}
