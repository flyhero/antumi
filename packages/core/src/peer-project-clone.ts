import { existsSync } from 'node:fs'
import { mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { execFileAsync } from './hidden-exec'
import { samePeerProjectPath, type DeclaredRepo } from './peer-projects'
import { Rejection } from './rejection'

const CLONE_TIMEOUT_MS = 120_000
// file:// is allowed for local mirrors; bare filesystem paths are not, so a relative or option-like
// string can never be mistaken for a remote repository.
const SCHEMES = new Set(['https', 'http', 'ssh', 'git', 'file'])

// FR-03/HC-02: a Git-backed declaration lets the operator give a URL and a local working directory
// instead of cloning by hand. Only the directory path crosses the peer channel; the URL and any
// credentials stay on this node. Nothing is ever run through a shell and no git option is accepted
// from the input (the `--` stops option parsing on the URL).
export function validateRepoUrl(raw: string): string {
  const url = raw.trim()
  if (!url || url.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(url) || url.startsWith('-')) {
    throw new Rejection('invalid-repo-url', 'Git 仓库地址无效')
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)
  if (scheme) {
    const proto = scheme[1]?.toLowerCase() ?? ''
    const rest = url.slice(scheme[0].length)
    const authority = rest.split('/')[0] ?? ''
    const at = authority.indexOf('@')
    // HTTPS/HTTP URLs must not carry credentials; ssh://git@host is fine, user:pass@ never is.
    const hasCredentials = at >= 0 && ((proto === 'http' || proto === 'https') || authority.slice(0, at).includes(':'))
    if (!SCHEMES.has(proto) || !rest || rest.startsWith('-') || hasCredentials) {
      throw new Rejection('invalid-repo-url', 'Git 仓库地址无效')
    }
    // file:// may omit the host (file:///C:/repo); remote schemes require one.
    const hostOk = proto === 'file' ? /^\/{1,3}[^/?#]/.test(rest) : /^[^/?#]+/.test(rest)
    if (!hostOk) throw new Rejection('invalid-repo-url', 'Git 仓库地址无效')
    return url
  }
  // SCP-like git@host:org/repo.git; reject local absolute paths and Windows drive letters.
  if (path.isAbsolute(url) || /^[a-zA-Z]:[\\/]/.test(url) || url.startsWith('\\\\') || !/^[a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+)?:[^\s-]/.test(url)) {
    throw new Rejection('invalid-repo-url', 'Git 仓库地址无效')
  }
  return url
}

function assertOutsideHome(resolved: string, home: string, reason: string): void {
  const root = path.resolve(home)
  const insideHome = process.platform === 'win32'
    ? resolved.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep.toLowerCase()}`)
    : resolved.startsWith(`${root}${path.sep}`)
  if (samePeerProjectPath(resolved, root) || insideHome || path.dirname(resolved) === resolved) {
    throw new Rejection('invalid-work-dir', reason)
  }
}

export function validateWorkDir(raw: string, home: string): string {
  const dir = raw.trim()
  if (!dir || dir.length > 2000 || !path.isAbsolute(dir) || /[\u0000-\u001f\u007f]/.test(dir)) {
    throw new Rejection('invalid-work-dir', '工作目录须为本机绝对路径')
  }
  const resolved = path.resolve(dir)
  assertOutsideHome(resolved, home, '工作目录不能是系统根目录或 Antumi 数据目录')
  return resolved
}

// FR-03/HC-02 (方案 A): the operator authorizes one root once, and a paired node only names a
// relative repo name under it. Never accept an absolute path, a drive letter, a traversal segment
// or Windows-reserved characters from across the wire.
export function validateWorkRoot(raw: string, home: string): string {
  const dir = raw.trim()
  if (!dir || dir.length > 2000 || !path.isAbsolute(dir) || /[\u0000-\u001f\u007f]/.test(dir)) {
    throw new Rejection('invalid-work-dir', '跨机工作目录根须为本机绝对路径')
  }
  const resolved = path.resolve(dir)
  assertOutsideHome(resolved, home, '跨机工作目录根不能是系统根目录或 Antumi 数据目录')
  return resolved
}

export function validateRepoDir(raw: string | undefined | null, repoUrl: string): string {
  const requested = raw?.trim()
  let segments: string[]
  if (requested) {
    if (requested.length > 200 || path.isAbsolute(requested) || /^[a-zA-Z]:|^\\\\|[\u0000-\u001f\u007f<>:"|?*]/.test(requested)) {
      throw new Rejection('invalid-repo-dir', '仓库名无效')
    }
    segments = requested.replaceAll('\\', '/').split('/')
    if (segments.length > 4 || segments.some((segment) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(segment))) {
      throw new Rejection('invalid-repo-dir', '仓库名无效')
    }
  } else {
    // Derive from the URL's last path segment when the initiator leaves the name blank.
    const tail = repoUrl.includes('://') ? repoUrl.split('://', 2)[1] ?? '' : repoUrl.split(':', 2)[1] ?? ''
    const last = (tail.split(/[?#]/, 1)[0] ?? '').replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? ''
    const name = last.replace(/\.git$/i, '').replace(/[^A-Za-z0-9._-]/g, '')
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)) throw new Rejection('invalid-repo-dir', '无法从 Git 地址推断仓库名')
    segments = [name]
  }
  return segments.join('/')
}

export function deriveWorkPath(root: string, repoDir: string): string {
  const base = path.resolve(root)
  const target = path.resolve(base, ...repoDir.split('/'))
  const relative = path.relative(base, target)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Rejection('invalid-repo-dir', '仓库路径超出授权的跨机工作目录根')
  }
  return target
}

function sanitizeError(error: unknown, url: string): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replaceAll(url, '<repo>').replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1<credentials>@').slice(0, 300)
}

// A .git of its own: this is a checkout, not merely a subdirectory of some parent repo.
export function peerRepoReady(dir: string): boolean {
  return existsSync(dir) && existsSync(path.join(dir, '.git'))
}

export async function cloneGitRepo(url: string, dir: string): Promise<void> {
  await execFileAsync('git', ['clone', '--', url, dir], { timeout: CLONE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 })
}

export async function ensurePeerRepoReady(repo: DeclaredRepo, home: string): Promise<'ready' | 'cloned'> {
  const url = validateRepoUrl(repo.repoUrl)
  const dir = validateWorkDir(repo.path, home)
  if (existsSync(dir)) {
    if (peerRepoReady(dir)) return 'ready'
    if ((await readdir(dir)).length > 0) throw new Rejection('project-not-git', '工作目录非空且不是 Git 仓库')
  } else {
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      throw new Rejection('invalid-work-dir', `无法创建工作目录：${sanitizeError(error, url)}`)
    }
  }
  try {
    await cloneGitRepo(url, dir)
  } catch (error) {
    throw new Rejection('repo-clone-failed', `拉取 Git 仓库失败：${sanitizeError(error, url)}`)
  }
  return 'cloned'
}
