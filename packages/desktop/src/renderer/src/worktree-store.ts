import type { AgentTemp, ManagedWorktree, WorktreeCleanResult } from '@antumi/protocol'
import { inventoryPath } from './worktree-groups'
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
  scope?: string
  next?: number
  full?: boolean
}
const empty = (): Inventory => ({ list: null, external: [], temps: [], scanning: false, stale: false, truncated: false, project: undefined, scope: undefined, next: undefined, full: false })
export const useWorktrees = createPerHostStore(empty)
type Measurement = { size: number | null; unsafe?: boolean; deferred?: boolean }
type Reads = { legacyRefresh: boolean; cleaning: number; sizes: Map<string, Measurement>; pending: ReturnType<typeof setTimeout> | null }
const readsOf = perHost((): Reads => ({
  legacyRefresh: false, cleaning: 0, sizes: new Map<string, Measurement>(), pending: null
}), ({ pending }) => { if (pending) clearTimeout(pending) })

function measured<T extends AgentTemp | ManagedWorktree>(list: T[], sizes: ReadonlyMap<string, Measurement>): T[] {
  return list.map((row) => {
    const update = sizes.get(inventoryPath(row.path))
    if (!update) return row
    const result = { ...row, size: update.size, counting: false }
    if ('repo' in result) {
      result.measurementUnsafe = update.unsafe === true
      result.measurementDeferred = update.deferred === true
    }
    return result
  })
}

// A snapshot stays available in the status bar. Only opening the manager,
// explicit discovery and a completed clean ask Git about other projects.
export async function scanWorktrees(host: HostKey, options: { project?: string | null; scope?: string; recheck?: ManagedWorktree; resume?: boolean; before?: number; refresh?: boolean } = {}): Promise<void> {
  const { rpc } = coreOf(host).getState()
  const store = useWorktrees.of(host)
  const current = store.getState()
  const reads = readsOf(host)
  if (!rpc?.features.includes('worktrees') || current.scanning || reads.cleaning) return
  const external = rpc.features.includes('external-worktrees')
  const supported = rpc.features.includes('agent-temp')
  const safe = rpc.features.includes('worktree-safe-clean')
  const refresh = safe && (options.refresh || options.project !== undefined) ? { refresh: true } : {}
  const project = options.project === undefined ? current.project : options.project ?? undefined
  reads.sizes.clear()
  store.setState({ scanning: true, stale: false })
  try {
    const result = await perform(host, async (connection) => {
      if (options.recheck && safe && current.list) {
        const row = options.recheck
        const checked = await connection.call('worktrees.list', {
          paths: [row.path], refresh: true, ...(row.place && row.repo ? { external: true, project: row.repo } : {})
        })
        const other = [...current.list, ...current.external].filter((item) => item.path !== row.path)
        return { list: [...other, ...checked.filter((item) => item.path === row.path)], temps: null }
      }
      const list = (options.before || options.scope) && current.list ? [...current.list, ...current.external]
        : await connection.call('worktrees.list', { ...(external ? { external } : {}), ...(supported && project ? { project } : {}), ...refresh })
      const temps = supported ? await connection.call('worktrees.temps', {
        ...(options.scope ? { scope: options.scope } : {}), ...(options.resume ? { resume: true } : {}),
        ...(options.before ? { before: options.before } : {}), ...(options.refresh && safe ? { refresh: true } : {})
      }) : null
      return { list, temps }
    })
    if (coreOf(host).getState().rpc !== rpc) return
    if (!result) return store.setState({ stale: true })
    // The single-path RPC waited for its own count, superseding earlier notices.
    if (options.recheck) reads.sizes.delete(inventoryPath(options.recheck.path))
    // Append only explicitly requested pages. A fresh scan resets the snapshot.
    const entries = new Map((options.before || options.resume || options.recheck ? current.temps : []).map((row) => [row.id, row]))
    for (const row of result.temps?.entries ?? []) entries.set(row.id, row)
    const temps = measured([...entries.values()], reads.sizes)
    const byPath = new Map<string, ManagedWorktree>()
    const registered = new Set(temps.map((row) => inventoryPath(row.path)))
    for (const row of measured(result.list, reads.sizes)) {
      const key = inventoryPath(row.path)
      const previous = byPath.get(key)
      const item = previous ?? { ...row }
      if (!safe || !(row.place ? row.externalId : row.cleanId) || previous || registered.has(key)) {
        item.protected ??= row.protected ?? 'worktree-unsafe'
      }
      if (previous) {
        item.place ??= row.place
        item.inUse ||= row.inUse
        item.locked ||= row.locked
        item.alone ||= row.alone
        item.size ??= row.size
      }
      byPath.set(key, item)
    }
    // Keep the registry row as well, so history can still be forgotten independently.
    for (const entry of temps) {
      if (!safe || byPath.has(inventoryPath(entry.path))) entry.blocker ??= 'unavailable'
    }
    const list = [...byPath.values()]
    store.setState({
      list: list.filter((each) => !each.place), external: list.filter((each) => each.place), temps,
      project,
      // Registry pagination and discovery have independent cursors.
      ...(options.scope && result.temps ? { scope: options.scope, truncated: result.temps.truncated, full: result.temps.full } : {}),
      ...(result.temps ? { next: result.temps.next } : {})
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
        const updates = new Map(sizes.map((entry) => [inventoryPath(entry.path), entry]))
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

export async function forgetHistory(host: HostKey, id: string): Promise<void> {
  const { rpc } = coreOf(host).getState()
  if (!rpc?.features.includes('worktree-safe-clean')) return
  const removed = await whileCleaning(host, () => perform(host, (connection) => connection.call('worktrees.forgetHistory', { id })))
  if (removed && rpc === coreOf(host).getState().rpc) useWorktrees.of(host).setState({ full: false })
}

export async function cleanWorktrees(host: HostKey | null, paths: readonly string[], deleteBranch = false, externalId?: string, cleanIds?: string[]): Promise<WorktreeCleanResult[] | null> {
  if (!coreOf(host).getState().rpc?.features.includes('worktree-safe-clean') ||
      (externalId ? paths.length !== 1 : !cleanIds || paths.length !== cleanIds.length)) return null
  const results = await perform(host, (rpc) => rpc.call('worktrees.clean', {
    paths: [...paths], ...(externalId ? { externalId } : { cleanIds }),
    ...(deleteBranch && !externalId && rpc.features.includes('worktree-branch-clean') ? { deleteBranch } : {})
  }))
  if (host && !readsOf(host).cleaning) refreshWorktrees(host, 0)
  return results
}
