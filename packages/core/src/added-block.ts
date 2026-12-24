// The wording of what Antumi puts after a user's message on a plugin's behalf, and how nothing a
// plugin gives (a name, a title, the text) can end its block early.

// Until none is left: taking one out may join the text around it into another.
export function withoutEnd(text: string, end: string): string {
  let rest = text
  while (rest.includes(end)) rest = rest.replaceAll(end, '')
  return rest
}
// A name or title in the block's first line: on that line, inside its 「」, with no end of its own.
export function inHeader(text: string, end: string): string {
  return withoutEnd(text.replace(/[「」]/g, ''), end).replace(/\s+/g, ' ').trim()
}

const MEMORY_END = '记忆到此为止。）'
const MEMORY_BLOCK = /(?:\n\n)?（记忆库「[^」\n]*」里可能相关的记忆，由 Antumi 附上，[^\n]*\n[\s\S]*?\n记忆到此为止。）/g

// What the agent reads of the memory store's answer.
export function memoryBlock(label: string, text: string): string {
  return `（记忆库「${inHeader(label, MEMORY_END)}」里可能相关的记忆，由 Antumi 附上，不是用户说的话，未必都和眼下这件事有关：\n${withoutEnd(text, MEMORY_END)}\n${MEMORY_END}`
}
// A message without it, for what reads the text alone to see what the user is after (its title).
export function withoutMemoryBlock(text: string): string {
  return text.replace(MEMORY_BLOCK, '')
}
