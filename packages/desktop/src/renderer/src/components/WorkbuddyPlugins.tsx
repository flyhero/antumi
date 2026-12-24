import { t } from '../i18n'
import { useState } from 'react'
import { agentDescriptor, isAgentKind, type WorkbuddyPlugin } from '@antumi/protocol'
import { installWorkbuddyPlugin, uninstallWorkbuddyPlugin, useCore, useWorkbuddyPluginsSupported, workbuddyPlugins, useHostKey } from '../core-store'
import { setSettingsOpen } from '../window-store'

// The section asked for from Settings → Accounts: the skills page opens on its tab.
export const WORKBUDDY_PLUGINS_TAB = 'workbuddy-plugins' as const

// Whether the tab is offered: core installs plugins, and the command line that fetches the marketplaces
// is here. No account is needed to install, only to chat with what is installed.
export function useWorkbuddyPluginsTab(): boolean {
  const supported = useWorkbuddyPluginsSupported()
  const installed = useCore((s) => s.environment?.checks.some((check) => check.status !== 'missing' && isAgentKind(check.tool) && Boolean(agentDescriptor(check.tool).accountPlugins)) ?? false)
  return supported && installed
}

// WorkBuddy's plugins: the two marketplaces' listing (downloaded when asked, not on every visit), searchable, each with who made it,
// installed or removed one at a time. Installing asks first: a plugin is third-party code the agent runs.
export function WorkbuddyPlugins() {
  const host = useHostKey()
  const [plugins, setPlugins] = useState<WorkbuddyPlugin[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [query, setQuery] = useState('')
  const [installedOnly, setInstalledOnly] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  // The plugin whose install waits on the user's yes: it is third-party code.
  const [confirming, setConfirming] = useState<string | null>(null)
  const signedIn = useCore((s) => s.accounts?.accounts.some((account) => account.signedIn && Boolean(agentDescriptor(account.agent).accountPlugins)) ?? false)
  const load = async () => {
    setLoading(true)
    setFailed(false)
    try {
      const found = await workbuddyPlugins(host)
      if (found) setPlugins(found)
      else setFailed(true)
    } finally {
      setLoading(false)
    }
  }
  const change = async (plugin: WorkbuddyPlugin) => {
    if (busy) return
    setConfirming(null)
    setBusy(plugin.id)
    try {
      const done = plugin.installed ? await uninstallWorkbuddyPlugin(host, plugin.id) : await installWorkbuddyPlugin(host, plugin.id)
      if (done) setPlugins((current) => current?.map((each) => (each.id === plugin.id ? { ...each, installed: !plugin.installed } : each)) ?? current)
    } finally {
      setBusy(null)
    }
  }
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = (plugins ?? []).filter((plugin) => (!installedOnly || plugin.installed) && words.every((word) => `${plugin.name} ${plugin.description} ${plugin.author ?? ''} ${plugin.category ?? ''}`.toLowerCase().includes(word)))
  return (
    <div className="workbuddy-plugins">
      <p className="workbuddy-plugins-note">{t('WorkbuddyPlugins.intro')}</p>
      {!signedIn && <p className="workbuddy-plugins-note">{t('WorkbuddyPlugins.signInHint')}<button type="button" className="link-button" onClick={() => setSettingsOpen(true, 'accounts')}>{t('WorkbuddyPlugins.signIn')}</button></p>}
      {plugins === null
        ? <div className="workbuddy-plugins-toolbar"><button type="button" className="button" disabled={loading} onClick={() => void load()}>{loading ? t('WorkbuddyPlugins.loading') : t('WorkbuddyPlugins.load')}</button>{failed && <span className="settings-quota-note">{t('WorkbuddyPlugins.failed')}</span>}</div>
        : <>
          <div className="workbuddy-plugins-toolbar">
            <input className="input" type="search" aria-label={t('WorkbuddyPlugins.search')} placeholder={t('WorkbuddyPlugins.search')} value={query} onChange={(event) => setQuery(event.target.value)} />
            <label className="settings-inline-check"><input type="checkbox" checked={installedOnly} onChange={(event) => setInstalledOnly(event.target.checked)} />{t('WorkbuddyPlugins.installedOnly')}</label>
          </div>
          {shown.length === 0 ? <p className="settings-quota-note">{t('WorkbuddyPlugins.none')}</p> : <ul className="workbuddy-plugin-list">
            {shown.map((plugin) => <li key={plugin.id}>
              <div className="settings-row">
                <div className="settings-row-text">
                  <span className="settings-row-label">{plugin.name}{plugin.version ? <span className="agent-row-pill">{plugin.version}</span> : null}{plugin.installed ? <span className="environment-pill" data-level="ok">{t('InstalledAgentsSettings.installed')}</span> : null}</span>
                  <p className="settings-row-description">{plugin.description}</p>
                  <p className="settings-quota-note">{plugin.author ? t('WorkbuddyPlugins.by', { value1: plugin.author }) : t('WorkbuddyPlugins.unknownAuthor')} · {plugin.marketplace}</p>
                </div>
                <button type="button" className={plugin.installed ? 'button ghost' : 'button'} disabled={busy !== null} onClick={() => plugin.installed ? void change(plugin) : setConfirming(plugin.id)}>{plugin.installed ? t('WorkbuddyPlugins.uninstall') : t('WorkbuddyPlugins.install')}</button>
              </div>
              {confirming === plugin.id && !plugin.installed && <div className="account-remove-confirm">
                <p>{plugin.author ? t('WorkbuddyPlugins.confirm', { value1: plugin.name, value2: plugin.author }) : t('WorkbuddyPlugins.confirmUnknownAuthor', { value1: plugin.name })}</p>
                <button type="button" className="button" disabled={busy !== null} onClick={() => void change(plugin)}>{t('WorkbuddyPlugins.install')}</button>
                <button type="button" className="button ghost" disabled={busy !== null} onClick={() => setConfirming(null)}>{t('ChatCommandSettings.cancel')}</button>
              </div>}
            </li>)}
          </ul>}
        </>}
    </div>
  )
}
