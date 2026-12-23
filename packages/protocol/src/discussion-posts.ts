import type { Discussion, DiscussionPost } from './discussion'

// How a client reads and writes a group chat's posts, the same on the desktop and the phone.

// Newer revisions replace older ones by id; the list stays in sequence order.
export function mergePosts(known: readonly DiscussionPost[], incoming: readonly DiscussionPost[]): DiscussionPost[] {
  const byId = new Map(known.map((post) => [post.id, post]))
  for (const post of incoming) {
    const held = byId.get(post.id)
    if (!held || held.updatedAt <= post.updatedAt) byId.set(post.id, post)
  }
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence)
}

// Names every member at once: each answers now, rather than all in the next round as an unnamed post does.
export const EVERYONE = '所有人'

// Chinese input methods type a full-width @, as long as the plain one.
function plainAt(text: string): string {
  return text.replaceAll('＠', '@')
}

// The names the composer's @ picks members by, longest first so a name that starts another wins.
export function mentionedMembers(text: string, members: readonly Pick<Discussion['members'][number], 'id' | 'name'>[]): string[] {
  let rest = plainAt(text)
  if (rest.includes(`@${EVERYONE}`) || /@everyone\b/i.test(rest)) return members.map((member) => member.id)
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length)
  const found = new Set<string>()
  for (const member of sorted) {
    const tag = `@${member.name}`
    if (rest.includes(tag)) {
      found.add(member.id)
      rest = rest.split(tag).join(' ')
    }
  }
  return members.filter((member) => found.has(member.id)).map((member) => member.id)
}

// The @ being typed at the caret: where it starts and what follows it, while that is one word. Chinese
// puts no space before it; after a letter or digit it is an address.
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = plainAt(text.slice(0, caret))
  const at = before.lastIndexOf('@')
  if (at < 0 || /[\w.+-]/.test(before[at - 1] ?? '')) return null
  const query = before.slice(at + 1)
  return /\s/.test(query) ? null : { start: at, query }
}

// What the @ list offers for a query: everyone first, then the members whose names hold it.
export function mentionChoices<M extends Pick<Discussion['members'][number], 'name'>>(members: readonly M[], query: string): Array<M | typeof EVERYONE> {
  const needle = query.toLowerCase()
  const choices: Array<M | typeof EVERYONE> = (EVERYONE.includes(needle) || 'everyone'.includes(needle)) ? [EVERYONE] : []
  return [...choices, ...members.filter((member) => member.name.toLowerCase().includes(needle))]
}
