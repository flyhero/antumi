import { splitFrontmatter } from './markdown-frontmatter'

// A code block tagged skill is a SKILL.md waiting to be learned: this reads the name it gives itself, and
// compares it with the skill already learned under that name as the patch a diff viewer already renders.

export type SkillPreview = { name: string | null; description: string | null }

const CONTEXT = 3
// Past this many lines a comparison is a table wider than the card, so the whole text stands replaced.
const MAX_DIFF_LINES = 2000

// The same normalization core does before it reads a skill, so a name the library would accept is a name this
// card shows: a BOM, the line endings a chat pasted in, and the whitespace around the text are not part of it.
function normalized(text: string): string {
  return text.replace(/^\uFEFF+/, '').replace(/\r+\n|\r/g, '\n').trim()
}

export function parseSkillPreview(text: string): SkillPreview {
  const { fields } = splitFrontmatter(normalized(text))
  return { name: field(fields, 'name'), description: field(fields, 'description') }
}

// An unquoted scalar is the text core reads for it: `name: 42` gives core the name 42 too, so a number or a
// boolean written here is a name there. A list, a mapping or an empty value is no name at all.
function field(fields: Record<string, unknown>, key: string): string | null {
  const value = fields[key]
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null
  return String(value).trim() || null
}

type Marked = { kind: 'context' | 'del' | 'add'; text: string }

const MARK = { context: ' ', del: '-', add: '+' } as const

// A line of a text and a cell of the table below, read through these two: the comparison walks one step past
// the end of both, and a step past the end is an empty line and a zero.
const line = (lines: readonly string[], at: number): string => lines[at] ?? ''
const cell = (table: ArrayLike<number>, at: number): number => table[at] ?? 0

// The two texts as the same lines, asked before either walk runs.
function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((text, at) => text === b[at])
}

// The two texts as one list of lines, each marked kept, removed or added: the shortest list the longest
// common subsequence of the two allows.
function compared(a: readonly string[], b: readonly string[]): Marked[] {
  const width = b.length + 1
  const alike = new Int32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      alike[i * width + j] = line(a, i) === line(b, j)
        ? cell(alike, (i + 1) * width + j + 1) + 1
        : Math.max(cell(alike, (i + 1) * width + j), cell(alike, i * width + j + 1))
    }
  }
  const marks: Marked[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const left = line(a, i)
    const right = line(b, j)
    if (left === right) {
      marks.push({ kind: 'context', text: left })
      i++
      j++
    } else if (cell(alike, (i + 1) * width + j) >= cell(alike, i * width + j + 1)) {
      marks.push({ kind: 'del', text: left })
      i++
    } else {
      marks.push({ kind: 'add', text: right })
      j++
    }
  }
  return [...marks, ...a.slice(i).map((text) => ({ kind: 'del' as const, text })), ...b.slice(j).map((text) => ({ kind: 'add' as const, text }))]
}

// What a comparison this large shows instead: everything gone, everything new.
function replaced(a: readonly string[], b: readonly string[]): Marked[] {
  return [...a.map((text) => ({ kind: 'del' as const, text })), ...b.map((text) => ({ kind: 'add' as const, text }))]
}

// Which lines a comparison shows: a changed line, and up to CONTEXT lines on either side.
function shown(marks: readonly Marked[]): boolean[] {
  const kept = marks.map((mark) => mark.kind !== 'context')
  marks.forEach((mark, index) => {
    if (mark.kind === 'context') return
    for (let step = -CONTEXT; step <= CONTEXT; step++) {
      const at = index + step
      if (marks[at]?.kind === 'context') kept[at] = true
    }
  })
  return kept
}

// The comparison as hunks: the lines it shows, in order, each sitting at its own line on either side. Two
// changes with too many lines between them do not share one hunk, the way two changes far apart do not share
// one hunk in a patch from git.
function hunks(marks: readonly Marked[], kept: readonly boolean[]): Hunk[] {
  const parts: Hunk[] = []
  let part: Hunk | null = null
  // A side with no lines at all is numbered from 0, the way git numbers a file it empties.
  let oldAt = marks.some((mark) => mark.kind !== 'add') ? 1 : 0
  let newAt = marks.some((mark) => mark.kind !== 'del') ? 1 : 0
  marks.forEach((mark, index) => {
    const at = { old: oldAt, new: newAt }
    if (mark.kind !== 'add') oldAt++
    if (mark.kind !== 'del') newAt++
    // A line the comparison leaves out ends the hunk before it: what follows sits too far from what came before
    // to be read as one change.
    if (!kept[index]) {
      part = null
      return
    }
    if (!part) {
      part = { old: at.old, new: at.new, rows: [] }
      parts.push(part)
    }
    part.rows.push(MARK[mark.kind] + mark.text)
  })
  return parts
}

// The change as a patch, read by the same rows a diff from git is: what it removes, what it adds, and where.
// Nothing changed is no patch at all, not a patch with a header and no lines in it.
export function unifiedSkillDiff(oldText: string, newText: string): string {
  const a = linesOf(oldText)
  const b = linesOf(newText)
  // Two texts of the same lines have nothing to compare, and a text past the limit against itself would read as
  // everything gone and everything new, so the two lists are compared before either walk runs.
  const marks = same(a, b) ? [] : a.length + b.length > MAX_DIFF_LINES ? replaced(a, b) : compared(a, b)
  const parts = hunks(marks, shown(marks))
  if (parts.length === 0) return ''
  return ['--- a/SKILL.md', '+++ b/SKILL.md', ...parts.map(numbered)].join('\n')
}

type Hunk = { old: number; new: number; rows: string[] }

// One hunk as its numbers and its rows: a count is the lines it shows on that side, context and change alike.
// Git leaves a count of one out, and writes 0 for a side it empties.
function numbered(part: Hunk): string {
  const before = part.rows.filter((row) => !row.startsWith('+')).length
  const after = part.rows.filter((row) => !row.startsWith('-')).length
  return `@@ -${range(part.old, before)} +${range(part.new, after)} @@\n${part.rows.join('\n')}`
}

function range(at: number, count: number): string {
  return count === 1 ? `${at}` : `${at},${count}`
}

// The lines a text is made of. A last newline ends the line before it rather than opening an empty one, so a
// text and the same text with its last newline removed are the same lines.
function linesOf(text: string): string[] {
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}