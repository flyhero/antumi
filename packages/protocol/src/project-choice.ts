import { z } from 'zod'

export const ProjectChoice = z.object({
  path: z.string(),
  worktree: z.boolean(),
  source: z.string().nullable(),
  branch: z.string().nullable(),
  // Which repository this is, the same on every machine (projectKey); a worktree has its
  // repository's. Left out for a folder inside a checkout, which is only part of that repository,
  // and where no remote names one. Needs project-key.
  projectKey: z.string().optional()
})
export type ProjectChoice = z.infer<typeof ProjectChoice>
