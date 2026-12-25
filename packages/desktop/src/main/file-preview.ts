import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import { decodePreviewRequestPath, PREVIEW_MAX_BYTES, PREVIEW_TYPES, previewHtml, previewPolicy } from '@antumi/protocol'
import { PREVIEW_SCHEME, previewHost, previewOrigin } from '../shared/file-preview'
import type { Hosts } from './host-calls'

const notFound = (): Response => new Response('not found', { status: 404 })

// origin: all the page may load its own files from.
export function previewResponse(real: string, body: Buffer, origin: string): Response {
  const type = PREVIEW_TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream'
  const content = type.startsWith('text/html') ? previewHtml(body.toString('utf8')) : body
  return new Response(content, { headers: { 'content-type': type, 'content-security-policy': previewPolicy(origin), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })
}

// Files shown in the chat's preview frames and images, each read from the host its URL names; one the
// app is not on has none.
export async function servePreview(request: Request, hosts: Hosts, platform: NodeJS.Platform = process.platform): Promise<Response> {
  const host = await hosts.settled(previewHost(request.url))
  if (!host) return notFound()
  const origin = previewOrigin(host)
  // The path's own checks are written for a URL that names no host.
  const { pathname } = new URL(request.url)
  const pathUrl = `${PREVIEW_SCHEME}://file${pathname}`
  const named = decodePreviewRequestPath(pathUrl, false)
  if (!named) return notFound()
  // A file of a backend this machine has no path to is read through its way there.
  const remote = hosts.sessions.files(host)
  if (remote) {
    const found = await remote.read(named, PREVIEW_MAX_BYTES)
    return found.kind === 'file' ? previewResponse(found.real, found.bytes, origin) : notFound()
  }
  // A Windows path comes as /C:/x (see urlPath in the renderer).
  const spelled = decodePreviewRequestPath(pathUrl, platform === 'win32')
  if (!spelled) return notFound()
  // A file of a backend in WSL is read where this machine reaches it.
  const path = hosts.sessions.fromBackendPath(host, spelled)
  if (!path || !isAbsolute(path)) return notFound()
  try {
    // The path as it really is: a link may not lead the frame somewhere else under a page's name.
    const real = await realpath(path)
    const info = await stat(real)
    if (!info.isFile() || info.size > PREVIEW_MAX_BYTES) return notFound()
    return previewResponse(real, await readFile(real), origin)
  } catch {
    return notFound()
  }
}
