import type { PluginBadge, PluginBadgesChange, PluginInfo, PluginPageBadge, PluginViewTarget, RpcConnection } from '@antumi/protocol'
import { createPerHostStore } from './per-host-store'
import type { HostKey } from '../../shared/backend-location'

// The badges plugins put on tasks, conversations and their own pages, as core pushed them: loaded once after
// connecting, then changed by what plugins.badgesChanged says. Drawing one never asks anything.
export type BadgeIndex = Record<string, readonly PluginBadge[]>

export const badgeKey = (target: PluginViewTarget): string => `${target.kind}:${target.id}`
const EMPTY: readonly PluginBadge[] = []

export function indexBadges(badges: readonly PluginBadge[]): BadgeIndex {
  return applyBadgesChange({}, { set: [...badges], cleared: [] })
}

// A plugin has one badge per target: a set replaces its earlier one, a clear removes it.
export function applyBadgesChange(index: BadgeIndex, change: PluginBadgesChange): BadgeIndex {
  if (change.set.length === 0 && change.cleared.length === 0) return index
  const next: Record<string, PluginBadge[]> = {}
  for (const [key, badges] of Object.entries(index)) next[key] = [...badges]
  for (const { plugin, target } of change.cleared) {
    const key = badgeKey(target)
    const left = (next[key] ?? []).filter((badge) => badge.plugin !== plugin)
    if (left.length > 0) next[key] = left
    else delete next[key]
  }
  for (const badge of change.set) {
    const key = badgeKey(badge.target)
    next[key] = [...(next[key] ?? []).filter((each) => each.plugin !== badge.plugin), badge]
  }
  return next
}

// What a surface shows of an object's badges: those of plugins that are on, the newest first, at
// most `limit`, and how many more there are.
export function visibleBadges(badges: readonly PluginBadge[], plugins: readonly PluginInfo[] | null, limit = 2): { shown: PluginBadge[]; more: number } {
  const on = new Set((plugins ?? []).filter((plugin) => plugin.enabled && !plugin.problem).map((plugin) => plugin.id))
  const ordered = badges.filter((badge) => on.has(badge.plugin)).sort((a, b) => b.at - a.at || a.plugin.localeCompare(b.plugin))
  return { shown: ordered.slice(0, limit), more: Math.max(0, ordered.length - limit) }
}

type Pages = ReadonlyMap<string, PluginPageBadge>

function changedPages(previous: Pages, changes?: readonly PluginPageBadge[]): Pages {
  if (!changes?.length) return previous
  const pages = new Map(previous)
  for (const badge of changes) {
    const key = `${badge.plugin}/${badge.page}`
    if (badge.value) pages.set(key, badge)
    else pages.delete(key)
  }
  return pages
}

export const usePluginBadges = createPerHostStore<{ index: BadgeIndex; pages: Pages }>(() => ({ index: {}, pages: new Map() }))
export const receiveBadges = (host: HostKey, badges: readonly PluginBadge[], pages?: readonly PluginPageBadge[]): void =>
  usePluginBadges.of(host).setState({ index: indexBadges(badges), pages: changedPages(new Map(), pages) })
export const receiveBadgesChange = (host: HostKey, change: PluginBadgesChange): void => usePluginBadges.of(host).setState((state) => {
  const index = applyBadgesChange(state.index, change)
  const pages = changedPages(state.pages, change.pages)
  return index === state.index && pages === state.pages ? state : { index, pages }
})
export const forgetBadges = (host: HostKey): void => usePluginBadges.of(host).setState({ index: {}, pages: new Map() })
export const badgesOf = (index: BadgeIndex, target: PluginViewTarget): readonly PluginBadge[] => index[badgeKey(target)] ?? EMPTY

// Subscribe before asking once, then replay changes that overtook the reply. The connection can
// be replaced while loading, before the host store even knows about it.
export async function watchPluginBadges(host: HostKey, rpc: RpcConnection, disconnected: () => boolean): Promise<void> {
  let early: PluginBadgesChange[] | null = []
  rpc.on('plugins.badgesChanged', (change) => {
    if (disconnected()) return
    if (early) early.push(change)
    else receiveBadgesChange(host, change)
  })
  const snapshot = await rpc.call('plugins.badges', {}).catch(() => null)
  if (disconnected()) return
  if (snapshot) receiveBadges(host, snapshot.badges, snapshot.pages)
  for (const change of early) receiveBadgesChange(host, change)
  early = null
}
