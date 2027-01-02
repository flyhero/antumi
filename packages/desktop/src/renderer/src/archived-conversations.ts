import { conversationProject, type Conversation } from '@antumi/protocol'
import { getLanguage } from './i18n'
import { archivedApart } from './conversation-list-lineage'
import { isListedConversation } from './search-palette'

// `project` is the project the sidebar lists it under (a worktree's repository), null for those with none; they go last.
export type ArchivedGroup = { key: string; project: string | null; conversations: Conversation[] }

// A delegated member is deleted with its caller, never by itself.
export const deletableApart = (conversation: Conversation) => !conversation.parentConversationId

// The archived conversations the sidebar lists, by primary project, the latest archived first.
export function archivedByProject(conversations: readonly Conversation[], name: (path: string) => string): ArchivedGroup[] {
  const groups = new Map<string, ArchivedGroup>()
  const byId = new Map(conversations.map((each) => [each.id, each]))
  const archived = conversations.filter((each) => each.archivedAt != null && (isListedConversation(each) || archivedApart(each, byId.get(each.parentConversationId ?? ''))))
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
  for (const conversation of archived) {
    const project = conversationProject(conversation) ?? null
    const key = project ?? ''
    const group = groups.get(key) ?? { key, project, conversations: [] }
    group.conversations.push(conversation)
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => a.project === null ? 1 : b.project === null ? -1 : name(a.project).localeCompare(name(b.project), getLanguage()))
}
