import { useEffect, useState } from 'react'
import { useCore } from '../core-store'
import { useHostKeys } from '../host-scope'
import { findPluginPage, keptPluginPages, nextPluginPageExpiry, type KeptPluginPage, type OpenPluginPage } from '../plugin-pages'
import { OpenedScope } from './HostScopes'
import { PluginPageView } from './PluginPageView'

function KeptPage({ plugin, page, visible }: { plugin: string; page: string; visible: boolean }) {
  const found = useCore((s) => findPluginPage(s.plugins, { plugin, page }) !== null)
  return found ? <PluginPageView plugin={plugin} page={page} visible={visible} /> : null
}

// The plugin pages loaded now: the open one shown, the ones left recently hidden but running, so
// coming back to one finds it as it was. They live outside the main pane's switch, which would
// unload them on every move.
export function PluginPageStack({ open }: { open: OpenPluginPage | null }) {
  const hosts = useHostKeys()
  const openKey = open ? `${open.host} ${open.plugin}/${open.page}` : null
  const [kept, setKept] = useState<KeptPluginPage[]>(() => keptPluginPages([], open, Date.now()))
  // Updated while rendering, not after: the page opened must not miss a frame.
  const [keptFor, setKeptFor] = useState(openKey)
  if (keptFor !== openKey) {
    setKeptFor(openKey)
    setKept(keptPluginPages(kept, open, Date.now()))
  }

  const expiry = nextPluginPageExpiry(kept)
  useEffect(() => {
    if (expiry === null) return
    const timer = setTimeout(() => setKept((previous) => keptPluginPages(previous, open, Date.now())), Math.max(0, expiry - Date.now()))
    return () => clearTimeout(timer)
  }, [expiry, openKey])

  return <>
    {kept.filter(({ host }) => hosts.includes(host)).map(({ host, plugin, page, leftAt }) => (
      <OpenedScope key={`${host} ${plugin}/${page}`} host={host}><KeptPage plugin={plugin} page={page} visible={leftAt === null} /></OpenedScope>
    ))}
  </>
}
