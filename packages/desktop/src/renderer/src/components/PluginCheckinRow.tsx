import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import type { PluginCheckin, RpcConnection } from '@antumi/protocol'
import { perform, useCore, useHostKey, usePerform } from '../core-store'
import { openHostSettings } from '../front-host'
import { t } from '../i18n'
import { checkinLook, checkinOn, receivePluginCheckins, usePluginCheckins, type CheckinAction } from '../plugin-checkins'
import type { ShownPluginQuota } from '../plugin-quotas'
import { Spinner } from './Spinner'
import type { HostKey } from '../../../shared/backend-location'
import { useHostPlace } from '../host-place'

const ACTIONS = { enable: 'PluginCheckin.enable', claim: 'PluginCheckin.claim', inspect: 'PluginCheckin.inspect' } as const satisfies Record<CheckinAction, string>

// A key held down presses a button again and again, or the one that takes its place.
export function ignoreHeldKey(event: KeyboardEvent): void {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
}

// The daily check-in of a plugin's quota, under its balance: in the status bar's card and in the
// settings alike. actions: false while the card is only hovered.
export function PluginCheckinRow({ quota, checkin, place, actions = true, onManage }: { quota: ShownPluginQuota; checkin: PluginCheckin; place: 'card' | 'settings'; actions?: boolean; onManage?: () => void }) {
  const at = useHostPlace()
  const host = useHostKey()
  const perform = usePerform()
  const { plugin, id, dayEndsAt, revision } = checkin
  const row = useRef<HTMLDivElement>(null)
  const noteId = useId()
  const connected = useCore((s) => s.connection === 'connected')
  // The consent being asked for, as it was when asked: what it is for changing takes the question back.
  const [asking, setAsking] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const look = checkinLook(checkin, quota.identity, Date.now(), at)
  const confirming = actions && look.action === 'enable' && asking === revision

  const run = async (call: (rpc: RpcConnection) => Promise<unknown>) => {
    // The button pressed is about to go, and the focus with it.
    row.current?.focus()
    setAsking(null)
    setError(null)
    setWorking(true)
    const done = await perform(call, setError)
    // Refused as out of date, perhaps: with what it is now, the next press can be right.
    if (done === null) await reload(host)
    setWorking(false)
  }
  const inspect = (force: boolean) => run((rpc) => rpc.call('plugins.inspectCheckin', { plugin, id, force }))
  const press = (action: CheckinAction) => {
    if (action === 'enable') { row.current?.focus(); setError(null); setAsking(revision) }
    else if (action === 'inspect') void inspect(true)
    else void run((rpc) => rpc.call('plugins.claimCheckin', { plugin, id, revision, operation: crypto.randomUUID() }))
  }
  const turn = (mode: 'manual' | 'off') => void run((rpc) => rpc.call('plugins.setCheckin', { plugin, id, mode, revision }))

  // Opened to be used: a look, which core answers from the last one if that is recent.
  const lookNow = place === 'card' && actions && connected && checkinOn(checkin)
  useEffect(() => {
    if (lookNow) void perform((rpc) => rpc.call('plugins.inspectCheckin', { plugin, id }), () => {})
  }, [lookNow, plugin, id, perform])
  const revealed = usePluginCheckins((s) => place === 'settings' && s.revealed === quota.key)
  useEffect(() => {
    if (!revealed) return
    // After the settings have scrolled to the section's top.
    const frame = requestAnimationFrame(() => {
      row.current?.scrollIntoView({ block: 'center' })
      row.current?.focus({ preventScroll: true })
      usePluginCheckins.of(host).setState({ revealed: null })
    })
    return () => cancelAnimationFrame(frame)
  }, [revealed, host])
  // The day ends while this is on screen, or ended before it was.
  useEffect(() => {
    if (!connected) return
    const timer = setTimeout(() => void reload(host), Math.max(0, dayEndsAt - Date.now()) + 50)
    return () => clearTimeout(timer)
  }, [connected, dayEndsAt, host])

  return (
    <div ref={row} className="plugin-checkin" data-place={place} role="group" aria-label={t('PluginCheckin.of', { name: quota.name })} tabIndex={-1}>
      <div className="plugin-checkin-line">
        <span className="plugin-checkin-label">{t('PluginCheckin.title')}</span>
        <span className="plugin-checkin-status" role="status" data-tone={look.tone}>
          {(checkin.busy || working) && <Spinner />}
          {[look.status, ...look.facts].join(' · ')}
        </span>
        {actions && look.action && !confirming && (
          <button type="button" className={look.action === 'claim' ? 'button primary' : 'button'} disabled={!connected || working} onKeyDown={ignoreHeldKey} onClick={() => { if (look.action) press(look.action) }}>{t(ACTIONS[look.action])}</button>
        )}
      </div>
      {look.message && <p className="plugin-checkin-note">{look.message}</p>}
      {error && <p className="plugin-checkin-note" role="alert" data-failed>{error}</p>}
      {confirming && <>
        <p className="plugin-checkin-note" id={noteId}>{t('PluginCheckin.enableNote', { plugin: quota.pluginName, quota: quota.name })}</p>
        <div className="plugin-checkin-actions">
          <button type="button" className="button primary" aria-describedby={noteId} disabled={!connected || working} onKeyDown={ignoreHeldKey} onClick={() => turn('manual')}>{t('PluginCheckin.enable')}</button>
          <button type="button" className="button" onKeyDown={ignoreHeldKey} onClick={() => { row.current?.focus(); setAsking(null) }}>{t('ChatCommandSettings.cancel')}</button>
        </div>
      </>}
      {place === 'card' ? (
        <div className="plugin-checkin-line plugin-checkin-origin">
          <span>{t('PluginOriginPill.fromPlugin', { name: quota.pluginName })}</span>
          {actions && <button type="button" className="link-button" onClick={() => { onManage?.(); usePluginCheckins.of(host).setState({ revealed: quota.key }); openHostSettings(host, 'usage') }}>{t('PluginCheckin.manage')}</button>}
        </div>
      ) : checkin.phase !== 'off' && (
        <button type="button" className="link-button plugin-checkin-off" disabled={!connected || working} onKeyDown={ignoreHeldKey} onClick={() => turn('off')}>{t('PluginCheckin.turnOff')}</button>
      )}
    </div>
  )
}

async function reload(host: HostKey): Promise<void> {
  const listed = await perform(host, (rpc) => rpc.call('plugins.checkins', {}), () => {})
  if (listed) receivePluginCheckins(host, listed.checkins)
}

export function useQuotaCheckin(quota: Pick<ShownPluginQuota, 'plugin' | 'id'> | undefined): PluginCheckin | undefined {
  return usePluginCheckins((s) => quota && s.checkins.find((checkin) => checkin.plugin === quota.plugin && checkin.quota === quota.id))
}
