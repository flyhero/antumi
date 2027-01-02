import { decodePreviewRequestPath, isNetworkSharePath, isWindowsPath, urlPath } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { previewOrigin } from '../../shared/file-preview'

export { urlPath }

// Which inline code in a reply names a file, and where that file may be.

// What agents write file names with; a name with another extension, or none, is likely not a file
// (module.exports, v1.2.3, origin/main).
const EXTENSIONS = new Set([
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'json', 'jsonc', 'md', 'mdx', 'py', 'go', 'rs', 'java', 'kt', 'kts',
  'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rb', 'php', 'css', 'scss', 'less', 'html', 'vue', 'svelte',
  'yml', 'yaml', 'toml', 'ini', 'sh', 'bash', 'zsh', 'sql', 'xml', 'gradle', 'txt', 'lock', 'proto',
  'graphql', 'dart', 'lua', 'ex', 'exs', 'env', 'properties', 'conf',
  'docx', 'doc', 'xlsx', 'xls', 'xlsm', 'pptx', 'ppt', 'pdf', 'csv'
])

// `fallbacks`: whole paths to try, in order, when `path` leads nowhere.
export type FileReference = { path: string; line: number | null; fallbacks?: readonly string[] }

export function fileReference(text: string): FileReference | null {
  const written = text.trim()
  // A folder is written with its closing slash, and counts only by its whole path.
  const folder = /[\\/]$/.test(written)
  const match = /^((?:[a-zA-Z]:[\\/]|[\\/]{2}|(?:~|\.{1,2})?[\\/]?)?(?:[\p{L}\p{N}_.@+ -]+[\\/])*[\p{L}\p{N}_.@+ -]+)(?::(\d+)(?::\d+)?)?$/u.exec(folder ? written.slice(0, -1) : written)
  const path = match?.[1]
  if (!path) return null
  if (folder) return isWholePath(path) && !match[2] ? { path, line: null } : null
  const extension = path.includes('.') ? path.split('.').at(-1)?.toLowerCase() : undefined
  // An absolute path names a file whatever it ends in.
  if (!(extension && EXTENSIONS.has(extension)) && !isAbsolutePath(path)) return null
  return { path, line: match[2] ? Number(match[2]) : null }
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || isWindowsPath(path)
}

// Leads to the same place whatever folder it is read from.
function isWholePath(path: string): boolean {
  return isAbsolutePath(path) || /^~[\\/]/.test(path)
}

// Joins a relative path onto a folder, resolving . and .. as a shell would, in the folder's style.
function joined(root: string, relative: string): string {
  const windows = isWindowsPath(root)
  const separator = windows ? /[\\/]/ : '/'
  const parts = root.split(separator)
  for (const part of relative.split(separator)) {
    if (part === '..') parts.pop()
    else if (part !== '.' && part !== '') parts.push(part)
  }
  return parts.join(windows ? '\\' : '/') || '/'
}

// Where a named file may be: as written when absolute or under home, else under each of the
// conversation's folders, the primary one first.
export function fileCandidates(path: string, roots: readonly string[]): string[] {
  if (isWholePath(path) || path === '~') return [path]
  return [...new Set(roots.map((root) => joined(root, path)))]
}

// Enough for any reply, and a bound on the lookups one click makes.
const MAX_REPLY_FOLDERS = 8

// The folders a reply names by their whole path, itself or as where a file it names is: a file it
// lists by name alone is likely in one of them.
export function replyFolders(text: string): string[] {
  const folders = new Set<string>()
  for (const [, code, href] of text.matchAll(/`([^`\n]+)`|\]\(<?([^)>\n]+)>?\)/g)) {
    const target = href === undefined ? null : linkTarget(href)
    const path = code !== undefined ? fileReference(code)?.path : target?.kind === 'file' ? target.path : undefined
    if (!path || !isWholePath(path)) continue
    const extension = /\.([^.\\/]+)$/.exec(path)?.[1]?.toLowerCase()
    const file = extension !== undefined && (EXTENSIONS.has(extension) || IMAGE_EXTENSIONS.has(extension))
    const folder = path.replace(file ? /[\\/][^\\/]*$/ : /[\\/]+$/, '')
    if (folder) folders.add(folder)
  }
  return [...folders].slice(0, MAX_REPLY_FOLDERS)
}

// What a link in a reply leads to: a page for the browser, a file on this machine, or a note in
// Obsidian, the one app whose scheme a reply may open (the user's own knowledge base). Anything
// else (mailto:, an anchor, another app's scheme) is none of these.
export type LinkTarget = { kind: 'web'; href: string } | { kind: 'app'; href: string } | ({ kind: 'file' } & FileReference)

const NON_FILE_SCHEMES = new Set([
  'javascript', 'vbscript', 'data', 'blob', 'about', 'mailto', 'tel', 'sms', 'ftp', 'ftps', 'ws', 'wss', 'http', 'https', 'chrome', 'edge', 'view-source'
])

export function linkTarget(href: string): LinkTarget | null {
  if (/[\u0000-\u001f\u007f]/.test(href)) return null
  if (/^https?:\/\//i.test(href)) return { kind: 'web', href }
  if (/^obsidian:/i.test(href)) return { kind: 'app', href }
  let path = href
  if (/^file:\/\//i.test(href)) {
    try {
      const url = new URL(href)
      path = (url.host ? `//${url.host}${url.pathname}` : url.pathname) + url.hash
      if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1)
    } catch {
      return null
    }
  } else {
    const scheme = /^([a-z][a-z\d+.-]*):/i.exec(href)?.[1]?.toLowerCase()
    if (
      href.startsWith('#') ||
      (scheme && !/^[a-z]:(?:[\\/]|%5c)/i.test(href) && (NON_FILE_SCHEMES.has(scheme) || !/^[a-z][a-z\d+.-]*:\d+(?::\d+)?$/i.test(href)))
    ) {
      // A scheme, unless it is a drive letter or a non-protocol filename with a line number (a.ts:12, Dockerfile:12).
      return null
    }
  }
  try {
    path = decodeURIComponent(path)
  } catch {
    // A stray % is part of the name.
  }
  // Agents point at a line as file.ts:12 or as GitHub does, file.ts#L12.
  const line = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(path)
  if (line) path = path.slice(0, line.index)
  return path ? { kind: 'file', path, line: line ? Number(line[1] ?? line[2]) : null } : null
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico'])

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(path.split('.').at(-1)?.toLowerCase() ?? '')
}

export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path)
}

export function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdown|mkd)$/i.test(path)
}

// Where a picture on a host's disk is shown from: main's protocol, or the web gateway in a browser. The
// host is the one whose reply or file names the picture, never one the text gave: a path that is not absolute must not run on into the host's name.
export function previewUrl(host: HostKey, path: string): string {
  const encoded = urlPath(path)
  const web = typeof window === 'undefined' ? undefined : window.antumi?.web
  return web?.fileUrl(encoded) ?? `${previewOrigin(host)}${encoded.startsWith('/') ? '' : '/'}${encoded}`
}

// Verifies the image path both before and after preview URL normalization and decoding, which main does
// to the path alike for every host.
export function isSafePreviewImagePath(path: string): boolean {
  if (!isImagePath(path) || isNetworkSharePath(path)) return false
  const url = `antumi-preview://file${urlPath(path)}`
  return decodePreviewRequestPath(url, false) !== null && decodePreviewRequestPath(url, true) !== null
}
