import { useEffect, useState } from 'react'
import type { ResolvedFile } from '@antumi/protocol'
import { useCore, useHostKey } from '../core-store'
import { canOpenFile } from '../desktop-bridge'
import { openResolvedFile } from '../file-actions'
import { t } from '../i18n'
import { marketFileViewer } from '../plugin-file-viewers'
import { usePluginMarket } from '../plugin-market'
import { PluginMarketDialog } from './PluginMarketDialog'
import './file-unavailable.css'

// The market's entry for a file nothing here opens. The market is asked for only by this: a file of
// that kind on screen, with no viewer for it.
function MarketOffer({ path }: { path: string }) {
  const rpc = useCore((state) => state.rpc)
  const { market, setMarket, loading, installing, load, install, plugins, installedIds } = usePluginMarket()
  const served = rpc?.features.includes('plugin-market') ?? false
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!rpc || !served) return
    let current = true
    // An offer, so one that cannot be made says nothing.
    void rpc.call('plugins.market', {}).then((found) => { if (current) setMarket(found) }, () => {})
    return () => { current = false }
  }, [rpc, served])
  const entry = market && plugins ? marketFileViewer(market.entries, plugins, path, market.platform) : null
  if (!entry) return null

  // Once core lists it, the file is shown by it and this offer is gone.
  return <>
    <button type="button" className="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t('FileViewer.install', { name: entry.name })}</button>
    {open && <PluginMarketDialog initialId={entry.id} market={market} loading={loading} installedIds={installedIds} ready busy={installing} installing={installing} status={null}
      onLoad={(refresh) => { void load(refresh) }} onInstall={(picked) => { void install(picked) }} onClose={() => setOpen(false)} />}
  </>
}

// A file that is there but cannot be shown: why, and what else opens it. offer: a plugin could too.
export function FileUnavailable({ file, reason, offer = false }: { file: ResolvedFile; reason: string; offer?: boolean }) {
  const host = useHostKey()
  return <div className="inspector-empty file-unavailable">
    <p className="muted" role="status">{reason}</p>
    <div className="file-unavailable-actions">
      {offer && <MarketOffer path={file.path} />}
      {canOpenFile() && <button type="button" className="button" onClick={() => { void openResolvedFile(host, file) }}>{t('FileMenu.openWithSystemDefaultApp')}</button>}
    </div>
  </div>
}
