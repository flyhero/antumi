import type { ConnectedHost, HostKey } from '../../shared/backend-location'
import { watchHosts } from './desktop-bridge'
import { hostKeys, registerHost, removeHost } from './hosts'

// The hosts this window shows: those that are switched on, as main tells of them. Each has a store from
// then on, which says it is connecting, and is connected to here once its backend is up. One that is
// the same computer as another has none: everything on it is that one's already.

// What runs for a host; it answers with what ends its connection.
type Start = (host: HostKey) => () => void

// One out of reach is still asked, which is how it is found again. This machine's core is found by its
// file whether or not this app started it, so there is nothing to wait for.
const isReached = ({ key, on, state }: ConnectedHost) => on && (state === 'up' || state === 'interrupted' || key === 'local')

const running = new Map<HostKey, () => void>()

// Follows main's hosts for as long as the window is there; answers once it has told of them.
export function startWindowHosts(start: Start): Promise<void> {
  return new Promise((told) => watchHosts((hosts) => {
    const on = hosts.filter((host) => host.on && host.sameAs === undefined)
    for (const { key } of on) registerHost(key)
    const gone = hostKeys().filter((key) => !on.some((host) => host.key === key))
    for (const host of gone) {
      running.get(host)?.()
      running.delete(host)
    }
    for (const { key } of on.filter(isReached)) {
      if (running.has(key)) continue
      running.set(key, start(key))
    }
    gone.forEach(removeHost)
    told()
  }))
}
