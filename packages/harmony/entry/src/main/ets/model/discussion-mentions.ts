import type { DiscussionMember } from './discussion'

// Naming members in a group chat with @, as protocol's discussion-posts.ts: only those named answer.

// Names every member at once.
export const EVERYONE = '所有人'

// Chinese input methods type a full-width @, as long as the plain one.
function plainAt(text: string): string {
  return text.split('＠').join('@')
}

// The members a text names, longest name first so a name that starts another wins.
export function mentionedMembers(text: string, members: DiscussionMember[]): string[] {
  let rest = plainAt(text)
  if (rest.indexOf(`@${EVERYONE}`) >= 0 || /@everyone\b/i.test(rest)) return members.map((member: DiscussionMember) => member.id)
  const found = new Set<string>()
  const sorted = members.slice().sort((a: DiscussionMember, b: DiscussionMember) => b.name.length - a.name.length)
  for (const member of sorted) {
    const tag = `@${member.name}`
    if (rest.indexOf(tag) < 0) continue
    found.add(member.id)
    rest = rest.split(tag).join(' ')
  }
  return members.filter((member: DiscussionMember) => found.has(member.id)).map((member: DiscussionMember) => member.id)
}

export interface MentionQuery {
  start: number
  query: string
}

// The @ being typed at the caret and what follows it, while that is one word; after a letter or
// digit it is an address.
export function mentionQuery(text: string, caret: number): MentionQuery | null {
  if (caret < 0) return null
  const before = plainAt(text.slice(0, caret))
  const at = before.lastIndexOf('@')
  if (at < 0 || /[\w.+-]/.test(at > 0 ? before[at - 1] : '')) return null
  const query = before.slice(at + 1)
  return /\s/.test(query) ? null : { start: at, query: query }
}

export interface MentionChoices {
  everyone: boolean
  members: DiscussionMember[]
}

export function mentionChoices(members: DiscussionMember[], query: string): MentionChoices {
  const needle = query.toLowerCase()
  return {
    everyone: EVERYONE.indexOf(needle) >= 0 || 'everyone'.indexOf(needle) >= 0,
    members: members.filter((member: DiscussionMember) => member.name.toLowerCase().indexOf(needle) >= 0)
  }
}
