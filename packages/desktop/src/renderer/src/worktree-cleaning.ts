import type { WorktreeBranchResult, WorktreeCleanResult } from '@antumi/protocol'

// How far a clean has got: the worktrees picked, the one going now, and how each one before it
// went (failures by their reason code).
export type CleanProgress = {
  total: number
  paths: ReadonlySet<string>
  current: string | null
  removed: ReadonlySet<string>
  failed: ReadonlyMap<string, string>
  branches?: ReadonlyMap<string, WorktreeBranchResult>
}

// Where a row stands in a clean under way: queued, going now, or gone (folding away).
export type RowCleaning = 'waiting' | 'current' | 'removed'

export function cleaningOf(progress: CleanProgress | undefined, path: string): RowCleaning | undefined {
  if (!progress || !progress.paths.has(path)) return undefined
  if (progress.removed.has(path)) return 'removed'
  if (progress.current === path) return 'current'
  return progress.failed.has(path) ? undefined : 'waiting'
}

// One at a time, so a page can show which one is going and drop each as it goes. Nothing is lost
// to it: git takes a repository's lock for each removal anyway.
export async function cleanOneByOne(
  paths: readonly string[],
  clean: (path: string) => Promise<WorktreeCleanResult[] | null>,
  onProgress?: (progress: CleanProgress) => void
): Promise<CleanProgress> {
  const picked = new Set(paths)
  const removed = new Set<string>()
  const failed = new Map<string, string>()
  const branches = new Map<string, WorktreeBranchResult>()
  const progress = (current: string | null): CleanProgress => ({ total: paths.length, paths: picked, current, removed: new Set(removed), failed: new Map(failed), ...(branches.size ? { branches: new Map(branches) } : {}) })
  for (const path of paths) {
    onProgress?.(progress(path))
    // No answer at all (core unreachable) is a failure too; perform has already said why.
    const result = (await clean(path))?.[0]
    if (result?.branch) branches.set(path, result.branch)
    if (result?.removed) removed.add(path)
    else failed.set(path, result?.reason ?? 'worktree-failed')
  }
  const done = progress(null)
  onProgress?.(done)
  return done
}
