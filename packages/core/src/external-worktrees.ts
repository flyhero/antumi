import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AGENT_DESCRIPTORS, type AgentDescriptor, type WorktreePlace } from '@antumi/protocol'
import { within } from './delegation-scope'
import { gitWorkspaces } from './git-workspaces'

export type ExternalWorktree = { dir: string; real: string; place: WorktreePlace }

const AGENT_DIRS = Object.values<AgentDescriptor>(AGENT_DESCRIPTORS).flatMap((agent) => agent.worktreeDir ? [agent.worktreeDir] : [])

const real = (dir: string) => realpath(dir).catch(() => path.normalize(dir))

// Where throwaway files go: the system's folder for them, and /tmp, which agents name outright.
export async function systemTempDirs(): Promise<string[]> {
  return [...new Set(await Promise.all([os.tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])].map(real)))]
}

function inAgentDir(dir: string): boolean {
  const parent = path.dirname(dir).split(path.sep).join('/')
  return AGENT_DIRS.some((each) => `${parent}/`.includes(`/${each}/`))
}

// The linked worktrees git knows of in these projects' repositories that are not Antumi's (`own`,
// by real path): an agent's, or the user's. Never a main checkout, which git lists first, nor one
// whose folder is gone. A project git cannot read adds none.
export async function externalWorktrees(
  projects: readonly string[],
  own: ReadonlySet<string>,
  roots: readonly string[],
  tempDirs: readonly string[]
): Promise<ExternalWorktree[]> {
  const listed = []
  for (const project of new Set(projects)) listed.push(await gitWorkspaces(project).catch(() => []))
  const dirs = new Set(listed.flatMap((entries) => entries.slice(1).filter((entry) => !entry.missing).map((entry) => entry.path)))
  const realRoots = await Promise.all(roots.map(real))
  const found = new Map<string, ExternalWorktree>()
  await Promise.all([...dirs].map(async (dir) => {
    const at = await real(dir)
    if (own.has(at)) return
    const place = realRoots.some((root) => within(root, at)) ? 'storage'
      : inAgentDir(at) ? 'agent'
      : tempDirs.some((temp) => within(temp, at)) ? 'temp' : 'elsewhere'
    found.set(at, { dir, real: at, place })
  }))
  return [...found.values()]
}
