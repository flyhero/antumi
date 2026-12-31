import type { AgentTemp, ManagedWorktree, WorktreeCleanResult } from '@antumi/protocol'
import { perform } from './core-store'
import { useWindow } from './window-store'
import { coreOf, hostKeys, perHost } from './hosts'
import type { HostKey } from '../../shared/backend-location'
import { createPerHostStore } from './per-host-store'

type Inventory = {
  list: ManagedWorktree[] | null
  external: ManagedWorktree[]
  temps: AgentTemp[]
  scanning: boolean
  stale: boolean
  truncated: boolean
  project?: string
}
const empty = (): Inventory => ({ list: null, external: [], temps: [], scanning: false, stale: false, truncated: false, project: undefined })
export const useWorktrees = createPerHostStore(empty)
type Measurement = { size: number | null; unsafe?: boolean }
type Reads = { legacyRefresh: boolean; cleaning: number; sizes: Map<string, Measurement>; pending: ReturnType<typeof setTimeout> | null }
const readsOf = perHost((): Reads => ({
  legacyRefresh: false, cleaning: 0, sizes: new Map<string, Measurement>(), pending: null
}), ({ pending }) => { if (pending) clearTimeout(pending) })

function measured<T extends AgentTemp | ManagedWorktree>(list: T[], sizes: ReadonlyMap<string, Measurement>): T[] {
  return list.map((row) => {
    const update = sizes.get(row.path)
    if (!update) return row
    const result = { ...row, size: update.size, counting: false }
    if ('repo' in result && update.unsafe) result.protected ??= 'worktree-unsafe'
    return result
  })
}

// A snapshot stays available in the status bar. Only opening the manager,
// explicit discovery and a completed clean ask Git about other projects.
export async function scanWorktrees(host: HostKey, options: { project?: string | null; scope?: string } = {}): Promise<void> {
  const { rpc } = coreOf(host).getState()
  const store = useWorktrees.of(host)
  const current = store.getState()
  const reads = readsOf(host)
  if (!rpc?.features.includes('worktrees') || current.scanning || reads.cleaning) return
  const external = rpc.features.includes('external-worktrees')
  const supported = rpc.features.includes('agent-temp')
  const project = options.project === undefined ? current.project : options.project ?? undefined
  reads.sizes.clear()
  store.setState({ scanning: true, stale: false })
  try {
    const result = await perform(host, async (connection) => {
      const list = await connection.call('worktrees.list', { ...(external ? { external } : {}), ...(supported && project ? { project } : {}) })
      const temps = supported ? await connection.call('worktrees.temps', options.scope ? { scope: options.scope } : {}) : null
      return { list, temps }
    })
    if (coreOf(host).getState().rpc !== rpc) return
    if (!result) return store.setState({ stale: true })
    const key = (path: string) => rpc.home?.windows ? path.toLowerCase().replaceAll('/', '\\') : path
    const seen = new Set<string>()
    const unique = ({ path }: { path: string }) => {
      if (seen.has(key(path))) return false
      seen.add(key(path))
      return true
    }
    const list = measured(result.list.filter(unique), reads.sizes)
    store.setState({
      list: list.filter((each) => !each.place), external: list.filter((each) => each.place),
      temps: measured((result.temps?.entries ?? []).filter(unique), reads.sizes),
      truncated: result.temps?.truncated ?? false, project
    })
  } finally {
    if (coreOf(host).getState().rpc === rpc) {
      reads.sizes.clear()
      store.setState({ scanning: false })
    }
  }
}

export function refreshWorktrees(host: HostKey | null, delay = 1500): void {
  if (host === null || !hostKeys().includes(host)) return
  const reads = readsOf(host)
  if (reads.pending) clearTimeout(reads.pending)
  reads.pending = setTimeout(() => {
    reads.pending = null
    if (useWindow.getState().worktreesOpen) void scanWorktrees(host)
    else useWorktrees.of(host).setState({ stale: true })
  }, delay)
}

export function startWorktreeUpdates(host: HostKey): () => void {
  const store = useWorktrees.of(host)
  const offCore = coreOf(host).subscribe((state, previous) => {
    if (state.rpc && state.rpc !== previous.rpc) {
      const rpc = state.rpc
      store.setState(empty())
      readsOf(host).legacyRefresh = true
      rpc.on('worktrees.changed', ({ sizes }) => {
        if (coreOf(host).getState().rpc !== rpc) return
        if (!sizes) {
          const reads = readsOf(host)
          // Older cores only send an empty notification at the end of counting.
          if (!rpc.features.includes('agent-temp') && reads.legacyRefresh && useWindow.getState().worktreesOpen) {
            reads.legacyRefresh = false
            refreshWorktrees(host)
          }
          store.setState({ stale: true })
          return
        }
        const updates = new Map(sizes.map((entry) => [entry.path, entry]))
        const { list, external, temps, scanning } = store.getState()
        if (scanning) updates.forEach((size, path) => readsOf(host).sizes.set(path, size))
        store.setState({ list: list && measured(list, updates), external: measured(external, updates), temps: measured(temps, updates) })
      })
      if (useWindow.getState().worktreesOpen) refreshWorktrees(host, 0)
    } else if (state.tasks !== previous.tasks && store.getState().list) {
      store.setState({ stale: true })
    }
  })
  return offCore
}

export async function whileCleaning<T>(host: HostKey, run: () => Promise<T>): Promise<T> {
  const reads = readsOf(host)
  reads.cleaning += 1
  try {
    return await run()
  } finally {
    reads.cleaning -= 1
    if (useWindow.getState().worktreesOpen) await scanWorktrees(host)
    else useWorktrees.of(host).setState({ stale: true })
  }
}

export async function cleanWorktrees(host: HostKey | null, paths: readonly string[], deleteBranch = false, externalId?: string): Promise<WorktreeCleanResult[] | null> {
  const results = await perform(host, (rpc) => rpc.call('worktrees.clean', {
    paths: [...paths], ...(externalId ? { externalId } : {}),
    ...(deleteBranch && !externalId && rpc.features.includes('worktree-branch-clean') ? { deleteBranch } : {})
  }))
  if (host && !readsOf(host).cleaning) refreshWorktrees(host, 0)
  return results
}
