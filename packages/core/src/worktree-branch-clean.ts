import { execFile } from 'node:child_process'
import path from 'node:path'
import type { PullRequestLink, TaskRepo, WorktreeBranchResult } from '@antumi/protocol'
import { git, gitOrNull } from './git-changes'

type Proof = { ref: string; oid: string; base: string; baseRef?: string }
type BranchCheck = Proof | WorktreeBranchResult

export async function proveWorktreeBranch(
  dir: string,
  branch: string,
  start: TaskRepo['start'],
  startRef: TaskRepo['startRef'],
  links: readonly PullRequestLink[]
): Promise<BranchCheck> {
  const ref = `refs/heads/${branch}`
  const keep = (reason: NonNullable<WorktreeBranchResult['reason']>, base?: string): WorktreeBranchResult =>
    ({ name: branch, deleted: false, reason, base })
  if (!await gitOrNull(dir, ['check-ref-format', '--normalize', ref]).then((name) => name === ref)) return keep('branch-changed')
  const head = await gitOrNull(dir, ['symbolic-ref', '-q', 'HEAD'])
  const oid = await gitOrNull(dir, ['rev-parse', '--verify', 'HEAD'])
  if (head !== ref || !oid || await gitOrNull(dir, ['symbolic-ref', '-q', ref])) return keep('branch-changed')
  const matching = links.filter((link) => link.headBranch === branch)
  // The host can prove squash merges; tree equivalence and the list's default branch cannot.
  const merged = matching.find((link) => link.status?.state === 'merged' && link.status.headSha === oid && link.status.base)
  if (merged?.status) return { ref, oid, base: merged.status.base }
  if (matching.length) return keep('not-merged', matching[0]?.status?.base || matching[0]?.base)
  if (!start?.ref || start.ref === 'HEAD') return keep('no-base')
  const possible = startRef && /^refs\/(heads|remotes)\//.test(startRef) &&
    startRef.replace(/^refs\/(heads|remotes)\//, '') === start.ref
    ? [startRef] : [`refs/heads/${start.ref}`, `refs/remotes/${start.ref}`]
  const bases = (await Promise.all(possible.map(async (candidate) =>
    candidate !== ref && await gitOrNull(dir, ['show-ref', '--verify', '--hash', candidate]) ? candidate : null
  ))).filter((candidate) => candidate !== null)
  const baseRef = bases.length === 1 ? bases[0] : null
  if (!baseRef) return keep('no-base', start.ref)
  if (!await contains(dir, oid, baseRef)) return keep('not-merged', start.ref)
  return { ref, oid, base: start.ref, baseRef }
}

async function contains(dir: string, oid: string, base: string): Promise<boolean> {
  return git(dir, ['--no-replace-objects', 'merge-base', '--is-ancestor', oid, base]).then(() => true, () => false)
}

export async function deleteProvenWorktreeBranch(
  repo: string,
  branch: string,
  proof: Proof,
  retain: () => 'archived' | 'task-dependency' | 'branch-changed' | null
): Promise<WorktreeBranchResult> {
  const keep = (reason: NonNullable<WorktreeBranchResult['reason']>): WorktreeBranchResult =>
    ({ name: branch, deleted: false, reason, base: proof.base })
  const first = retain()
  if (first) return keep(first)
  const baseOid = proof.baseRef ? await gitOrNull(repo, ['show-ref', '--verify', '--hash', proof.baseRef]) : null
  if (proof.baseRef && (!baseOid || !await contains(repo, proof.oid, baseOid))) return keep('not-merged')
  const checkedOut = await gitOrNull(repo, ['worktree', 'list', '--porcelain', '-z'])
  if (!checkedOut) return keep('branch-check-failed')
  const fields = checkedOut.split('\0')
  const branchField = `branch ${proof.ref}`
  // A checkout on a case-insensitive filesystem is grounds to keep the ref even if casing differs.
  if (fields.some((field) => field.toLowerCase() === branchField.toLowerCase())) return keep('checked-out')
  const latest = retain()
  if (latest) return keep(latest)
  // If ancestry proved the merge, pin the base in the same ref transaction as deletion.
  const deleted = proof.baseRef && baseOid
    ? await deleteWithBase(repo, proof.ref, proof.oid, proof.baseRef, baseOid)
    : await git(repo, ['update-ref', '--no-deref', '-d', proof.ref, proof.oid]).then(() => true, () => false)
  if (!deleted) return keep('branch-changed')
  return { name: branch, deleted: true, reason: null, base: proof.base }
}

function deleteWithBase(repo: string, ref: string, oid: string, base: string, baseOid: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = execFile('git', ['-C', repo, 'update-ref', '--stdin', '-z'], { windowsHide: true },
      (error) => resolve(error === null))
    child.stdin?.on('error', () => resolve(false))
    child.stdin?.end(`verify ${base}\0${baseOid}\0option no-deref\0delete ${ref}\0${oid}\0`)
  })
}

export function sameWorktreePath(a: string, b: string): boolean {
  return path.relative(a, b) === ''
}
