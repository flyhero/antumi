import type { HostKey } from '../../shared/backend-location'
import { setHostPreference, useHostPreferences, type HostPreferences } from './host-preferences'
import { useEachHost } from './host-scope'

const foldedGroups = (p: HostPreferences) => p.foldedConversationGroups

// Which groups of the conversation list are folded. Each host keeps its own; a group holding rows of
// several is folded where any of them has it so, and unfolding or folding it tells them all.
export function useGroupFolds(): (key: string, hosts: readonly HostKey[]) => boolean {
  const each = useEachHost(useHostPreferences.of, foldedGroups)
  return (key, hosts) => each.some(({ host, value }) => hosts.includes(host) && value.includes(key))
}

export function foldGroup(key: string, hosts: readonly HostKey[], folded: boolean): void {
  for (const host of hosts) {
    const saved = useHostPreferences.of(host).getState().foldedConversationGroups
    if (saved.includes(key) !== folded) setHostPreference(host, 'foldedConversationGroups', folded ? [...saved, key] : saved.filter((each) => each !== key))
  }
}
