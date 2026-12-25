import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useCore } from '../core-store'
import { t } from '../i18n'
import { usePluginMarket } from '../plugin-market'
import { ShopIcon } from './icons'
import { PluginMarketDialog } from './PluginMarketDialog'

// The status bar's way to the plugin market, over whatever page is open.
export function PluginMarketButton() {
  const supported = useCore((state) => state.rpc?.features.includes('plugin-market') ?? false)
  // Nothing can be installed then; the plugin settings say why.
  const unreadable = useCore((state) => Boolean(state.pluginsState?.unreadable))
  const [open, setOpen] = useState(false)
  if (!open && (!supported || unreadable)) return null
  return <>
    <button
      type="button"
      className="tool-button statusbar-market"
      aria-label={t('PluginMarket.title')}
      aria-haspopup="dialog"
      aria-expanded={open}
      data-tooltip={t('PluginMarket.title')}
      data-tooltip-side="top"
      onClick={() => setOpen(true)}
    >
      <ShopIcon />
    </button>
    {/* Out of the bar, whose colours and type would reach into it. */}
    {open && createPortal(<Market onClose={() => setOpen(false)} />, document.body)}
  </>
}

function Market({ onClose }: { onClose: () => void }) {
  const { market, loading, installing, load, install, plugins, installedIds } = usePluginMarket()
  const [installed, setInstalled] = useState(false)
  return <PluginMarketDialog market={market} loading={loading} installedIds={installedIds} ready={plugins !== null} busy={installing} installing={installing}
    status={installed ? t('PluginSettings.pluginInstalled') : null} onLoad={(refresh) => { void load(refresh) }} onClose={onClose}
    onInstall={(entry) => { setInstalled(false); void install(entry).then(setInstalled) }} />
}
