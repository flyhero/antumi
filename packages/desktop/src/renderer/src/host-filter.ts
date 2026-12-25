import { useMemo } from 'react'
import type { HostKey } from '../../shared/backend-location'
import { useHostLinks, useListedHosts } from './host-links'
import { setPreference, usePreferences, type Preferences } from './preferences'

// Which computers a list leaves out, kept on this computer for each list. What is kept is what is left
// out, so one connected later is shown; one that is off or out of reach stays left out for when it is
// back.

export type HostFilter = 'conversationHiddenHosts' | 'boardHiddenHosts' | 'laterHiddenHosts'
const FILTERS: readonly HostFilter[] = ['conversationHiddenHosts', 'boardHiddenHosts', 'laterHiddenHosts']

// `hosts`: every one there is to choose from; `narrowed`: whether any of them is left out.
export type ShownHosts = { hosts: readonly HostKey[]; shown: readonly HostKey[]; narrowed: boolean }

// With one computer, or with only left out ones connected, everything there is shows.
export function shownHosts(hosts: readonly HostKey[], hidden: Preferences[HostFilter]): ShownHosts {
  const shown = hosts.filter((host) => !hidden.includes(host))
  const narrowed = hosts.length > 1 && shown.length > 0 && shown.length < hosts.length
  return { hosts, shown: narrowed ? shown : hosts, narrowed }
}

export function useShownHosts(filter: HostFilter): ShownHosts {
  const hosts = useListedHosts()
  const hidden = usePreferences((p) => p[filter])
  return useMemo(() => shownHosts(hosts, hidden), [hosts, hidden])
}

export const showEveryHost = (filter: HostFilter): void => setPreference(filter, [])

// From what is shown, so that what a list left out while it was the only one connected starts over.
export function showHost(filter: HostFilter, { hosts, shown }: ShownHosts, host: HostKey, on: boolean): void {
  const away = usePreferences.getState()[filter].filter((each) => !hosts.some((listed) => listed === each))
  setPreference(filter, [...away, ...hosts.filter((each) => each === host ? !on : !shown.includes(each))])
}

// One taken off the list of computers is unknown again should it be added anew. Told by what main
// listed before, so a list not yet in full takes nothing away.
export function startHostFilters(): () => void {
  return useHostLinks.subscribe((links, before) => {
    const gone = Object.keys(before).filter((host) => !(host in links))
    if (gone.length === 0) return
    for (const filter of FILTERS) {
      const hidden = usePreferences.getState()[filter]
      const left = hidden.filter((host) => !gone.includes(host))
      if (left.length !== hidden.length) setPreference(filter, left)
    }
  })
}
