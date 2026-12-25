import { useState } from 'react'
import type { PluginMarket, PluginMarketEntry } from '@antumi/protocol'
import { installFromMarket } from './components/PluginAccessConfirm'
import { receivePlugins, useCore, useHostKey, usePerform } from './core-store'

// The market of the host in scope, for a view that opens it outside the plugin settings.
export function usePluginMarket() {
  const host = useHostKey()
  const perform = usePerform()
  const plugins = useCore((state) => state.plugins)
  const [market, setMarket] = useState<PluginMarket | null>(null)
  const [loading, setLoading] = useState(false)
  const [installing, setInstalling] = useState(false)

  const load = async (refresh: boolean) => {
    setLoading(true)
    const found = await perform((rpc) => rpc.call('plugins.market', refresh ? { refresh } : {}))
    if (found) setMarket(found)
    setLoading(false)
  }
  // Whether it was installed: declining is not.
  const install = async (entry: PluginMarketEntry): Promise<boolean> => {
    setInstalling(true)
    const installed = await perform((rpc) => installFromMarket(rpc, entry))
    if (installed) {
      const listed = await perform((rpc) => rpc.call('plugins.list', {}))
      if (listed) receivePlugins(host, listed)
    }
    setInstalling(false)
    return installed !== null
  }
  return { market, setMarket, loading, installing, load, install, plugins, installedIds: new Set(plugins?.map((plugin) => plugin.id)) }
}
