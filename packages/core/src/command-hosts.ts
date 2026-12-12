// The outbound sites a shell command names, for the site gate above Antumi's own terminal. This is
// a small shell reader, not a sandbox: it handles quotes, pipes and `sh -c`, and the common fetch
// tools. A command it cannot read is reported as unknown, so the caller can ask the user rather
// than silently allow it. Agent shell tools outside Antumi, scripts and raw sockets are not seen.

export type CommandHosts = { hosts: string[]; unknown: boolean }

type Segment = { words: string[]; substitution: boolean }

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'mksh'])
const PREFIXES = new Set(['sudo', 'doas', 'env', 'command', 'exec', 'nohup', 'time', 'nice', 'ionice', 'stdbuf'])
const FETCH = new Set(['curl', 'wget', 'http', 'https', 'xh', 'nc', 'ncat', 'socat', 'ssh', 'scp', 'rsync', 'git'])

// Flags whose following word is a value. Boolean flags are left out, so a URL after `-sL` is read.
const CURL_VALUES = new Set([
  '-o', '--output', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-H', '--header',
  '-X', '--request', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar',
  '-u', '--user', '-x', '--proxy', '--proxy-user', '-F', '--form', '-T', '--upload-file', '--url',
  '--connect-timeout', '--max-time', '--retry', '--retry-delay', '-w', '--write-out', '-K', '--config',
  '--resolve', '--connect-to', '--interface', '--limit-rate', '--range', '-m'
])
const WGET_VALUES = new Set([
  '-O', '--output-document', '-P', '--directory-prefix', '-t', '--tries', '-T', '--timeout', '-U', '--user-agent',
  '--header', '--post-data', '--post-file', '--body-data', '--body-file', '--method', '--user', '--password',
  '--ca-certificate', '--certificate', '--private-key', '--load-cookies', '--save-cookies', '--limit-rate', '-e', '--execute'
])
const HTTP_VALUES = new Set(['-a', '--auth', '--auth-type', '-b', '--body', '-H', '--header', '--json', '--form', '-o', '--output', '--timeout', '--verify'])
const NC_VALUES = new Set(['-p', '-s', '-w', '-X', '-x', '-e', '-c', '-i', '-o', '-T', '-I', '-O', '-m', '-M', '-q'])
const SSH_VALUES = new Set(['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-W', '-b', '-c', '-E', '-e', '-I', '-m', '-O', '-Q', '-S', '-w'])
const PREFIX_VALUES: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-u', '-g', '-p', '-C', '-h', '-r', '-t', '-U']),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '--unset', '-S', '--split-string']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '-n', '-p', '-u']),
  time: new Set(['-f', '--format', '-o', '--output'])
}
const SCP_VALUES = new Set(['-P', '-i', '-F', '-J', '-o', '-S', '-c', '-l', '-X'])
const RSYNC_VALUES = new Set([
  '-e', '--rsh', '-f', '--filter', '--exclude', '--include', '--exclude-from', '--include-from',
  '--files-from', '--password-file', '--port', '--sockopts', '--timeout', '-T', '--temp-dir',
  '--partial-dir', '--backup-dir', '--compare-dest', '--copy-dest', '--link-dest'
])

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT'])

function executable(word: string): string {
  const name = word.replace(/\\/g, '/').split('/').at(-1) ?? word
  return name.replace(/\.exe$/i, '').toLowerCase()
}

// A rough shell lexer: words with quotes and backslashes taken off, commands split at pipes,
// `&&`, `;`, newlines and parentheses. Redirections end a command; their target is not one.
function segments(command: string): Segment[] {
  const result: Segment[] = []
  let words: string[] = []
  let word = ''
  let started = false
  let substitution = false
  let quote: '"' | "'" | null = null
  const endWord = () => {
    if (!started) return
    words.push(word)
    word = ''
    started = false
  }
  const endSegment = () => {
    endWord()
    if (words.length) result.push({ words, substitution })
    words = []
    substitution = false
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote === "'") {
      if (char === "'") quote = null
      else { word += char; started = true }
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = null
      else if (char === '\\') {
        const next = command[index + 1]
        if (next !== undefined) { word += next; started = true; index++ }
      } else { word += char; started = true }
      continue
    }
    if (char === '"' || char === "'") { quote = char; started = true; continue }
    if (char === '\\') {
      const next = command[index + 1]
      if (next !== undefined) { word += next; started = true; index++ }
      continue
    }
    if (char === '$' && command[index + 1] === '(') substitution = true
    if (char === '`') substitution = true
    if (char === ' ' || char === '\t') { endWord(); continue }
    if (char === '\n' || char === ';' || char === '|' || char === '&' || char === '(' || char === ')') {
      endSegment()
      while (char === '|' || char === '&') {
        if (command[index + 1] !== '|' && command[index + 1] !== '&') break
        index++
      }
      continue
    }
    if (char === '>' || char === '<') { endSegment(); continue }
    word += char
    started = true
  }
  endSegment()
  return result
}

function normalizeHost(value: string): string | null {
  let host = value.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host) return null
  // host:port, but not an IPv6 address (which has several colons and its own brackets).
  if (/^[^:]+:\d+$/.test(host)) host = host.slice(0, host.lastIndexOf(':'))
  if (!host || host.includes('/') || host.includes('\\') || host.includes('@')) return null
  if (host === 'localhost' || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return host
  if (host.includes(':') && /^[0-9a-f:]+$/i.test(host)) return host
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host) ? host : null
}

function hostOf(value: string): string | null {
  if (!value || value.startsWith('-')) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try { return normalizeHost(new URL(value).hostname) } catch { return null }
  }
  const scp = /^(?:[^@\s]+@)?(\[[^\]]+\]|[^:\s/]+):/.exec(value)
  if (scp) return normalizeHost(scp[1]!)
  const at = value.lastIndexOf('@')
  if (at >= 0) return normalizeHost(value.slice(at + 1))
  const slash = value.indexOf('/')
  if (slash > 0 && !value.includes(':')) return normalizeHost(value.slice(0, slash))
  return normalizeHost(value)
}

function values(args: readonly string[], skip: ReadonlySet<string>, visit: (value: string) => void, namedUrls: ReadonlySet<string> = new Set()): void {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--') continue
    const equals = arg.startsWith('--') && arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : null
    if (equals && skip.has(equals)) { if (namedUrls.has(equals)) visit(arg.slice(arg.indexOf('=') + 1)); continue }
    if (skip.has(arg)) {
      if (index + 1 < args.length) {
        const value = args[++index]!
        if (namedUrls.has(arg)) visit(value)
      }
      continue
    }
    if (!arg.startsWith('-')) visit(arg)
  }
}

function firstValue(args: readonly string[], skip: ReadonlySet<string>): string | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (skip.has(arg)) { index++; continue }
    if (!arg.startsWith('-')) return arg
  }
  return null
}

function gitHosts(args: readonly string[]): string[] {
  const sub = args.find((arg) => !arg.startsWith('-'))?.toLowerCase()
  if (!sub || !['clone', 'fetch', 'pull', 'push', 'ls-remote', 'submodule'].includes(sub)) return []
  const index = args.indexOf(sub)
  const remote = args.slice(index + 1).find((arg) => !arg.startsWith('-'))
  if (!remote) return []
  // A remote name such as origin is not a site; only a URL or git@host:path is.
  return /:\/\//.test(remote) || /@[^:]+:/.test(remote) ? [hostOf(remote)].filter((host): host is string => host !== null) : []
}

function commandHosts(words: readonly string[], segmentsInto: (command: string) => void): string[] {
  let index = 0
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index++
  while (index < words.length && PREFIXES.has(executable(words[index]!))) {
    const prefix = executable(words[index]!)
    index++
    const valuesFor = PREFIX_VALUES[prefix]
    while (index < words.length && (words[index]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!))) {
      if (valuesFor?.has(words[index]!)) index++
      index++
    }
  }
  if (index >= words.length) return []
  const tool = executable(words[index]!)
  const args = words.slice(index + 1)
  if (!FETCH.has(tool) && !SHELLS.has(tool) && tool !== 'cmd' && tool !== 'powershell' && tool !== 'pwsh') return []
  if (tool === 'cmd' && args[0]?.toLowerCase() === '/c' && args[1]) { segmentsInto(args.slice(1).join(' ')); return [] }
  if ((tool === 'powershell' || tool === 'pwsh') && args.some((arg) => ['-c', '-command', '/c'].includes(arg.toLowerCase()))) {
    const at = args.findIndex((arg) => ['-c', '-command', '/c'].includes(arg.toLowerCase()))
    if (args[at + 1]) segmentsInto(args.slice(at + 1).join(' '))
    return []
  }
  if (SHELLS.has(tool)) {
    const at = args.findIndex((arg) => arg === '-c' || /^-[a-z]*c[a-z]*$/.test(arg))
    if (at >= 0 && args[at + 1]) segmentsInto(args.slice(at + 1).join(' '))
    return []
  }
  const found: string[] = []
  const add = (value: string) => { const host = hostOf(value); if (host) found.push(host) }
  if (tool === 'curl') values(args, CURL_VALUES, add, new Set(['--url']))
  else if (tool === 'wget') values(args, WGET_VALUES, add)
  else if (tool === 'http' || tool === 'https' || tool === 'xh') {
    values(args, HTTP_VALUES, (value) => { if (!METHODS.has(value.toUpperCase())) add(value) })
  } else if (tool === 'nc' || tool === 'ncat') { const value = firstValue(args, NC_VALUES); if (value) add(value) }
  else if (tool === 'ssh') { const value = firstValue(args, SSH_VALUES); if (value) add(value) }
  else if (tool === 'socat') {
    for (const arg of args) {
      const match = /^(?:TCP|TCP4|TCP6|SSL|OPENSSL):([^:]+):/i.exec(arg)
      if (match) add(match[1]!)
    }
  } else if (tool === 'scp' || tool === 'rsync') {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!
      if (RSYNC_VALUES.has(arg) || SCP_VALUES.has(arg)) { index++; continue }
      if (arg.includes(':')) add(arg)
    }
  } else if (tool === 'git') found.push(...gitHosts(args))
  return found
}

export function hostsFromCommand(command: string): CommandHosts {
  const hosts = new Set<string>()
  let unknown = false
  const visit = (text: string, depth = 0) => {
    if (depth > 3) { unknown = true; return }
    for (const segment of segments(text)) {
      if (segment.substitution) unknown = true
      const tool = segment.words.map(executable).find((word) => FETCH.has(word) || SHELLS.has(word) || word === 'eval' || word === 'xargs' || word === 'cmd' || word === 'powershell' || word === 'pwsh')
      if (tool === 'eval' || tool === 'xargs') { unknown = true; continue }
      for (const host of commandHosts(segment.words, (nested) => visit(nested, depth + 1))) hosts.add(host)
      // A config file can name sites this reader never sees: ask rather than allow.
      if (segment.words.some((word) => word === '--config' || word === '-K')) unknown = true
    }
  }
  visit(command)
  return { hosts: [...hosts], unknown }
}
