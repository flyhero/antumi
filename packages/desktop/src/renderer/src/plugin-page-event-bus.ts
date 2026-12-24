import type { PluginPageEvents } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'

// plugins.pageEvents, passed on to the hub of the frames on screen (plugin-page-hub.ts). Nothing
// is kept: a frame that is not on screen has no subscription, so core sends it nothing.
const listeners = new Set<(host: HostKey, events: PluginPageEvents) => void>()

export function onPluginPageEvents(listener: (host: HostKey, events: PluginPageEvents) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function emitPluginPageEvents(host: HostKey, events: PluginPageEvents): void {
  for (const listener of [...listeners]) listener(host, events)
}
