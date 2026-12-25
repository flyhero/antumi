// The scalars of SKILL.md's frontmatter, read the same way everywhere a skill's text is read, so a name a
// library takes is the name a card shows. `key: value`, quoted or bare, or a `|` / `>` block: enough for name
// and description, and a list or a nested map is left out, so a stranger file surfaces as a problem rather
// than a parse error.

// A BOM and the line endings a chat carried in are not part of what was written.
export function normalizedLineEndings(text: string): string {
  return text.replace(/^\uFEFF+/, '').replace(/\r+\n|\r/g, '\n')
}

// Where the `---` block a text opens with ends, and where the text after it begins.
export function frontmatterFences(text: string): { start: number; end: number; body: number } | null {
  const opening = /^(?:[^\S\n]*\n)*---[ \t]*\n/.exec(text)
  if (!opening) return null
  const closing = /(?<=\n)(?:---|\.\.\.)[ \t]*(?=\n|$)/g
  closing.lastIndex = opening[0].length
  const end = closing.exec(text)
  return end && { start: opening[0].length, end: end.index, body: closing.lastIndex }
}

export function parseSkillFrontmatter(text: string): Record<string, string> | null {
  const normalized = normalizedLineEndings(text)
  const fences = frontmatterFences(normalized)
  if (!fences) return null
  const lines = normalized.slice(fences.start, fences.end).split('\n')
  const fields: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(lines[i] ?? '')
    if (!match) continue
    const key = match[1] ?? ''
    const value = (match[2] ?? '').trim()
    const block = /^([|>])[+-]?$/.exec(value)
    if (block) {
      const kept: string[] = []
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1] ?? '') || (lines[i + 1] ?? '').trim() === '')) kept.push((lines[++i] ?? '').trim())
      fields[key] = (block[1] === '|' ? kept.join('\n') : kept.join(' ')).trim()
    } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      fields[key] = value.slice(1, -1)
    } else {
      fields[key] = value
    }
  }
  return fields
}