import { useEffect, useRef, type ReactNode } from 'react'
import type { ConnectedHost, HostKey } from '../../../shared/backend-location'
import { hostLabel, hostLevel, hostStatus } from '../backend-location-labels'
import { chooseConfigurationHost } from '../front-host'
import { answers, useChoosesHost, useHostsToChoose } from '../host-choice'
import { hostName, useHostLinks, useInterruptedHosts } from '../host-links'
import { useHostKey, useHosts } from '../host-scope'
import { t } from '../i18n'
import { findPluginPage } from '../plugin-pages'
import { labelValue } from '../text-punctuation'
import { openPluginPage } from '../window-store'
import { PickerShell, type PickerSize } from './ChatPicker'
import { Mark } from './HostMark'
import { CheckIcon } from './icons'
import { HostIcon } from './HostIcon'
import './host-picker.css'

// Which computer a page or a form is about: the same small control wherever one is chosen, with what
// each stands at. Nothing with fewer than two to choose from.
export function HostPicker({ value, onChange, label = t('HostMark.computer'), among, upOnly = false, automatic = false, disabled = false, title, align = 'start', placement = 'below', size, id }: {
  // Null: automatic, where that is offered.
  value: HostKey | null
  onChange: (host: HostKey | null) => void
  label?: string
  // The hosts it can be about, where that is not every one switched on.
  among?: (host: HostKey) => boolean
  // Whether only one that answers can be chosen, as for something that starts there.
  upOnly?: boolean
  automatic?: boolean
  disabled?: boolean
  title?: string
  align?: 'start' | 'end'
  placement?: 'above' | 'below'
  size?: PickerSize
  id?: string
}) {
  const all = useHostsToChoose()
  useHostLinks((links) => links)
  const hosts = among ? all.filter(({ key }) => among(key)) : all
  if (all.length < 2 || hosts.length < 2) return null
  const chosen = all.find(({ key }) => key === value)
  const name = chosen ? hostName(chosen.key) : t('HostChoice.automatic')
  return (
    <PickerShell
      id={id}
      kind="host"
      label={label}
      spoken={`${labelValue(label, name)}${chosen ? ` · ${hostStatus(chosen)}` : ''}`}
      disabled={disabled}
      title={title ?? (chosen ? `${hostLabel(chosen)} · ${hostStatus(chosen)}` : undefined)}
      align={align}
      placement={placement}
      size={size}
      value={<>{chosen && <StateDot host={chosen} />}{name}</>}
    >
      {(close) => {
        const pick = (host: HostKey | null) => {
          close()
          if (host !== value) onChange(host)
        }
        return (
          <>
            <div className="chat-picker-heading">{label}</div>
            {automatic && (
              <button type="button" role="menuitemradio" aria-checked={value === null} className="menu-item chat-picker-item" onClick={() => pick(null)}>
                <span className="chat-picker-item-text"><span className="chat-picker-item-label">{t('HostChoice.automatic')}</span></span>
                {value === null && <span className="menu-check"><CheckIcon /></span>}
              </button>
            )}
            {hosts.map((host) => (
              <button key={host.key} type="button" role="menuitemradio" aria-checked={host.key === value} className="menu-item chat-picker-item" disabled={upOnly && !answers(host)} onClick={() => pick(host.key)}>
                <span className="chat-picker-icon" aria-hidden="true"><HostIcon kind={host.location.kind} /></span>
                <span className="chat-picker-item-text">
                  <span className="chat-picker-item-label" title={hostLabel(host)}>{hostName(host.key)}</span>
                  <span className="agent-status" data-level={hostLevel(host)}><span className="agent-status-dot" aria-hidden="true" />{hostStatus(host)}</span>
                </span>
                {host.key === value && <span className="menu-check"><CheckIcon /></span>}
              </button>
            ))}
          </>
        )
      }}
    </PickerShell>
  )
}

function StateDot({ host }: { host: ConnectedHost }) {
  return <span className="agent-status host-picker-state" data-level={hostLevel(host)} aria-hidden="true"><span className="agent-status-dot" /></span>
}

// A page is drawn anew on the host chosen, its picker with it: the new one takes the focus the old had.
let refocus = false

// On the pages that show one host's settings, agents or worktrees at a time: what is chosen on one of
// them holds on the next.
export function ConfigurationHostPicker({ onChoose, align, size }: { onChoose?: (host: HostKey) => void; align?: 'start' | 'end'; size?: PickerSize }) {
  const host = useHostKey()
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (refocus) box.current?.querySelector('button')?.focus()
    refocus = false
  }, [])
  if (!useChoosesHost()) return null
  return (
    <span ref={box} className="configuration-host">
      <HostPicker value={host} align={align} size={size} onChange={(next) => {
        if (!next) return
        refocus = true
        onChoose?.(next)
        chooseConfigurationHost(next)
      }} />
    </span>
  )
}

// Whose the settings or the editor under a title are, this computer's named too: there it must not be
// guessed. By the same rule as the choice, so it is there while the others are still connecting.
export function ConfigurationHostMark({ id }: { id?: string }) {
  const host = useHostKey()
  const interrupted = useInterruptedHosts()(host)
  if (!useChoosesHost()) return null
  return <span id={id} className="configuration-mark"><span className="visually-hidden">{t('HostMark.computer')} </span><Mark host={host} interrupted={interrupted} /></span>
}

// The title of an editor, which is of one host and offers no other.
export function NamedTitle({ id, children }: { id?: string; children: ReactNode }) {
  const several = useChoosesHost()
  const title = <h2 id={id}>{children}</h2>
  return several ? <div className="hosted-title">{title}<ConfigurationHostMark /></div> : title
}

// A page's title with the choice of host beside it.
export function HostedTitle({ children }: { children: ReactNode }) {
  const several = useChoosesHost()
  return several ? <div className="hosted-title"><h2>{children}</h2><ConfigurationHostPicker /></div> : <h2>{children}</h2>
}

// Over a plugin's page that more than one host has: the same page of another of them.
export function PluginPageHostPicker({ plugin, page }: { plugin: string; page: string }) {
  const host = useHostKey()
  const having = useHosts((s) => findPluginPage(s.plugins, { plugin, page }) !== null).filter(({ value }) => value).map((each) => each.host)
  if (!useChoosesHost() || having.length < 2) return null
  return (
    <div className="plugin-page-host">
      <HostPicker value={host} among={(key) => having.includes(key)} upOnly onChange={(next) => {
        if (!next) return
        chooseConfigurationHost(next)
        openPluginPage(next, plugin, page)
      }} />
    </div>
  )
}
