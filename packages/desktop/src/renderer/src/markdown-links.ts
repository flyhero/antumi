import { isNetworkSharePath } from '../../shared/preview-path'
import { linkTarget } from './file-links'

type Node = {
  type: string
  value?: string
  url?: string
  children?: Node[]
  position?: { start: { offset?: number }; end: { offset?: number } }
  data?: { hProperties?: Record<string, unknown> }
}

const CJK = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]'
const CJK_START = new RegExp(`^${CJK}`, 'u')
const CJK_END = new RegExp(`${CJK}$`, 'u')

// A single path, with optional metadata such as artifact_kind or purpose on either side.
const METADATA = String.raw`(?!path=)[\w-]+="[^"\r\n]*"`
const FILE_CITATION = new RegExp(String.raw`:codex-file-citation\{[ \t]*(?:${METADATA}[ \t]+)*path="([^"\r\n]+)"(?:[ \t]+${METADATA})*[ \t]*\}`, 'g')

// Only split prose, leaving code examples and existing link labels untouched.
function citationLinks(node: Node, source: string): Node | Node[] {
  const text = node.value
  if (node.type !== 'text' || !text) return node
  const matches = [...text.matchAll(FILE_CITATION)]
  // The parsed text has lost what Markdown reads as an escape (C:\Users\.codex\a.md becomes C:\Users.codex\a.md);
  // the source is what Codex wrote.
  const { start: from, end: to } = node.position ?? {}
  const written = from?.offset === undefined || to?.offset === undefined ? [] : [...source.slice(from.offset, to.offset).matchAll(FILE_CITATION)]
  const paths = written.length === matches.length ? written : matches
  const parts: Node[] = []
  let start = 0
  for (const [index, match] of matches.entries()) {
    // Codex gives a filesystem path, so a literal % must survive URL decoding.
    const url = paths[index]![1]!.replaceAll('%', '%25')
    const target = linkTarget(url)
    if (target?.kind !== 'file' || isNetworkSharePath(target.path)) continue
    const name = target.path.split(/[\\/]/).at(-1)
    if (!name) continue
    if (match.index > start) parts.push({ type: 'text', value: text.slice(start, match.index) })
    parts.push({ type: 'link', url, children: [{ type: 'text', value: name }] })
    start = match.index + match[0].length
  }
  if (!start) return node
  if (start < text.length) parts.push({ type: 'text', value: text.slice(start) })
  return parts
}

function inlineParts(node: Node, source: string): Node[] {
  if (node.children?.some((child) => child.value?.includes(':codex-file-citation{'))) {
    node.children = node.children.flatMap((child) => citationLinks(child, source))
  }
  return (node.children ?? []).flatMap((child) =>
    ['strong', 'emphasis', 'delete'].includes(child.type) ? inlineParts(child, source) : [child])
}

// A web link's classes, given the text just before and after it: room is made only against CJK.
export function webLinkClasses(before: string | null, after: string | null): string[] {
  const classes = ['chat-web-link']
  if (before !== null && CJK_END.test(before)) classes.push('chat-link-space-before')
  if (after !== null && CJK_START.test(after)) classes.push('chat-link-space-after')
  return classes
}

function markLine(parts: Node[], standalone: boolean): void {
  const visible = parts.filter((part) => part.type !== 'text' || part.value?.trim())
  for (const [index, part] of parts.entries()) {
    if (part.type !== 'link' || !part.url || !/^https?:\/\//i.test(part.url)) continue
    const previous = parts[index - 1]
    const next = parts[index + 1]
    const classes = webLinkClasses(previous?.type === 'text' ? previous.value ?? '' : null, next?.type === 'text' ? next.value ?? '' : null)
    if (standalone && visible.length === 1) classes.push('chat-link-standalone')
    part.data = { ...part.data, hProperties: { ...part.data?.hProperties, className: classes } }
  }
}

// Mark presentation only: copied text and the Markdown source keep their original spacing.
export function remarkChatLinks() {
  const walk = (node: Node, file?: { value?: unknown }): void => {
    const source = typeof file?.value === 'string' ? file.value : ''
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      let line: Node[] = []
      for (const part of inlineParts(node, source)) {
        if (part.type === 'break') { markLine(line, node.type === 'paragraph'); line = [] }
        else line.push(part)
      }
      markLine(line, node.type === 'paragraph')
      return
    }
    for (const child of node.children ?? []) walk(child, file)
  }
  return walk
}
