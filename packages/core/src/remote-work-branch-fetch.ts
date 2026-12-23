import path from 'node:path'
import { execFileAsync } from './hidden-exec'
import { PEER_SSH_OPTIONS, validSshDestination } from './peer-ssh'
import { isRemoteWorkBranch } from './remote-work-branch'
import { Rejection } from './rejection'

// The initiator's one-shot, read-only branch fetch (docs/PRD 跨主机智能体团队, FR-05, HC-01): from
// the executor's declared project at the paired ssh target into a temporary remote-tracking ref.
// No worktree, no working-tree change, no HEAD change, no merge, no push, no automatic retry.

export type RemoteBranchFetchFields = {
  peerTarget: string
  remoteRepoPath: string
  branch: string
  peerId: string
  workId: string
  localRepoPath: string
}

export type GitRunner = (file: string, args: readonly string[], options: { timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>

export function remoteBranchRef(peerId: string, workId: string): string {
  return `refs/remotes/antumi-peers/${peerId}/${workId}`
}

// Each clone has its own absolute path (D2), so the initiator matches its local checkout by the
// project's directory name. Only an unambiguous match is fetched; anything else is left to the
// leader to handle by hand, never a guess.
export function resolveLocalRepo(remoteRepoPath: string, localProjects: readonly string[]): string | null {
  const name = path.basename(remoteRepoPath)
  const matches = localProjects.filter((project) => path.basename(project) === name)
  return matches.length === 1 ? matches[0]! : null
}

function safePath(value: string): boolean {
  return value.length > 0 && value.length <= 2000 && !value.startsWith('-') && !/[\x00-\x1f\x7f]/.test(value)
}

// Builds the fixed git fetch command. Every argument comes from the pairing, the declared project
// list or the reported branch; nothing is shell-interpolated and no arbitrary command is possible.
export function remoteBranchFetchArgs(fields: RemoteBranchFetchFields): { args: string[]; env: NodeJS.ProcessEnv } {
  if (!validSshDestination(fields.peerTarget)) throw new Rejection('branch-fetch-failed', '无法取回远端分支')
  if (!safePath(fields.remoteRepoPath) || !safePath(fields.localRepoPath)) throw new Rejection('branch-fetch-failed', '无法取回远端分支')
  if (!isRemoteWorkBranch(fields.branch)) throw new Rejection('branch-fetch-failed', '无法取回远端分支')
  if (!/^[0-9a-f-]{1,64}$/i.test(fields.peerId) || !/^[0-9a-f-]{1,64}$/i.test(fields.workId)) throw new Rejection('branch-fetch-failed', '无法取回远端分支')
  const ref = remoteBranchRef(fields.peerId, fields.workId)
  const ssh = ['ssh', ...PEER_SSH_OPTIONS.flatMap((option) => ['-o', option])].join(' ')
  return {
    args: [
      '-C', fields.localRepoPath,
      'fetch', '--no-tags', '--quiet',
      `${fields.peerTarget}:${fields.remoteRepoPath}`,
      `${fields.branch}:${ref}`
    ],
    env: { ...process.env, GIT_SSH_COMMAND: ssh }
  }
}

// One attempt, never repeated automatically. A failure never changes the work's state or the
// initiator's checkout; the message carries the reason without the executor's path.
export async function fetchRemoteWorkBranch(
  fields: RemoteBranchFetchFields,
  run: GitRunner = execFileAsync
): Promise<string> {
  const { args, env } = remoteBranchFetchArgs(fields)
  try {
    await run('git', args, { timeout: 30_000, env })
    return remoteBranchRef(fields.peerId, fields.workId)
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    // Git may normalize the remote path (slashes, trailing slash, ./) before quoting it in an
    // error; replace every plausible spelling, longest first, so none of it leaks to the client.
    const forward = path.posix.normalize(fields.remoteRepoPath.replace(/\\/g, '/'))
    const native = path.normalize(fields.remoteRepoPath)
    const variants = new Set([
      fields.remoteRepoPath,
      forward,
      forward.replace(/\/+$/, ''),
      native,
      `${fields.peerTarget}:${fields.remoteRepoPath}`,
      `${fields.peerTarget}:${forward}`,
      `${fields.peerTarget}:${forward.replace(/\/+$/, '')}`,
      `${fields.peerTarget}:${native}`
    ])
    let safe = raw
    for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
      if (variant.length > 1) safe = safe.split(variant).join('<remote-repo>')
    }
    throw new Rejection('branch-fetch-failed', '无法从远端取回分支，请人工导出补丁或经共享 Git 远端交换', safe)
  }
}
