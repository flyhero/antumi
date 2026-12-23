import { isRecord, parseJson } from '../link/json'
import type { JsonRecord, JsonValue } from '../link/json'
import type { ToolCall } from './chat'
import { antumiToolName } from './chat-text'

// The pages and SVGs a show_preview call showed, which the chat offers to open: protocol's
// previewPages (preview-page.ts) and previewRequest (chat.ts), without zod.

export interface PreviewFile {
  path: string
  title: string | null
}

// A page to open, as the chat's card hands it to the preview page.
export class PreviewRoute {
  conversationId: string
  stageId: string
  itemId: string
  path: string
  title: string

  constructor(conversationId: string, stageId: string, itemId: string, path: string, title: string) {
    this.conversationId = conversationId
    this.stageId = stageId
    this.itemId = itemId
    this.path = path
    this.title = title
  }
}

const FILES_MAX = 24
const TITLE_MAX = 200
const LAYOUTS = ['compare', 'tabs', 'grid']
// The user may still allow a file outside the conversation's folders, on the computer.
const OUTSIDE = 'visualization-outside-workspace'

interface PreviewInput {
  title: string | null
  files: PreviewFile[]
}

// '' where there is none; null where core would refuse what is there.
function titleIn(value: JsonValue | undefined): string | null {
  if (value === undefined) return ''
  if (typeof value !== 'string') return null
  const title = value.trim()
  return title.length > TITLE_MAX ? null : title
}

function pathIn(value: JsonValue | undefined): string | null {
  if (typeof value !== 'string') return null
  const path = value.trim()
  return path.length > 0 ? path : null
}

function named(title: string): string | null {
  return title.length > 0 ? title : null
}

// null where any of it is not as the tool takes it: core then goes by the call's title alone, and
// opens nothing else.
function inputOf(raw: JsonRecord, fallback: string): PreviewInput | null {
  const title = titleIn(raw['title'])
  const path = raw['path'] === undefined ? fallback : pathIn(raw['path'])
  const layout = raw['layout']
  if (title === null || path === null) return null
  if (layout !== undefined && (typeof layout !== 'string' || LAYOUTS.indexOf(layout) < 0)) return null
  const listed = raw['files']
  if (listed === undefined) return { title: named(title), files: [{ path: path, title: null }] }
  if (!Array.isArray(listed) || listed.length === 0 || listed.length > FILES_MAX) return null
  const files: PreviewFile[] = []
  for (const each of listed) {
    if (!isRecord(each)) return null
    const filePath = pathIn(each['path'])
    const fileTitle = titleIn(each['title'])
    if (filePath === null || fileTitle === null) return null
    files.push({ path: filePath, title: named(fileTitle) })
  }
  return { title: named(title), files: files }
}

function shows(tool: ToolCall): boolean {
  if (antumiToolName(tool.name) !== 'show_preview') return false
  if (tool.status === 'running' || tool.status === 'denied') return false
  return tool.status !== 'failed' || (tool.output !== null && tool.output.indexOf(OUTSIDE) >= 0)
}

export function previewPages(tool: ToolCall): PreviewFile[] {
  if (!shows(tool)) return []
  const raw = tool.input !== null && tool.input.length > 0 ? parseJson(tool.input) : undefined
  const input: PreviewInput = (isRecord(raw) ? inputOf(raw, tool.title) : null) ?? { title: null, files: [{ path: tool.title, title: null }] }
  const single = input.files.length === 1
  const pages: PreviewFile[] = []
  for (const file of input.files) {
    if (!/\.(?:html?|svg)$/i.test(file.path) || pages.some((page: PreviewFile) => page.path === file.path)) continue
    pages.push({ path: file.path, title: single ? input.title ?? file.title : file.title })
  }
  return pages
}

export function isSvg(path: string): boolean {
  return /\.svg$/i.test(path)
}

// The computer may be a Windows one.
export function previewFileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

// Whether the preview's web view may go to `url`: the document the app hands it, once, and that
// document's own frame, which holds the agent's page. Anything else is the page trying to leave.
export function previewMayLoad(url: string, mainFrame: boolean, opened: boolean): boolean {
  if (mainFrame) return !opened && url.startsWith('data:')
  return url === 'about:srcdoc' || url === 'about:blank'
}
