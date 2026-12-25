import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'
import path from 'node:path'
import { z } from 'zod'

const Path = z.string().trim().min(1).max(2000)
const Saved = z.object({
  paths: z.array(Path).catch([]),
  repos: z.array(z.object({ repoUrl: Path, path: Path })).catch([]),
  // FR-03/HC-02 (方案 A): the operator's pre-authorized root under which paths requested by a
  // paired node are derived, and an optional Git URL allowlist on top of it. Empty allowlist means
  // any validated URL may be cloned under the root.
  workRoot: Path.nullable().catch(null),
  allowedRepoUrls: z.array(Path).catch([])
}).catch({ paths: [], repos: [], workRoot: null, allowedRepoUrls: [] })
const MAX_DECLARED = 50

export type DeclaredRepo = { repoUrl: string; path: string }
export type WorkRootConfig = { workRoot: string | null; allowedRepoUrls: string[] }

export function samePeerProjectPath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

export function normalizeRepoUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\.git$/i, '')
}

function dedupe(paths: readonly string[]): string[] {
  const out: string[] = []
  for (const item of paths) {
    const trimmed = item.trim()
    if (!trimmed || out.some((existing) => samePeerProjectPath(existing, trimmed))) continue
    out.push(trimmed)
  }
  return out
}

function dedupeUrls(urls: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of urls) {
    const url = raw.trim()
    if (!url || out.some((existing) => normalizeRepoUrl(existing) === normalizeRepoUrl(url))) continue
    out.push(url)
  }
  return out
}

function dedupeRepos(repos: readonly DeclaredRepo[]): DeclaredRepo[] {
  const out: DeclaredRepo[] = []
  for (const item of repos) {
    const path = item.path.trim()
    const repoUrl = item.repoUrl.trim()
    if (!path || !repoUrl || out.some((existing) => samePeerProjectPath(existing.path, path))) continue
    out.push({ repoUrl, path })
  }
  return out
}

// FR-03/HC-02: the project paths this node declares to paired nodes via `projects.list`, so the
// initiator can choose a repository for a remote member instead of relying on auto-inference.
// Recently used projects are declared implicitly; the operator can also declare checkouts that no
// task or conversation has used on this node yet, or pre-authorize a root under which a paired
// node's Git URL + repo name is derived and cloned on demand. Only paths ever cross the peer
// channel — never URLs or credentials.
export class PeerProjectStore {
  private paths: string[] = []
  private repos: DeclaredRepo[] = []
  private root: string | null = null
  private allowed: string[] = []

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    const saved = Saved.parse(await readJsonIfExists(this.file).catch(() => null))
    this.root = saved.workRoot
    this.allowed = dedupeUrls(saved.allowedRepoUrls)
    this.repos = dedupeRepos(saved.repos)
    this.paths = dedupe(saved.paths.filter((item) => !this.repos.some((repo) => samePeerProjectPath(repo.path, item))))
      .slice(0, MAX_DECLARED - this.repos.length)
  }

  explicitPaths(): string[] {
    return dedupe([...this.paths, ...this.repos.map((repo) => repo.path)]).slice(0, MAX_DECLARED)
  }

  declared(recent: readonly string[]): string[] {
    return dedupe([...recent, ...this.explicitPaths()]).slice(0, MAX_DECLARED)
  }

  declaredRepos(): DeclaredRepo[] {
    return this.repos.map((repo) => ({ ...repo }))
  }

  repoFor(target: string): DeclaredRepo | undefined {
    return this.repos.find((repo) => samePeerProjectPath(repo.path, target))
  }

  workRootConfig(): WorkRootConfig {
    return { workRoot: this.root, allowedRepoUrls: [...this.allowed] }
  }

  urlAllowed(url: string): boolean {
    return this.allowed.length === 0 || this.allowed.some((item) => normalizeRepoUrl(item) === normalizeRepoUrl(url))
  }

  async setWorkRoot(workRoot: string | null, allowedRepoUrls: readonly string[]): Promise<WorkRootConfig> {
    this.root = workRoot
    this.allowed = dedupeUrls(allowedRepoUrls)
    await this.save()
    return this.workRootConfig()
  }

  async set(paths: readonly string[]): Promise<string[]> {
    this.paths = dedupe(paths)
    await this.save()
    return this.explicitPaths()
  }

  async addRepo(repo: DeclaredRepo): Promise<DeclaredRepo[]> {
    // A newer binding for the same working directory replaces the older one.
    this.repos = dedupeRepos([...this.repos.filter((existing) => !samePeerProjectPath(existing.path, repo.path)), repo])
    await this.save()
    return this.declaredRepos()
  }

  async removeRepo(target: string): Promise<DeclaredRepo[]> {
    this.repos = this.repos.filter((repo) => !samePeerProjectPath(repo.path, target))
    await this.save()
    return this.declaredRepos()
  }

  private async save(): Promise<void> {
    const repos = this.repos.slice(0, MAX_DECLARED)
    const overlapping = (item: string) => repos.some((repo) => samePeerProjectPath(repo.path, item))
    const paths = dedupe(this.paths.filter((item) => !overlapping(item))).slice(0, MAX_DECLARED - repos.length)
    this.repos = repos
    this.paths = paths
    await writePrivateJson(this.file, { paths, repos, workRoot: this.root, allowedRepoUrls: this.allowed })
  }
}
