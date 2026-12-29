import type { ReactElement } from 'react'
import { openPluginPage, useWindow } from '../window-store'
import { useConfigurationHost } from '../front-host'
import { HostScope, useHosts } from '../host-scope'
import { t, useLocale } from '../i18n'
import { usePluginBadges } from '../plugin-badges'
import { availablePluginPages, pluginPageLabel } from '../plugin-pages'
import { inboxLocked } from '../sidebar-entries'
import { CountBadge } from './CountBadge'
import { InboxEntry } from './InboxEntry'
import { PluginIconMark } from './PluginIconMark'
import { RoutinesEntry } from './RoutinesEntry'
import type { HostKey } from '../../../shared/backend-location'

type Entry = ReturnType<typeof availablePluginPages>[number] & { host: HostKey }

// Both sidebars use the same order. Keep the first occurrence's place, but take everything about
// the page (including its position and badge) from the host a click opens.
export function SidebarPageEntries() {
  const inbox = useHosts((s) => inboxLocked(s.sources)).some(({ value }) => value)
  const pages = useHosts((s) => s.rpc?.features.includes('plugin-pages') ? s.plugins : null)
  const wanted = useConfigurationHost()
  const entries = new Map<string, Entry>()
  for (const { host, value } of pages) {
    for (const entry of availablePluginPages(value)) {
      const key = `${entry.plugin}/${entry.page}`
      if (!entries.has(key) || host === wanted) entries.set(key, { ...entry, host })
    }
  }
  const afterInbox: ReactElement[] = []
  const regular: ReactElement[] = []
  for (const [key, entry] of entries) {
    const group = inbox && entry.info.sidebarPosition === 'after-inbox' ? afterInbox : regular
    group.push(<HostScope key={`${entry.host}/${key}`} host={entry.host}><PluginPageEntry entry={entry} /></HostScope>)
  }
  return <>{inbox && <InboxEntry />}{afterInbox}<RoutinesEntry />{regular}</>
}

function PluginPageEntry({ entry }: { entry: Entry }) {
  const { host, plugin, page, info, version } = entry
  const open = useWindow((s) => s.section === 'plugin' && !s.settingsOpen && !s.marketOpen && !s.overviewOpen && !s.inboxOpen && !s.worktreesOpen && !s.routinesOpen ? s.pluginPage : null)
  const label = pluginPageLabel(info, useLocale((s) => s.language))
  const badge = usePluginBadges((s) => s.pages.get(`${plugin}/${page}`))
  const value = badge?.version === version ? badge.value : null
  const name = value === 'error' ? t('PluginPage.badgeError', { label }) : value ? t('PluginPage.badgeCount', { label, count: value }) : label
  return <button type="button" className="inbox-entry sidebar-plugin-page" aria-current={open?.host === host && open.plugin === plugin && open.page === page}
    aria-label={name} title={name} onClick={() => openPluginPage(host, plugin, page)}>
    <PluginIconMark icon={info.icon} />
    <span className="sidebar-navigation-label">{label}</span>
    {value === 'error'
      ? <span className="inbox-entry-alert" aria-hidden="true">!</span>
      : <CountBadge count={value ?? 0} displayMax={999} aria-hidden="true" />}
  </button>
}
