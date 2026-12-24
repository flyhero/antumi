import { coreOf, perHost } from './hosts'
import { onPluginPageEvents } from './plugin-page-event-bus'
import { createPageEventHub } from './plugin-page-events'

// One hub for each host: its frames' subscriptions go over the current connection to it.
export const pluginPageHub = perHost((host) => createPageEventHub({
  async subscribe(ref, events) {
    const rpc = coreOf(host).getState().rpc
    // An older core has nothing to subscribe to: say so, so the page reports it plainly.
    if (!rpc?.features.includes('plugin-page-events')) return { granted: [], refused: events, unsupported: true }
    return rpc.call('plugins.subscribe', { id: ref.plugin, page: ref.page, events })
  },
  async unsubscribe(ref) {
    const rpc = coreOf(host).getState().rpc
    if (rpc?.features.includes('plugin-page-events')) await rpc.call('plugins.unsubscribe', { id: ref.plugin, page: ref.page })
  }
}))
onPluginPageEvents((host, events) => pluginPageHub(host).deliver(events))
