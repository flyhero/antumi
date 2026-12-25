import { conversationProject, type ProjectChoice, type RpcConnection } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { listCandidate } from './conversation-list-lineage'
import { severalHosts } from './host-links'
import type { CoreState } from './host-store'
import { coreOf, followCores, hostKeys, perHost } from './hosts'
import { createPerHostStore } from './per-host-store'

// Which repository each project a host's lists show is, as that host's core says: for a repository
// checked out on several computers to be told as one (merged-projects.ts). A worktree has its
// repository's, and is no second copy of it. Null: core knows of none.
export type ProjectKey = string | { worktreeOf: string } | null
export type ProjectKeys = Readonly<Record<string, ProjectKey>>
export const useProjectKeys = createPerHostStore<ProjectKeys>(() => ({}))

const BATCH = 100

const keyOf = ({ projectKey, worktree }: ProjectChoice): ProjectKey => projectKey === undefined ? null : worktree ? { worktreeOf: projectKey } : projectKey
const sameKey = (a: ProjectKey | undefined, b: ProjectKey): boolean => a === b || (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null && a.worktreeOf === b.worktreeOf)

function shownProjects({ conversations, tasks, discussions }: CoreState): Set<string> {
  const paths = new Set<string>()
  const add = (path: string | undefined) => { if (path) paths.add(path) }
  for (const conversation of Object.values(conversations)) if (conversation.archivedAt == null && listCandidate(conversation)) add(conversationProject(conversation))
  for (const discussion of Object.values(discussions)) if (discussion.archivedAt === null) add(discussion.projectPaths[0])
  for (const task of Object.values(tasks)) for (const repo of task.repos) add(repo.path)
  return paths
}

// What was asked over the connection at hand. A new one asks again: a remote may be another by then.
type Asked = { rpc: RpcConnection | null; paths: Set<string> }
const askedOf = perHost((): Asked => ({ rpc: null, paths: new Set() }))

async function describe(host: HostKey, rpc: RpcConnection, asked: Asked, paths: readonly string[]): Promise<void> {
  try {
    const choices = await rpc.call('projects.describe', { paths: [...paths] })
    if (coreOf(host).getState().rpc !== rpc) return
    const found = new Map(choices.map((choice) => [choice.path, keyOf(choice)]))
    const now = useProjectKeys.of(host).getState()
    const changed = paths.filter((path) => asked.paths.has(path) && !sameKey(now[path], found.get(path) ?? null))
    if (changed.length) useProjectKeys.of(host).setState(Object.fromEntries(changed.map((path) => [path, found.get(path) ?? null])))
  } catch {
    // Its projects stay apart meanwhile; asked for again when the ones shown next change.
    for (const path of paths) asked.paths.delete(path)
  }
}

function follow(host: HostKey): void {
  const state = coreOf(host).getState()
  const { rpc } = state
  if (!rpc || state.attentionSummaryMode === null || !rpc.features.includes('project-key')) return
  const asked = askedOf(host)
  if (asked.rpc !== rpc) {
    asked.rpc = rpc
    asked.paths = new Set()
  }
  const shown = shownProjects(state)
  const fresh = [...shown].filter((path) => !asked.paths.has(path))
  // One no longer shown is let go of: two of the same repository on a host keep it from being merged.
  const store = useProjectKeys.of(host)
  const kept = Object.entries(store.getState()).filter(([path]) => shown.has(path))
  if (kept.length !== Object.keys(store.getState()).length) store.setState(Object.fromEntries(kept), true)
  asked.paths = new Set([...asked.paths].filter((path) => shown.has(path)))
  for (const path of fresh) asked.paths.add(path)
  for (let at = 0; at < fresh.length; at += BATCH) void describe(host, rpc, asked, fresh.slice(at, at + BATCH))
}

// Nothing is asked while there is one host: there is nothing to put together.
export function startProjectKeys(): () => void {
  let several = false
  const all = () => {
    several = severalHosts()
    if (several) for (const host of hostKeys()) follow(host)
  }
  all()
  return followCores((host, next, previous) => {
    // The first list of a second host is what makes it worth asking the first.
    if (next.attentionSummaryMode !== previous.attentionSummaryMode && severalHosts() !== several) return all()
    if (several && (next.rpc !== previous.rpc || next.attentionSummaryMode !== previous.attentionSummaryMode || next.conversations !== previous.conversations || next.tasks !== previous.tasks || next.discussions !== previous.discussions)) follow(host)
  }, all)
}
