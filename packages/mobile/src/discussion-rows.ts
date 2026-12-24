import type { Conversation, Discussion } from '@antumi/protocol'
import { conversationStatus, inboxSections, type InboxSections } from './conversation-rows'
import { discussionRequests, discussionStatus } from './discussion-progress'
import { folderName } from './labels'

// Group chats among the conversations of the list: one row stands for the group, in place of its
// members' own conversations, and joins the sections as they do.

export type ListEntry =
  | { kind: 'conversation'; id: string; conversation: Conversation }
  // requests: the members' conversations that wait on the user.
  | { kind: 'discussion'; id: string; discussion: Discussion; requests: Conversation[] }

type Discussions = Readonly<Record<string, Discussion>>

// Whether a conversation is a member's of a group chat the phone knows, whose row stands for it. An
// older computer tells of no group, and its members are listed themselves while they wait.
export function inKnownGroup(conversation: Pick<Conversation, 'discussionId'>, discussions: Discussions): boolean {
  return Boolean(conversation.discussionId && discussions[conversation.discussionId])
}

// The group chat a member's conversation belongs to. Read from the groups, so that a notification
// opens the group before, or without, the conversation itself.
export function groupOfMember(discussions: Discussions, conversationId: string): string | null {
  return Object.values(discussions).find((discussion) => [...discussion.members, ...discussion.formerMembers].some((member) => member.conversationId === conversationId))?.id ?? null
}

export function listedDiscussions(discussions: Discussions): Discussion[] {
  return Object.values(discussions).filter((discussion) => discussion.archivedAt === null)
}

// Narrowed as conversations are: to the group's first project, and by title, topic or project.
export function filterDiscussions(discussions: readonly Discussion[], { project, query }: { project: string | null; query: string }): Discussion[] {
  const needle = query.trim().toLocaleLowerCase()
  return discussions.filter((discussion) => {
    if (project && discussion.projectPaths[0] !== project) return false
    return !needle || [discussion.title, discussion.topic, ...discussion.projectPaths.map(folderName)].some((value) => value.toLocaleLowerCase().includes(needle))
  })
}

export function listEntries(conversations: readonly Conversation[], discussions: readonly Discussion[], held: Readonly<Record<string, Conversation>>): ListEntry[] {
  return [
    ...conversations.map((conversation): ListEntry => ({ kind: 'conversation', id: conversation.id, conversation })),
    ...discussions.map((discussion): ListEntry => ({ kind: 'discussion', id: discussion.id, discussion, requests: discussionRequests(discussion, held) }))
  ]
}

export function listSections(entries: readonly ListEntry[]): InboxSections<ListEntry> {
  return inboxSections(entries, (entry) => entry.kind === 'conversation'
    ? { status: conversationStatus(entry.conversation), pinned: entry.conversation.pinnedAt != null, at: entry.conversation.updatedAt }
    : { status: discussionStatus(entry.discussion, entry.requests.length), pinned: entry.discussion.pinnedAt !== null, at: Math.max(discussionTime(entry.discussion), ...entry.requests.map((request) => request.updatedAt)) })
}

// A named member's answer is said without the group itself changing.
export function discussionTime({ updatedAt, lastPost }: Pick<Discussion, 'updatedAt' | 'lastPost'>): number {
  return Math.max(updatedAt, lastPost?.createdAt ?? 0)
}

// How many of the waiting requests these rows stand for: a group's row stands for each member's.
export function requestsCovered(entries: readonly ListEntry[]): number {
  return entries.reduce((count, entry) => count + (entry.kind === 'conversation' ? 1 : entry.requests.length), 0)
}
