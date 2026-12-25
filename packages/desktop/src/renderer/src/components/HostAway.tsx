import { Activity, useEffect, useRef, type ReactNode } from 'react'
import { create } from 'zustand'
import type { ConnectedHost, HostKey } from '../../../shared/backend-location'
import { hostLevel, hostStatus, useHostOf } from '../backend-location-labels'
import { useBackendLocation } from '../backend-location-state'
import { answers, useChoosesHost } from '../host-choice'
import { hostName } from '../host-links'
import { useCore, useHostKey } from '../host-scope'
import { t } from '../i18n'
import { setSettingsOpen } from '../window-store'
import { WarningIcon } from './icons'
import { StatusDot } from './RowStatus'
import { SettingsRow } from './SettingsControls'

// The host of this page where it cannot be asked for what the page shows; null where it can, and with
// one host, whose own notices say so.
export function useHostAway(): ConnectedHost | null {
  const host = useHostOf(useHostKey())
  // The connection goes before the store says it is being made again.
  const connected = useCore((s) => s.connection === 'connected' && s.rpc !== null)
  return useChoosesHost() && host && !(connected && answers(host)) ? host : null
}

// To its row in 运行位置, which says what went wrong and tries again.
export function SeeHost({ host, className = 'button' }: { host: HostKey; className?: string }) {
  const show = () => {
    useBackendLocation.setState({ open: host })
    setSettingsOpen(true, 'backend-location')
  }
  return <button type="button" className={className} onClick={show}>{t('BackendLocation.see')}</button>
}

// How it stands, and the way to its row in 运行位置, where what can be done about it is.
export function HostAway() {
  const host = useHostAway()
  if (!host) return null
  const name = hostName(host.key)
  const text = host.mismatch ? t('HostChoice.awayMismatch', { host: name })
    : host.state === 'starting' || host.state === 'up' ? t('HostChoice.awayStarting', { host: name })
    : t('HostChoice.away', { host: name })
  // Up as a computer, with its Antumi not answering this window yet: still connecting, to the user.
  const stands: ConnectedHost = host.state === 'up' && !host.mismatch ? { ...host, state: 'starting' } : host
  return (
    <div className="settings-card host-away" role="status">
      <SettingsRow
        label={name}
        description={text}
        control={() => <><StatusDot status={{ text: hostStatus(stands), level: hostLevel(stands) }} /><SeeHost host={host.key} /></>}
      />
    </div>
  )
}

// In an editor of something kept on a host that went out of reach while it was open: what is typed
// stays, and is saved once the host is back.
export function EditorAway() {
  const host = useHostAway()
  return host && <p className="out-of-reach-notice editor-away" role="status"><WarningIcon />{t('HostChoice.editorAway', { host: hostName(host.key) })}{host.state === 'failed' && <SeeHost host={host.key} className="link-button" />}</p>
}

// What a host last said while it could be asked, so an editor open on it keeps its parts, and what is
// typed in them, while it is away.
export function useLastReached<T>(value: T): T {
  const away = useHostAway() !== null
  const last = useRef(value)
  if (!away) last.current = value
  return last.current
}

// How many editors are open on the settings page, which leaves one in view while its host is away
// rather than put how the host stands in its place.
const useOpenEditors = create<number>()(() => 0)
export const useEditorOpen = (): boolean => useOpenEditors((open) => open > 0)
export function useKeepsInView(): void {
  useEffect(() => {
    useOpenEditors.setState((open) => open + 1, true)
    return () => useOpenEditors.setState((open) => open - 1, true)
  }, [])
}

// The rows of the computer chosen, on a page that has this one's too. While it is out of reach how it
// stands is said in their place, and the rest of the page stays; they come back with what was typed in
// them. `quiet`: for more of them on a page that has said so once.
export function ChosenComputersRows({ quiet = false, children }: { quiet?: boolean; children: ReactNode }) {
  const several = useChoosesHost()
  const away = useHostAway() !== null
  const editing = useEditorOpen()
  const reached = useRef(false)
  if (!away) reached.current = true
  if (!several) return children
  const hidden = away && !(editing && reached.current)
  return (
    <>
      {hidden && !quiet && <HostAway />}
      <Activity mode={hidden ? 'hidden' : 'visible'}>{reached.current && children}</Activity>
    </>
  )
}
