import { z } from 'zod'
import { MAX_PLUGIN_BADGES, PluginBadge, PluginPageBadge, type PluginBadgesChange, type PluginInfo, type PluginManifest, type PluginViewTarget, type PluginViewTone } from '@antumi/protocol'
import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'
import { PluginHostError, type PluginHostHandlers } from './plugin-host'
import type { PluginRateLimits } from './plugin-rate-limits'
import { pluginTargetRefusal, type PluginTargetDeps } from './plugin-targets'

const Stored = z.object({ version: z.literal(1), badges: z.array(z.unknown()), pages: z.array(z.unknown()).optional() })
const keyOf = (target: PluginViewTarget) => `${target.kind}:${target.id}`

// The badges plugins put on tasks, conversations and their own pages: pushed by the plugin, never
// fetched by starting it. Held in memory and written whole to a small file after each change, so
// they outlast a restart; at most MAX_PLUGIN_BADGES per plugin, the one set longest ago dropped first.
export class PluginBadges {
  // Per plugin, by target, oldest set first.
  private readonly held = new Map<string, Map<string, PluginBadge>>()
  // Each manifest allows at most four pages. These never displace a task or conversation badge.
  private readonly pages = new Map<string, PluginPageBadge>()
  private saving: Promise<void> | null = null
  private dirty = false

  constructor(private readonly file: string, private readonly changed: (change: PluginBadgesChange) => void, private readonly now: () => number = Date.now, private readonly cap: number = MAX_PLUGIN_BADGES) {}

  // A record this version cannot read is dropped: a badge is the plugin's to set again.
  async load(): Promise<void> {
    const parsed = Stored.safeParse(await readJsonIfExists(this.file).catch(() => undefined))
    if (!parsed.success) return
    const badges = parsed.data.badges.flatMap((raw) => {
      const badge = PluginBadge.safeParse(raw)
      return badge.success ? [badge.data] : []
    }).sort((a, b) => a.at - b.at)
    for (const badge of badges) this.put(badge)
    for (const raw of parsed.data.pages ?? []) {
      const badge = PluginPageBadge.safeParse(raw)
      if (badge.success && badge.data.value) this.pages.set(`${badge.data.plugin}/${badge.data.page}`, badge.data)
    }
  }

  list(): PluginBadge[] {
    return [...this.held.values()].flatMap((badges) => [...badges.values()])
  }

  listPages(): PluginPageBadge[] {
    return [...this.pages.values()]
  }

  setPage(badge: PluginPageBadge): void {
    const key = `${badge.plugin}/${badge.page}`
    const previous = this.pages.get(key)
    if (badge.value) {
      if (previous?.value === badge.value && previous.version === badge.version) return
      this.pages.set(key, badge)
    } else if (!this.pages.delete(key)) return
    this.announce({ set: [], cleared: [], pages: [badge] })
  }

  // Never restore a reading after its page, version or active plugin went away.
  retainPages(plugins: readonly Pick<PluginInfo, 'id' | 'enabled' | 'problem' | 'version' | 'pages'>[]): void {
    if (!this.pages.size) return
    const active = new Map(plugins.filter((plugin) => plugin.enabled && !plugin.problem).map((plugin) => [plugin.id, plugin]))
    const pages: PluginPageBadge[] = []
    for (const [key, badge] of this.pages) {
      const plugin = active.get(badge.plugin)
      if (plugin?.version === badge.version && plugin.pages.some((page) => page.id === badge.page && page.placement !== 'settings')) continue
      this.pages.delete(key)
      pages.push({ ...badge, value: null })
    }
    this.announce({ set: [], cleared: [], pages })
  }

  set(plugin: string, target: PluginViewTarget, text: string, tone: PluginViewTone): void {
    const badge: PluginBadge = { plugin, target: { kind: target.kind, id: target.id }, text, tone, at: this.now() }
    const dropped = this.put(badge)
    this.announce({ set: [badge], cleared: dropped.map((each) => ({ plugin, target: each.target })) })
  }

  clear(plugin: string, target: PluginViewTarget): boolean {
    const badges = this.held.get(plugin)
    if (!badges?.delete(keyOf(target))) return false
    if (badges.size === 0) this.held.delete(plugin)
    this.announce({ set: [], cleared: [{ plugin, target: { kind: target.kind, id: target.id } }] })
    return true
  }

  // Only the plugins given keep theirs: the rest were disabled or uninstalled.
  retain(plugins: ReadonlySet<string>): void {
    const cleared = [...this.held].filter(([plugin]) => !plugins.has(plugin)).flatMap(([plugin, badges]) => {
      this.held.delete(plugin)
      return [...badges.values()].map((badge) => ({ plugin, target: badge.target }))
    })
    this.announce({ set: [], cleared })
  }

  // The task or conversation was deleted.
  forget(target: PluginViewTarget): void {
    const key = keyOf(target)
    const cleared = [...this.held].flatMap(([plugin, badges]) => {
      const badge = badges.get(key)
      if (!badge) return []
      badges.delete(key)
      if (badges.size === 0) this.held.delete(plugin)
      return [{ plugin, target: badge.target }]
    })
    this.announce({ set: [], cleared })
  }

  async close(): Promise<void> {
    await this.saving
  }

  // Replaces the plugin's badge on the target, moving it last; what the cap pushes out comes back.
  private put(badge: PluginBadge): PluginBadge[] {
    const badges = this.held.get(badge.plugin) ?? new Map<string, PluginBadge>()
    this.held.set(badge.plugin, badges)
    const key = keyOf(badge.target)
    badges.delete(key)
    badges.set(key, badge)
    const dropped: PluginBadge[] = []
    for (const [oldest, each] of badges) {
      if (badges.size <= this.cap) break
      badges.delete(oldest)
      dropped.push(each)
    }
    return dropped
  }

  private announce(change: PluginBadgesChange): void {
    if (change.set.length === 0 && change.cleared.length === 0 && !change.pages?.length) return
    this.changed(change)
    this.dirty = true
    // One write at a time; changes made during it go out in the next.
    this.saving ??= (async () => {
      while (this.dirty) {
        this.dirty = false
        await writePrivateJson(this.file, { version: 1, badges: this.list(), pages: this.listPages() }).catch((error: unknown) => console.error(`[plugins] could not save badges: ${error instanceof Error ? error.message : String(error)}`))
      }
    })().finally(() => { this.saving = null })
  }
}

export type PluginBadgeDeps = PluginTargetDeps & { badges: Pick<PluginBadges, 'set' | 'clear' | 'setPage'>; enabledManifest(id: string): PluginManifest | null; limits: Pick<PluginRateLimits, 'take'> }

export function pluginBadgeMethods(deps: PluginBadgeDeps): PluginHostHandlers {
  const check = (manifest: PluginManifest, target: PluginViewTarget) => {
    const refusal = pluginTargetRefusal(deps, manifest, target)
    if (refusal === 'access-denied') throw new PluginHostError('access-denied', `插件没有在访问清单里声明读取${target.kind === 'task' ? '任务' : '会话'}`)
    if (refusal) throw new PluginHostError('not-found', `没有${target.kind === 'task' ? '任务' : '会话'} ${target.id}`)
  }
  return {
    'ui.setBadge': async ({ target, text, tone }, { manifest }) => {
      check(manifest, target)
      deps.limits.take(manifest.id, 'badge')
      deps.badges.set(manifest.id, target, text, tone)
      return {}
    },
    'ui.setPageBadge': async ({ page, value }, { manifest }) => {
      if (deps.enabledManifest(manifest.id) !== manifest || !manifest.contributes.pages.some((entry) => entry.id === page && entry.placement !== 'settings')) {
        throw new PluginHostError('not-found', `插件没有可用的侧栏页面 ${page}`)
      }
      if (value) deps.limits.take(manifest.id, 'badge')
      deps.badges.setPage({ plugin: manifest.id, version: manifest.version, page, value: value || null })
      return {}
    },
    // Its own badge, whether or not the target is still there.
    'ui.clearBadge': async ({ target }, { manifest }) => ({ cleared: deps.badges.clear(manifest.id, target) })
  }
}
