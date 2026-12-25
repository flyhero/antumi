import { isLocalHost } from './browser'

export type GitRemote = { name: string; url: string }

// The ports a scheme uses unless told otherwise; no other scheme names a repository on a server.
const DEFAULT_PORTS = new Map([
  ['ssh', '22'], ['git+ssh', '22'], ['ssh+git', '22'], ['git', '9418'],
  ['http', '80'], ['https', '443'], ['ftp', '21'], ['ftps', '990']
])
const WITH_SCHEME = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)\/(.*)$/i
// git@host:path, as git reads it: a colon before any slash. One letter before it is a Windows drive,
// and two colons a transport helper (ext::…).
const SCP_LIKE = /^((?:[^/:]*@)?(?:\[[^\]/]+\]|[^/:[\]]{2,})):(?!:)(.+)$/
const AUTHORITY = /^(?:.*@)?(\[[^\]]+\]|[^\s:@[\]]+)(?::(\d*))?$/

// The remote that says which repository a project is. origin before upstream: checkouts are one
// project to their owner when they push to the same place, and a fork is not its upstream.
export function identifyingRemote(remotes: readonly GitRemote[]): GitRemote | undefined {
  return remotes.find(({ name }) => name === 'origin') ?? remotes.find(({ name }) => name === 'upstream')
    ?? remotes.reduce<GitRemote | undefined>((first, remote) => first && first.name <= remote.name ? first : remote, undefined)
}

// Which repository a project is, the same on every machine it is checked out on. Clients only
// compare it. undefined for a project with no remote, or whose identifying one only means something
// on its own machine: another remote would then name a repository this is not.
export function projectKey(remotes: readonly GitRemote[]): string | undefined {
  const remote = identifyingRemote(remotes)
  return remote && remoteKey(remote.url)
}

function remoteKey(remote: string): string | undefined {
  const url = remote.trim()
  const [, scheme = 'ssh', authority, rest] = WITH_SCHEME.exec(url) ?? scpLike(url) ?? []
  const defaultPort = DEFAULT_PORTS.get(scheme.toLowerCase())
  const [, host, port] = AUTHORITY.exec(authority ?? '') ?? []
  if (!defaultPort || !host || !rest || isLocalHost(host)) return undefined
  // Past the host, these are a login written wrong (a password with a slash in it) or a token in a
  // query. Better no key than one that carries it.
  if (/[@?#]/.test(rest)) return undefined
  const path = rest.replace(/\/{2,}/g, '/').replace(/^\/|\/$/g, '').replace(/\.git$/, '').replace(/\/$/, '')
  if (!path) return undefined
  return `${host.toLowerCase()}${port && port !== defaultPort ? `:${port}` : ''}/${path}`
}

function scpLike(url: string): [string, undefined, string | undefined, string | undefined] | null {
  const match = url.includes('://') ? null : SCP_LIKE.exec(url)
  return match && [url, undefined, match[1], match[2]]
}
