import { z } from 'zod'
import { ATTACHMENT_CHUNK_BYTES } from './attachments'
import { isPreviewTool, previewRequest, type ChatItem, type PreviewFile } from './chat'

// What a page an agent shows may be made of, wherever it is shown: by extension, how it is served.
export const PREVIEW_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf'
}

// The largest file one is read from, by Electron main and by the web gateway.
export const PREVIEW_MAX_BYTES = 32 * 1024 * 1024

// The page may style itself and run its own scripts, but reach nothing else: no network, no other
// frames, no forms, no parent. Its frame is sandboxed and has no origin of its own, so `source` names
// where its files come from, not 'self'.
export const previewPolicy = (source: string): string => [
  "default-src 'none'", `style-src ${source} 'unsafe-inline'`, `img-src ${source} data: blob:`, `font-src ${source} data:`,
  `script-src ${source} 'unsafe-inline'`, `media-src ${source} data: blob:`, "connect-src 'none'", "frame-src 'none'",
  "base-uri 'none'", "form-action 'none'"
].join('; ')

const OUTSIDE = 'visualization-outside-workspace'

type PreviewCall = Pick<Extract<ChatItem, { kind: 'tool' }>, 'name' | 'title' | 'input' | 'output' | 'status'>

// A call that failed because the file is outside the conversation's folders still has something to
// show once the user allows it.
export const previewRefused = (call: Pick<PreviewCall, 'status' | 'output'>): boolean =>
  call.status === 'denied' || (call.status === 'failed' && !call.output?.includes(OUTSIDE))

// The pages and SVGs a call shows, which a phone opens one at a time. Its pictures are not among
// them: the chat carries those as images. None before the call is done, as the file may not be there.
export function previewPages(call: PreviewCall): PreviewFile[] {
  if (!isPreviewTool(call.name) || call.status === 'running' || previewRefused(call)) return []
  const request = previewRequest(call.input, call.title)
  const [only] = request.files
  const files = request.files.length === 1 && only ? [{ ...only, title: request.title ?? only.title }] : request.files
  const seen = new Set<string>()
  return files.filter(({ path }) => {
    if (!/\.(?:html?|svg)$/i.test(path) || seen.has(path)) return false
    seen.add(path)
    return true
  })
}

// As sent to a phone, with the files it uses inside it.
export const MAX_MOBILE_PREVIEW_BYTES = 10 * 1024 * 1024

export const MobilePreviewRef = z.object({
  conversationId: z.string().uuid(),
  stageId: z.string().min(1).max(200),
  itemId: z.string().min(1).max(1000),
  path: z.string().min(1).max(32_768)
})
export type MobilePreviewRef = z.infer<typeof MobilePreviewRef>

// `omitted`: how many files the page names that are not in it (on the network, missing, outside the
// conversation's folders, or past the size limit).
export const MobilePreview = z.object({
  id: z.string().uuid(),
  size: z.number().int().positive().max(MAX_MOBILE_PREVIEW_BYTES),
  omitted: z.number().int().nonnegative()
})
export type MobilePreview = z.infer<typeof MobilePreview>

export const MobilePreviewChunk = z.object({
  id: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  length: z.number().int().min(1).max(ATTACHMENT_CHUNK_BYTES)
})
