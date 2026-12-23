import { z } from 'zod'
import { ExternalSession } from './session-import'

// Another app that runs agents in worktrees, found on core's machine. Its id is core's own and its
// name comes with it, so a client shows one it has never heard of.
export const Workbench = z.object({ id: z.string().min(1).max(40), name: z.string(), directory: z.string() })
export type Workbench = z.infer<typeof Workbench>

// The setup the user wrote there for new worktrees. variables: ones only that app sets, which the
// command would find empty here.
export const WorkbenchSetup = z.object({
  command: z.string(),
  variables: z.array(z.string()),
  problem: z.enum(['configured', 'too-long']).nullable()
})
export type WorkbenchSetup = z.infer<typeof WorkbenchSetup>

export const WorkbenchProject = z.object({
  path: z.string(),
  name: z.string(),
  // added: Antumi already offers it. missing: its folder is gone.
  status: z.enum(['new', 'added', 'missing']),
  setup: WorkbenchSetup.nullable(),
  // What agents ran in the project and its worktrees outside Antumi, whichever app started them.
  sessions: z.array(ExternalSession)
})
export type WorkbenchProject = z.infer<typeof WorkbenchProject>

// remote: projects it keeps on other machines, left out. unread: files of its that could not be read.
export const WorkbenchPreview = z.object({ projects: z.array(WorkbenchProject), remote: z.number(), unread: z.array(z.string()) })
export type WorkbenchPreview = z.infer<typeof WorkbenchPreview>

export const WorkbenchImportResult = z.object({
  projects: z.array(z.string()),
  setups: z.array(z.string()),
  // Setups that were asked for and not written, and why.
  failed: z.array(z.object({ path: z.string(), message: z.string() }))
})
export type WorkbenchImportResult = z.infer<typeof WorkbenchImportResult>
