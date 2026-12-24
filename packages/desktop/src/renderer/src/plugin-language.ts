import type { RpcConnection } from '@antumi/protocol'
import { useLocale } from './i18n'

// Says the interface language again when it changes while connected, for the calls core makes into
// plugins on its own; the listing asked for on connecting says it first. The answer is not needed.
export function followPluginLanguage(rpc: Pick<RpcConnection, 'call' | 'closed'>): void {
  const stop = useLocale.subscribe((next, previous) => {
    if (next.language !== previous.language) void rpc.call('plugins.list', { language: next.language }).catch(() => {})
  })
  void rpc.closed.then(stop, stop)
}
