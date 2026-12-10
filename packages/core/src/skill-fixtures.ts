import type { ChatReference } from '@antumi/protocol'

// A menu pick in a test draft. The wire reference spans exactly the visible word.
export function skillPick(text: string, word: string): ChatReference {
  const start = text.indexOf(word)
  if (start < 0) throw new Error('missing skill pick ' + word)
  return { start, end: start + word.length, target: { kind: 'skill', name: word.slice(1) } }
}
