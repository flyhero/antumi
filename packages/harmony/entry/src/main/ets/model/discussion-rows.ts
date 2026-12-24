import { folderName } from './conversation'
import type { Conversation } from './conversation'
import { RECENT_LIMIT, conversationStatus } from './conversation-rows'
import type { Discussion, DiscussionMember } from './discussion'
import { discussionRequests, discussionStatus } from './discussion-progress'

// Group chats among the conversations of the list, as the Android app's discussion-rows.ts: one row
// stands for the group, in place of its members' own conversations, and joins the sections as they do.

export interface ListEntry {
  id: string
  // One of the two; the other is null.
  conversation: Conversation | null
  discussion: Discussion | null
  // The group's members' conversations that wait on the user.
  requests: Conversation[]
}

export interface ListSections {
  waiting: ListEntry[]
  running: ListEntry[]
  recent: ListEntry[]
}

// Whether a conversation is a member's of a group chat the phone knows, whose row stands for it. An
// older computer tells of no group, and its members are listed themselves while they wait.
export function inKnownGroup(conversation: Conversation, discussions: Map<string, Discussion>): boolean {
  return conversation.discussionId !== null && discussions.has(conversation.discussionId)
}

// The group chat a member's conversation belongs to, read from the groups: a tapped push then opens
// the group before, or without, the conversation itself.
export function groupOfMember(discussions: Iterable<Discussion>, conversationId: string): Discussion | null {
  for (const discussion of discussions) {
    if (discussion.members.concat(discussion.formerMembers).some((member: DiscussionMember) => member.conversationId === conversationId)) return discussion
  }
  return null
}

export function listedDiscussions(discussions: Iterable<Discussion>): Discussion[] {
  const out: Discussion[] = []
  for (const discussion of discussions) {
    if (discussion.archivedAt === null) out.push(discussion)
  }
  return out
}

// Narrowed as conversations are: to the group's first project (null for all), and by title, topic
// or project.
export function filterDiscussions(discussions: Discussion[], project: string | null, query: string): Discussion[] {
  const needle = query.trim().toLocaleLowerCase()
  return discussions.filter((discussion: Discussion) => {
    if (project !== null && discussion.projectPaths[0] !== project) return false
    if (needle.length === 0) return true
    return [discussion.title, discussion.topic].concat(discussion.projectPaths.map(folderName))
      .some((value: string) => value.toLocaleLowerCase().indexOf(needle) >= 0)
  })
}

export function listEntries(conversations: Conversation[], discussions: Discussion[], held: Map<string, Conversation>): ListEntry[] {
  return conversations.map((conversation: Conversation): ListEntry => ({ id: conversation.id, conversation: conversation, discussion: null, requests: [] }))
    .concat(discussions.map((discussion: Discussion): ListEntry => (
      { id: discussion.id, conversation: null, discussion: discussion, requests: discussionRequests(discussion, held) }
    )))
}

// A named member's answer is said without the group itself changing.
export function discussionTime(discussion: Discussion): number {
  return Math.max(discussion.updatedAt, discussion.lastPost !== null ? discussion.lastPost.createdAt : 0)
}

export function entryStatus(entry: ListEntry): string {
  if (entry.discussion !== null) return discussionStatus(entry.discussion, entry.requests.length)
  return entry.conversation !== null ? conversationStatus(entry.conversation) : 'idle'
}

export function entryTime(entry: ListEntry): number {
  let at = entry.conversation !== null ? entry.conversation.updatedAt : 0
  if (entry.discussion !== null) at = discussionTime(entry.discussion)
  for (const request of entry.requests) at = Math.max(at, request.updatedAt)
  return at
}

// When the work under way began, for a live timer; null when the computer does not say.
export function entryStart(entry: ListEntry): number | null {
  if (entryStatus(entry) !== 'running') return null
  if (entry.discussion !== null) return entry.discussion.workingSince
  return entry.conversation !== null ? entry.conversation.turnStartedAt : null
}

// Inbox order, as conversationSections: what waits on the user, what is at work, then the rest.
export function listSections(entries: ListEntry[]): ListSections {
  const sections: ListSections = { waiting: [], running: [], recent: [] }
  for (const entry of entries.slice().sort((a: ListEntry, b: ListEntry) => entryTime(b) - entryTime(a))) {
    const status = entryStatus(entry)
    if (status === 'waiting') sections.waiting.push(entry)
    else if (status === 'running') sections.running.push(entry)
    else if (sections.recent.length < RECENT_LIMIT) sections.recent.push(entry)
  }
  return sections
}

// How many of the waiting requests these rows stand for: a group's row stands for each member's.
export function requestsCovered(entries: ListEntry[]): number {
  let count = 0
  for (const entry of entries) count += entry.conversation !== null ? 1 : entry.requests.length
  return count
}
