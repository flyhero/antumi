import { identifyingRemote, projectKey, type GitRemote } from '@antumi/protocol'
import { git } from './git-changes'
import { sshHostname } from './github-remote'

// Nothing reports a remote changed in a terminal, so what was read is only believed for a while.
// One short git call per repository is cheap enough to repeat this often, and only when asked; much
// longer and a project just given its remote would look like it had none.
const KEY_LIFETIME_MS = 10 * 60_000

// An ssh remote's host with no dot in it: a name only this machine's ~/.ssh/config explains. Not a
// Windows drive (one letter), nor another scheme.
const SSH_ALIAS = /^(?:((?:ssh|git\+ssh|ssh\+git):\/\/(?:[^/]*@)?)([^\s/:@.[\]]+)(?=[:/])|((?:[^/:]*@)?)([^\s/:@.[\]]{2,})(?=:(?!:|\/\/)))/i

// projectKey is missing from a reading that found no remote to name the repository by.
export type KeyReading = { projectKey?: string; keyReadAt?: number }

// Which repository each checkout is, read from its remotes.
export class ProjectKeys {
  // By repository, so its worktrees and its main checkout never go by different readings.
  private readonly latest = new Map<string, KeyReading>()
  private readonly reading = new Map<string, Promise<KeyReading | undefined>>()
  // An alias ssh said nothing of is asked about again once a key read with it would be.
  private readonly hosts = new Map<string, { host: Promise<string | null>; askedAt: number; failed: boolean }>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly resolveSsh: (alias: string) => Promise<string | null> = sshHostname
  ) {}

  current({ keyReadAt }: KeyReading): boolean {
    if (keyReadAt === undefined) return false
    const age = this.now() - keyReadAt
    return age >= 0 && age < KEY_LIFETIME_MS
  }

  // `stored` is what an earlier run of core read, good for as long as if this one had.
  async of(repository: string, stored: KeyReading = {}): Promise<KeyReading> {
    const known = this.latest.get(repository) ?? stored
    return this.current(known) ? known : this.read(repository, repository, stored)
  }

  // Reads it now, from any checkout of the repository. One git cannot read keeps the key it had, and
  // is read again on the next ask.
  async read(repository: string, checkout: string, stored: KeyReading = {}): Promise<KeyReading> {
    let reading = this.reading.get(repository)
    if (!reading) {
      reading = this.inspect(checkout).finally(() => this.reading.delete(repository))
      this.reading.set(repository, reading)
    }
    const found = await reading
    if (found) this.latest.set(repository, found)
    return found ?? this.latest.get(repository) ?? stored
  }

  private async inspect(checkout: string): Promise<KeyReading | undefined> {
    const keyReadAt = this.now()
    const remotes = await configuredRemotes(checkout)
    if (!remotes) return undefined
    const remote = identifyingRemote(remotes)
    const key = remote && projectKey([{ ...remote, url: await this.withRealHost(remote.url, keyReadAt) }])
    return key ? { projectKey: key, keyReadAt } : { keyReadAt }
  }

  private async withRealHost(url: string, readAt: number): Promise<string> {
    const text = url.trim()
    const match = SSH_ALIAS.exec(text)
    const before = match?.[1] ?? match?.[3] ?? ''
    const alias = match?.[2] ?? match?.[4]
    if (!match || !alias) return text
    const host = await this.realHost(alias, readAt)
    return host ? `${before}${host.includes(':') ? `[${host}]` : host}${text.slice(match[0].length)}` : text
  }

  private realHost(alias: string, askedAt: number): Promise<string | null> {
    const known = this.hosts.get(alias)
    if (known && (!known.failed || this.current({ keyReadAt: known.askedAt }))) return known.host
    const asked = {
      host: this.resolveSsh(alias).then((host) => {
        asked.failed = host === null
        return host
      }),
      askedAt,
      failed: false
    }
    this.hosts.set(alias, asked)
    return asked.host
  }
}

// The addresses as configured, before `url.<base>.insteadOf` points this machine at a mirror.
// undefined when git could not say; it exits with 1 for a repository with no remote.
async function configuredRemotes(checkout: string): Promise<GitRemote[] | undefined> {
  try {
    const output = await git(checkout, ['config', '-z', '--get-regexp', '^remote\\..*\\.url$'])
    return output.split('\0').flatMap((entry) => {
      const [, name, url] = /^remote\.(.*)\.url\n(.*)$/s.exec(entry) ?? []
      return name && url ? [{ name, url }] : []
    })
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 1 ? [] : undefined
  }
}
