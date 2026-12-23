import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { Rejection } from './rejection'

export const sameProject = (a: string, b: string) => path.resolve(a) === path.resolve(b)
const real = (project: string) => realpath(project).catch(() => path.resolve(project))

// The project a caller names, as `projects` holds it. They are held by real path, while a caller
// may name one through a symlink.
export async function findProject(projects: readonly string[], named: string): Promise<string | undefined> {
  const exact = projects.find((project) => sameProject(project, named))
  if (exact !== undefined) return exact
  const target = await real(named)
  for (const project of projects) if (await real(project) === target) return project
  return undefined
}

// Says what may be named instead, as the agent that reads it has no other list of them.
export function unknownProject(reason: string, problem: string, projects: readonly string[]): Rejection {
  return new Rejection(reason, `${problem}${projects.length ? `，可选：${projects.join('、')}` : ''}`)
}
