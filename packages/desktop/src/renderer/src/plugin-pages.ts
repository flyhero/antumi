import { pluginPageState, translatedText, type PluginFileViewer, type PluginInfo, type PluginPage } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { readHostItem, readJson, writeHostItem } from './host-storage'
import { viewTitle } from './plugin-view-surfaces'

// A page a plugin ships, by its plugin's id and its own.
export type PluginPageRef = { plugin: string; page: string }
// The same page of two hosts is two: each has the plugin's data of its own.
export type OpenPluginPage = PluginPageRef & { host: HostKey }

export const isSettingsPage = (page: PluginPage): boolean => page.placement === 'settings'

// The pages the sidebar opens: those of the enabled plugins, in the order core lists them. A
// plugin's settings page is not one: it opens in that plugin's settings.
export function availablePluginPages(plugins: readonly PluginInfo[] | null): Array<PluginPageRef & { version: string; info: PluginPage }> {
  return (plugins ?? []).filter((plugin) => plugin.enabled).flatMap((plugin) => plugin.pages.filter((info) => !isSettingsPage(info)).map((info) => ({ plugin: plugin.id, page: info.id, version: plugin.version, info })))
}

export function findPluginPage(plugins: readonly PluginInfo[] | null, ref: PluginPageRef): (PluginPageRef & { version: string; info: PluginPage }) | null {
  return availablePluginPages(plugins).find((entry) => entry.plugin === ref.plugin && entry.page === ref.page) ?? null
}

// The page a plugin marks as its settings page, drawn in its settings dialog; only a running
// plugin's files are served, so a disabled one has none to show.
export function pluginSettingsPage(plugin: Pick<PluginInfo, 'enabled' | 'pages'>): PluginPage | null {
  return plugin.enabled ? plugin.pages.find(isSettingsPage) ?? null : null
}

// What a frame is made of: a page's files (wherever it is shown), or those of a view that draws
// itself or of a file viewer (they share a namespace of ids), by the version that is installed and the name to give
// the frame.
export function findFramedSurface(plugins: readonly PluginInfo[] | null, ref: PluginPageRef, language: string): { version: string; label: string } | null {
  const plugin = (plugins ?? []).find((each) => each.enabled && each.id === ref.plugin)
  if (!plugin) return null
  const page = plugin.pages.find((each) => each.id === ref.page)
  if (page) return { version: plugin.version, label: pluginPageLabel(page, language) }
  const view = plugin.views?.find((each) => each.id === ref.page && each.render === 'frame')
  if (view) return { version: plugin.version, label: viewTitle(view, language) }
  const viewer = plugin.fileViewers?.find((each) => each.id === ref.page)
  return viewer ? { version: plugin.version, label: fileViewerTitle(viewer, language) } : null
}

export function pluginPageLabel(page: PluginPage, language: string): string {
  return translatedText(page, language).label || page.label
}

export function fileViewerTitle(viewer: PluginFileViewer, language: string): string {
  return translatedText(viewer, language).title || viewer.title
}

// What a page asked to keep between visits, on this computer. By host: each may have the plugin, with
// data of its own. The key named below is from before that.
const stateName = (ref: PluginPageRef) => `plugin-page:${ref.plugin}:${ref.page}`

export function readPluginPageState(host: HostKey, ref: PluginPageRef): unknown {
  return pluginPageState(readJson(readHostItem(host, stateName(ref), `antumi.pluginPage:${ref.plugin}:${ref.page}`)))
}

export function savePluginPageState(host: HostKey, ref: PluginPageRef, state: unknown): void {
  try {
    writeHostItem(host, stateName(ref), JSON.stringify(state))
  } catch {
    // Storage full or blocked: the page starts afresh next time.
  }
}

// A page left stays loaded, hidden, for a while: coming back within it finds the page as it was.
// Past that, or past the few kept, it is unloaded and starts afresh from its saved state.
export const PLUGIN_PAGE_KEEP_MS = 10 * 60_000
export const PLUGIN_PAGES_KEPT = 3
export type KeptPluginPage = PluginPageRef & { host: HostKey; leftAt: number | null }

const same = (a: OpenPluginPage, b: OpenPluginPage) => a.host === b.host && a.plugin === b.plugin && a.page === b.page

// The pages to keep now, most recent first: the open one (if any) with leftAt null.
export function keptPluginPages(kept: readonly KeptPluginPage[], open: OpenPluginPage | null, now: number): KeptPluginPage[] {
  const left = kept.filter((entry) => !open || !same(entry, open)).map((entry) => entry.leftAt === null ? { ...entry, leftAt: now } : entry)
  const fresh = left.filter((entry) => entry.leftAt !== null && now - entry.leftAt < PLUGIN_PAGE_KEEP_MS)
  return [...(open ? [{ host: open.host, plugin: open.plugin, page: open.page, leftAt: null }] : []), ...fresh].slice(0, PLUGIN_PAGES_KEPT)
}

// When the next kept page runs out of time, if one will.
export function nextPluginPageExpiry(kept: readonly KeptPluginPage[]): number | null {
  const times = kept.flatMap((entry) => entry.leftAt === null ? [] : [entry.leftAt + PLUGIN_PAGE_KEEP_MS])
  return times.length ? Math.min(...times) : null
}
