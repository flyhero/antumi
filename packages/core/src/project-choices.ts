import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectChoice } from '@antumi/protocol'
import { checkoutKey } from './git-repository'
import { gitWorkspaces } from './git-workspaces'
import type { KeyReading, ProjectKeys } from './project-keys'

// A choice as it is cached: with when its key was read.
export type KnownChoice = ProjectChoice & KeyReading

const plainProject = (projectPath: string): ProjectChoice => ({ path: projectPath, worktree: false, source: null, branch: null })

// Save each identity as it is known: a slow copy must not hold back the source cache.
// Without `keys` no remote is read: each choice keeps the key it was known by.
export async function describeProjects(paths: readonly string[], onChoice?: (choice: KnownChoice) => void, previous: readonly KnownChoice[] = [], keys?: ProjectKeys): Promise<KnownChoice[]> {
  const known = new Map(previous.map((choice) => [choice.path, choice]))
  return Promise.all([...new Set(paths)].map(async (projectPath) => {
    const before = known.get(projectPath)
    let choice: KnownChoice
    try { choice = await describeProject(projectPath, { projectKey: before?.projectKey, keyReadAt: before?.keyReadAt }, keys) }
    catch { return before ?? plainProject(projectPath) }
    onChoice?.(choice)
    return choice
  }))
}

async function describeProject(projectPath: string, stored: KeyReading, keys: ProjectKeys | undefined): Promise<KnownChoice> {
  // An unavailable folder must not turn a cached copy into a permanent source suggestion.
  await stat(projectPath)
  const root = await checkoutKey(projectPath)
  if (!root) return plainProject(projectPath)
  const relative = path.relative(root, await realpath(projectPath))
  // A folder inside a checkout is not that repository: two of them would pass for one project.
  const whole = relative === ''
  const keyOf = async (reading: (keys: ProjectKeys) => Promise<KeyReading>) => !whole ? {} : keys ? reading(keys) : stored
  if (!(await stat(path.join(root, '.git'))).isFile()) {
    return { ...plainProject(projectPath), ...await keyOf((keys) => keys.of(root, stored)) }
  }
  const workspaces = await gitWorkspaces(root)
  const current = workspaces.find((entry) => path.normalize(entry.path) === root)
  const main = workspaces[0]
  // Submodules also have a .git file, but are their own main working tree.
  if (!current || !main || current === main) {
    return { ...plainProject(projectPath), ...await keyOf((keys) => keys.of(root, stored)) }
  }
  const source = path.join(main.path, relative)
  const readable = !main.missing && await stat(path.join(main.path, '.git')).then((entry) => entry.isDirectory() || entry.isFile(), () => false)
    && await stat(source).then((entry) => entry.isDirectory(), () => false)
  // Git was just asked about this one, so its key is read afresh too, once for all its worktrees.
  const key = await keyOf((keys) => keys.read(path.normalize(main.path), root, stored))
  return { path: projectPath, worktree: true, source: readable ? source : null, branch: current.branch, ...key }
}
