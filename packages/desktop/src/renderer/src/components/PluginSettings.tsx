import { useEffect, useId, useRef, useState } from 'react'
import type { PluginInfo, PluginMarket, PluginMarketEntry, RecommendedPlugin, RpcConnection } from '@antumi/protocol'
import { receivePlugins, receivePluginsState, setChatSettings, useCore, useHostKey, usePerform } from '../core-store'
import { pickPlugin } from '../desktop-bridge'
import { onHost } from '../host-links'
import { t } from '../i18n'
import { checkMaintenanceUpdates, useMaintenanceUpdates } from '../maintenance-updates'
import { installedRows, showInstalledSearch, updatesAvailable } from '../plugin-installed-view'
import { usePetLibrary } from '../pet-library'
import { showError } from '../window-store'
import { IntegrationHelp } from './IntegrationHelp'
import { installDevAfterReview, installFromMarket } from './PluginAccessConfirm'
import { PluginInstalledRow } from './PluginInstalledRow'
import { PluginInstallDialog } from './PluginInstallDialog'
import { PluginMarketDialog } from './PluginMarketDialog'
import { PluginRecordsUnreadable } from './PluginRecordsUnreadable'
import { PluginRecommendedDialog } from './PluginRecommendedDialog'
import { SettingsGroup, SettingsRow, Toggle } from './SettingsControls'

// Where a result is said: the top block, a plugin's row, or the market's detail view.
type StatusAt = 'top' | 'market' | { pluginId: string }
type Browsing = 'market' | 'recommended' | 'install' | null

export function PluginSettings() {
  const host = useHostKey()
  const perform = usePerform()
  const checking = useMaintenanceUpdates((s) => s.checking)
  const checkError = useMaintenanceUpdates((s) => s.error)
  const ids = useId()
  const rpc = useCore((state) => state.rpc)
  const marketOn = rpc?.features.includes('plugin-market') ?? false
  const updateCheckOn = rpc?.features.includes('plugin-update-check') ?? false
  // Core keeps the switch: it loads the directory, so a remote core must refuse as well.
  const devSupported = rpc?.features.includes('plugin-dev') ?? false
  const devMode = useCore((state) => state.chatSettings?.pluginDeveloperMode ?? false) && devSupported
  // Kept by the store, which loads them on connect and follows plugins.changed.
  const plugins = useCore((state) => state.plugins)
  const unreadable = useCore((state) => state.pluginsState?.unreadable)
  const allOffSupported = rpc?.features.includes('plugin-all-off') ?? false
  const allOff = useCore((state) => state.pluginsState?.allOff ?? false)
  const pets = usePetLibrary().state.installed
  const [recommended, setRecommended] = useState<RecommendedPlugin[]>([])
  const [market, setMarket] = useState<PluginMarket | null>(null)
  const [marketLoading, setMarketLoading] = useState(false)
  const [browsing, setBrowsing] = useState<Browsing>(null)
  // Why an install from the market or the recommended list failed, shown in that dialog.
  const [refusal, setRefusal] = useState<{ id: string, reason: string } | null>(null)
  const openDialog = useRef(browsing)
  openDialog.current = browsing
  const [filter, setFilter] = useState('')
  const [pending, setPending] = useState<StatusAt | null>(null)
  const [status, setStatus] = useState<{ text: string, at: StatusAt } | null>(null)
  const busy = pending !== null
  const installedIds = new Set(plugins?.map((plugin) => plugin.id))
  const rows = installedRows(plugins ?? [], filter)

  // The market is asked for when its view opens, on refresh and on the update check; never on a timer.
  useEffect(() => { setMarket(null) }, [rpc])
  useEffect(() => {
    setRecommended([])
    if (!rpc?.features.includes('plugin-recommendations') || rpc.features.includes('plugin-market')) return
    let active = true
    void perform((connection) => connection.call('plugins.recommended', {})).then((result) => {
      if (active && result) setRecommended(result)
    })
    return () => { active = false }
  }, [rpc, perform])
  useEffect(() => { if (updateCheckOn) void checkMaintenanceUpdates(host) }, [rpc, updateCheckOn, host])

  const loadMarket = async (refresh: boolean) => {
    setMarketLoading(true)
    try {
      const result = await perform((connection) => connection.call('plugins.market', refresh ? { refresh } : {}))
      if (result) setMarket(result)
    } finally { setMarketLoading(false) }
  }

  const run = async <T,>(action: (rpc: RpcConnection) => Promise<T>, message: string | ((result: T) => string), at: StatusAt = 'top', done?: () => void, onError?: (reason: string) => void) => {
    if (busy) return
    setPending(at)
    setStatus(null)
    try {
      const result = await perform(action, onError)
      if (result !== null) {
        setStatus({ text: typeof message === 'string' ? message : message(result), at })
        done?.()
        const updated = await perform((connection) => connection.call('plugins.list', {}))
        if (updated) receivePlugins(host, updated)
      }
    } finally { setPending(null) }
  }
  const statusAt = (at: StatusAt) => status !== null && (typeof at === 'string' ? status.at === at : typeof status.at === 'object' && status.at.pluginId === at.pluginId) ? status.text : null
  const closeBrowsing = () => { setBrowsing(null); setRefusal(null); setStatus((current) => current?.at === 'market' ? null : current) }
  // The market's dialog can be closed while its install runs: then only a toast is left to say it.
  const refusedIn = (dialog: Browsing, id: string) => (reason: string) => {
    if (openDialog.current === dialog) setRefusal({ id, reason })
    else showError(onHost(host, reason))
  }

  const hasListing = marketOn || recommended.length > 0
  const updates = updatesAvailable(plugins ?? [])
  const listed = new Set(recommended.map((entry) => entry.id))

  if (unreadable) return <div className="plugin-settings"><PluginRecordsUnreadable unreadable={unreadable} /></div>

  return (
    <div className="plugin-settings">
      <SettingsGroup>
        {hasListing && <SettingsRow
          label={marketOn ? t('PluginMarket.title') : t('PluginSettings.recommended')}
          description={marketOn ? t('PluginMarket.browseDescription') : t('PluginMarket.browseRecommendedDescription')}
          control={() => <button type="button" className="button" aria-haspopup="dialog" onClick={() => setBrowsing(marketOn ? 'market' : 'recommended')}>{t('PluginMarket.browse')}</button>} />}
        <SettingsRow
          label={t('PluginSettings.installFromElsewhere')}
          description={t('PluginSettings.installOtherDescription')}
          control={() => <button type="button" className="button" aria-haspopup="dialog" disabled={busy} onClick={() => setBrowsing('install')}>{t('PluginSettings.installButton')}</button>} />
        {allOffSupported && <SettingsRow label={t('PluginSettings.allOff')} description={t('PluginSettings.allOffDescription')} control={(labelId) => <Toggle labelId={labelId} checked={allOff} disabled={busy} onChange={(off) => {
          void run((connection) => connection.call('plugins.setAllOff', { off }).then((state) => { receivePluginsState(host, state); return state }), off ? t('PluginSettings.allTurnedOff') : t('PluginSettings.allTurnedOn'))
        }} />} />}
        {devSupported && <SettingsRow label={t('PluginDev.switch')} description={t('PluginDev.switchDescription')} control={(labelId) => <Toggle labelId={labelId} checked={devMode} disabled={busy} onChange={(on) => { void setChatSettings(host, { pluginDeveloperMode: on }) }} />} />}
        {devMode && <SettingsRow
          label={t('PluginDev.load')}
          description={t('PluginDev.loadDescription')}
          control={() => <button type="button" className="button" disabled={busy} onClick={() => {
            void pickPlugin(host, 'directory').then((path) => { if (path) void run((connection) => installDevAfterReview(connection, path), t('PluginDev.loaded')) })
          }}>{t('PluginDev.loadButton')}</button>} />}
      </SettingsGroup>
      {checkError && <p className="update-error" role="status">{t('Updates.checkFailed')} · {checkError}</p>}
      {statusAt('top') && <p className="settings-status" role="status" data-ok>{statusAt('top')}</p>}

      <section className="settings-subsection plugin-installed" aria-labelledby={`${ids}-installed`}>
        <div className="plugin-installed-head">
          <h3 id={`${ids}-installed`} className="settings-subsection-title">{t('PluginSettings.installedPlugins')}</h3>
          {plugins !== null && plugins.length > 0 && <span className="plugin-installed-summary muted">{updates > 0 ? t('PluginSettings.installedSummaryUpdates', { count: plugins.length, updates }) : t('PluginSettings.installedSummary', { count: plugins.length })}</span>}
          {plugins !== null && showInstalledSearch(plugins.length) && <input className="input" type="search" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t('PluginSettings.searchInstalled')} aria-label={t('PluginSettings.searchInstalled')} />}
          {updateCheckOn && <button type="button" className="button" disabled={checking || busy} onClick={() => { void checkMaintenanceUpdates(host, true); if (marketOn) void loadMarket(true) }}>{checking ? t('AppUpdate.checking') : t('AppUpdate.checkNow')}</button>}
        </div>
        <div className="settings-card">
          {plugins === null ? <p className="muted">{t('PluginSettings.loadingPlugins')}</p> : plugins.length === 0 ? <p className="muted">{t('PluginSettings.noPluginsInstalledYet')}</p> : rows.map((plugin: PluginInfo) => (
            <PluginInstalledRow key={plugin.id} plugin={plugin} pets={pets} busy={busy} marketOn={marketOn} accessOn={Boolean(rpc?.features.includes('plugin-access'))} devMode={devMode}
              updating={typeof pending === 'object' && pending?.pluginId === plugin.id} status={statusAt({ pluginId: plugin.id })}
              updatable={!plugin.dev && (plugin.origin.kind !== 'bundled' || listed.has(plugin.id))} run={run} />
          ))}
          {plugins !== null && plugins.length > 0 && rows.length === 0 && <div className="settings-filter-empty"><p>{t('PluginSettings.noMatchingPlugins')}</p><button type="button" className="button ghost" onClick={() => setFilter('')}>{t('SidebarSearch.clear')}</button></div>}
        </div>
      </section>
      <p className="settings-note plugin-agent-note">{t('PluginSettings.notAgentPlugins')}</p>
      <IntegrationHelp kind="source" />

      {browsing === 'market' && <PluginMarketDialog market={market} loading={marketLoading} installedIds={installedIds} ready={plugins !== null} busy={busy} installing={pending === 'market'} status={statusAt('market')} refusal={refusal}
        onLoad={(refresh) => { void loadMarket(refresh) }} onClose={closeBrowsing}
        onInstall={(entry: PluginMarketEntry) => { setRefusal(null); void run((connection) => installFromMarket(connection, entry), t('PluginSettings.pluginInstalled'), 'market', undefined, refusedIn('market', entry.id)) }} />}
      {browsing === 'recommended' && <PluginRecommendedDialog entries={recommended} plugins={plugins} busy={busy} refusal={refusal?.reason ?? null} onClose={closeBrowsing}
        onInstall={(entry) => { setRefusal(null); void run((connection) => connection.call('plugins.installRecommended', { id: entry.id }), t('PluginSettings.pluginInstalled'), 'top', undefined, refusedIn('recommended', entry.id)) }} />}
      {browsing === 'install' && <PluginInstallDialog busy={busy} installing={pending === 'top'} onClose={closeBrowsing}
        run={(action, message, done, onError) => run(action, message, 'top', done, onError)} />}
    </div>
  )
}
