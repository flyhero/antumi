import type { PluginDisplayIcon, PluginInfo } from '@antumi/protocol'
import { menuGroups, type PluginCommandGroup } from './plugin-command-run'

// How many places Antumi's own controls spare in each, the menu of the rest among them. Fixed, so
// installing one more plugin never moves or squeezes what is already there.
const SLOTS = { titlebar: 3, composer: 2 } as const
export type PluginButtonPlace = keyof typeof SLOTS
export type PluginButton = { pluginId: string; plugin: string; command: string; title: string; icon: PluginDisplayIcon | null }

// The buttons plugins put in a place: the ones that fit, and every one of them for the menu beside.
// Each plugin's first comes before anyone's second, so a plugin listing many hides no other.
export function pluginButtons(plugins: readonly PluginInfo[] | null, place: PluginButtonPlace, supported: boolean, hidden: readonly string[]): { inline: PluginButton[]; groups: PluginCommandGroup[]; more: boolean } {
  const groups = menuGroups(plugins, place, supported).filter((group) => !hidden.includes(group.pluginId))
  const icons = new Map(plugins?.map((plugin) => [plugin.id, plugin.icon ?? null]))
  const inTurn = groups
    .flatMap((group) => group.items.map((item, turn) => ({ turn, button: { pluginId: group.pluginId, plugin: group.plugin, command: item.id, title: item.title, icon: item.icon ?? icons.get(group.pluginId) ?? null } })))
    .sort((a, b) => a.turn - b.turn)
    .map(({ button }) => button)
  const more = inTurn.length > SLOTS[place]
  return { inline: inTurn.slice(0, more ? SLOTS[place] - 1 : SLOTS[place]), groups, more }
}

export const hasPluginButtons = (plugin: PluginInfo): boolean => Boolean(plugin.menus?.titlebar?.length || plugin.menus?.composer?.length)
