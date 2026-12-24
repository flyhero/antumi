import { access, stat } from 'node:fs/promises'
import path from 'node:path'
import type { UsageEvent } from '@antumi/protocol'
import { within } from './delegation-scope'
import { checkoutKey } from './git-repository'
import { projectGroupPaths } from './git-workspaces'

export type ProjectLookup = {
  // Where conversations without a project work: a folder in it is nobody's project.
  sessionsDir: string | null
  // The folder each conversation's agent session was started on.
  sessions: Map<string, string>
  // The projects the user has picked, which name the repository of a worktree that is gone.
  known: string[]
}

// Where a task being planned keeps its checkouts, inside its own worktrees folder.
const PLANNING = '.planning'

const exists = (file: string) => access(file).then(() => true, () => false)

// The nearest folder still there, and the first one below it that is not.
async function standing(folder: string): Promise<{ at: string; gone: string | null }> {
  let at = folder, gone: string | null = null
  while (!await exists(at)) {
    const parent = path.dirname(at)
    if (parent === at) break
    gone = at
    at = parent
  }
  return { at, gone }
}

// A folder that is gone from outside any repository: the topmost part that went is taken for the
// project, except for a worktree laid out as worktrees/<id>/<repository>, which goes to the one
// known project of that name, or shares a row with the others of its repository.
function lostProject(folder: string, gone: string, known: readonly string[]): string {
  const parts = folder.split(path.sep)
  const index = parts.lastIndexOf('worktrees')
  const name = index > 0 ? parts.slice(index + 2).find((part) => part !== PLANNING) : undefined
  const holder = parts.slice(0, index).join(path.sep)
  if (!name || (holder !== gone && within(gone, holder))) return gone
  const named = known.filter((project) => path.basename(project) === name)
  return named.length === 1 && named[0] ? named[0] : [holder, 'worktrees', name].join(path.sep)
}

// The project each event belongs to: the repository its folder is in, a worktree counting as its
// main checkout, else its conversation's project, else the folder itself. `folders` holds the
// repositories found before; `found` is what this adds to it.
export async function usageProjects(events: readonly UsageEvent[], lookup: ProjectLookup, folders: ReadonlyMap<string, string>): Promise<{ project: (event: UsageEvent) => string | null; found: Map<string, string> }> {
  const own = (folder: string) => lookup.sessionsDir !== null && within(lookup.sessionsDir, folder)
  const wanted = new Set<string>()
  for (const event of events) {
    const conversation = event.session === null ? undefined : lookup.sessions.get(event.session)
    for (const folder of [event.cwd, conversation]) if (folder && !own(folder) && !folders.has(folder)) wanted.add(folder)
  }
  const roots = new Map<string, Promise<string | null>>()
  const rootOf = (at: string) => {
    const asked = roots.get(at) ?? checkoutKey(at)
    roots.set(at, asked)
    return asked
  }
  const placed = await Promise.all([...wanted].filter((folder) => path.isAbsolute(folder)).map(async (folder) => {
    const { at, gone } = await standing(folder)
    return { folder, gone, root: await rootOf(at) }
  }))
  // Only a linked worktree needs git to say where its repository is.
  const checkouts = [...new Set(placed.flatMap(({ root }) => root ?? []))]
  const linked = await Promise.all(checkouts.map((root) => stat(path.join(root, '.git')).then((entry) => entry.isFile(), () => false)))
  const mains = await projectGroupPaths(checkouts.filter((_, index) => linked[index]))
  const found = new Map<string, string>()
  const lost = new Map<string, string>()
  for (const { folder, gone, root } of placed) {
    if (root !== null) found.set(folder, mains.get(root) ?? root)
    else if (gone !== null) lost.set(folder, lostProject(folder, gone, lookup.known))
  }
  const repositoryOf = (folder: string) => folders.get(folder) ?? found.get(folder)
  const projectOf = (cwd: string | null, session: string | null) => {
    const folder = cwd && !own(cwd) ? cwd : null
    const inside = folder ? repositoryOf(folder) : undefined
    if (inside !== undefined) return inside
    const conversation = session === null ? undefined : lookup.sessions.get(session)
    const from = conversation && !own(conversation) ? conversation : folder
    return from === null ? null : repositoryOf(from) ?? lost.get(from) ?? from
  }
  // A few hundred pairs stand behind hundreds of thousands of events.
  const known = new Map<string, string | null>()
  return {
    found,
    project: ({ cwd, session }) => {
      const key = JSON.stringify([cwd, session])
      const seen = known.get(key)
      if (seen !== undefined) return seen
      const project = projectOf(cwd, session)
      known.set(key, project)
      return project
    }
  }
}
