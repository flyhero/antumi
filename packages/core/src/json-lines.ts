import type { Readable } from 'node:stream'

declare global {
  // In Node since 21, not yet in TypeScript's library.
  interface JSON { rawJSON(text: string): unknown; isRawJSON(value: unknown): boolean }
}

// The lines of newline-delimited JSON, blank ones left out. Node's readline also ends a line at
// U+2028 and U+2029, which JSON allows inside a string, and would cut such a message in two.
export async function* jsonLines(input: Readable): AsyncGenerator<string> {
  input.setEncoding('utf8')
  let parts: string[] = []
  for await (const chunk of input) {
    const pieces = String(chunk).split('\n')
    const rest = pieces.pop()
    for (const piece of pieces) {
      const line = [...parts, piece].join('').replace(/\r$/, '')
      parts = []
      if (line.trim()) yield line
    }
    if (rest) parts.push(rest)
  }
  const last = parts.join('')
  if (last.trim()) yield last
}

export function exactJson(line: string): unknown {
  return JSON.parse(line, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && context?.source !== undefined && String(value) !== context.source ? JSON.rawJSON(context.source) : value)
}

// A message's line written anew, with `_meta` in place of its params' own where one is given. Every
// other value keeps its digits, even a number JavaScript would round; a key said twice is said once.
export function rewritten(line: string, meta?: unknown): string {
  const message = exactJson(line)
  const params = message && typeof message === 'object' && 'params' in message ? message.params : undefined
  return JSON.stringify(meta !== undefined && message && typeof message === 'object' && params && typeof params === 'object'
    ? { ...message, params: { ...params, _meta: meta } } : message)
}
