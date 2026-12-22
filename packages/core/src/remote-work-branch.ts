import { execFileAsync } from './hidden-exec'
import { Rejection } from './rejection'

// The branch exchange of cross-host work (docs/PRD 跨主机智能体团队, FR-05, HC-01): the executor
// commits to its own branch from the current HEAD and never pushes; the initiator fetches that
// branch once into a temporary remote-tracking ref, so no worktree, HEAD, index or merge is touched
// before the leader explicitly merges.

const GIT_TIMEOUT_MS = 15_000
const git = async (dir: string, args: readonly string[]): Promise<string> =>
  (await execFileAsync('git', ['--no-optional-locks', '-C', dir, ...args], { timeout: GIT_TIMEOUT_MS })).stdout.trim()

// A branch name derived only from ids, so no repository name or user text ever rides in a ref.
export function remoteWorkBranch(squadRunId: string, workId: string): string {
  return `antumi/${squadRunId.slice(0, 8)}-${workId.slice(0, 8)}`
}

export function isRemoteWorkBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && /^antumi\/[0-9a-f]{1,8}-[0-9a-f]{1,8}$/i.test(branch)
}

// Creates the work's branch from the current HEAD on the executor's own checkout (FR-05). A branch
// already checked out is returned as is, so a reconnect or replay never makes a second one.
export async function createRemoteWorkBranch(dir: string, branch: string): Promise<string> {
  if (!isRemoteWorkBranch(branch)) throw new Rejection('project-dirty', '远端工作分支名不合法')
  const current = await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => null)
  if (current === branch) return branch
  try {
    await git(dir, ['checkout', '-b', branch])
  } catch {
    throw new Rejection('project-dirty', '远端仓库无法创建工作分支，请先清理工作区')
  }
  return branch
}
