import { useEffect, useRef, useState } from 'react'
import type { AccountCheckin, AgentAccount, AgentKind } from '@antumi/protocol'
import { t } from '../i18n'
import { accountCheckinStatus, claimAccountCheckin, nativeAccountCheckinStatus, refreshUsage, useCore, useHostKey } from '../core-store'
import { showError } from '../window-store'
import { canClaimCheckin, canRetryCheckin, checkinDayChanged, checkinOutcomeText, checkinStatusText } from '../account-checkin'
import { canOpenCheckinApp, openCheckinApp } from '../desktop-bridge'
import { agentLabel } from '../labels'
import { useNow } from '../usage-format'
import { useHostPlace } from '../host-place'
import { SettingsRow } from './SettingsControls'

export function AccountCheckinRow({ account }: { account: AgentAccount }) {
  const at = useHostPlace()
  const host = useHostKey()
  const { agent, id } = account
  const [status, setStatus] = useState<AccountCheckin | null>()
  const [claiming, setClaiming] = useState(false)
  const [feedback, setFeedback] = useState('')
  const now = useNow(60_000)
  const lifetime = useRef<AbortSignal>(null)
  const updates = useRef(0)
  useEffect(() => {
    const mounted = new AbortController()
    lifetime.current = mounted.signal
    return () => mounted.abort()
  }, [])

  // What core read or claimed for this account meanwhile (the daily claim, or another window), shown without asking again.
  const rpc = useCore((s) => s.rpc)
  useEffect(() => rpc?.on('accounts.checkinChanged', (changed) => {
    if (changed.agent !== agent || changed.id !== id) return
    updates.current++
    setStatus(changed.status)
  }), [rpc, agent, id])

  const reading = status === undefined || checkinDayChanged(status, now)
  useEffect(() => {
    if (!reading || claiming) return
    const signal = lifetime.current
    const before = updates.current
    setFeedback('')
    void accountCheckinStatus(host, agent, id).then((result) => {
      if (!signal?.aborted && updates.current === before) setStatus(result)
    })
  }, [agent, id, reading, claiming, host])

  const claim = async () => {
    const signal = lifetime.current
    setClaiming(true)
    setFeedback('')
    const result = await claimAccountCheckin(host, agent, id)
    if (signal?.aborted) return
    if (result && result.outcome !== 'failed') setStatus(result.status)
    setFeedback(checkinOutcomeText(result, agent, at))
    setClaiming(false)
  }

  const canClaim = canClaimCheckin(status, now)
  const canRetry = canRetryCheckin(status, now)
  const text = status === null ? t('AgentAccounts.checkinFailed') : checkinStatusText(status, now, agent, at)
  return (
    <SettingsRow
      label={t('AgentAccounts.checkinStatus')}
      description={<>
        {text}
        {!reading && feedback && <span className="account-checkin-feedback" role="status">{feedback}</span>}
      </>}
      control={() => canClaim
        ? <button type="button" className="button" disabled={claiming} onClick={() => void claim()}>{claiming ? t('AgentAccounts.checkinClaiming') : t('AgentAccounts.checkinClaim')}</button>
        : canRetry
          ? <button type="button" className="button ghost" onClick={() => setStatus(undefined)}>{t('AgentAccounts.checkinRetry')}</button>
          : null}
    />
  )
}

// Today's check-in of a single-account agent (Doubao): read only, never claimed here. When the day is
// open the user opens the app and checks in there.
export function NativeAccountCheckinRow({ agent }: { agent: AgentKind }) {
  const at = useHostPlace()
  const host = useHostKey()
  const [status, setStatus] = useState<AccountCheckin | null>()
  const [opening, setOpening] = useState(false)
  const now = useNow(60_000)
  const lifetime = useRef<AbortSignal>(null)
  useEffect(() => {
    const mounted = new AbortController()
    lifetime.current = mounted.signal
    return () => mounted.abort()
  }, [])

  const reading = status === undefined || checkinDayChanged(status, now)
  useEffect(() => {
    if (!reading) return
    const signal = lifetime.current
    void nativeAccountCheckinStatus(host, agent).then((result) => {
      if (!signal?.aborted) setStatus(result)
    })
  }, [agent, reading, host])

  // The day is checked in, or the app installed, outside Antumi: asked again when the user comes back to the window, the
  // balance with it once the day is done.
  const awaiting = status?.state === 'available' || status?.blocked === 'device-missing'
  useEffect(() => {
    if (!awaiting) return
    const signal = lifetime.current
    let asking = false
    const again = () => {
      if (asking) return
      asking = true
      void nativeAccountCheckinStatus(host, agent).then((result) => {
        asking = false
        if (signal?.aborted || !result || result.state === 'error') return
        setStatus(result)
        if (result.state === 'checked-in') void refreshUsage(host)
      })
    }
    window.addEventListener('focus', again)
    return () => window.removeEventListener('focus', again)
  }, [agent, awaiting, host])

  if (status?.state === 'unsupported' && status.blocked !== 'device-missing') return null

  const openApp = async () => {
    setOpening(true)
    try {
      if (!await openCheckinApp(agent)) showError(t('AgentAccounts.checkinOpenAppFailed', { value1: agentLabel(agent) }))
    } finally {
      setOpening(false)
    }
  }

  const base = status === null ? t('AgentAccounts.checkinFailed') : checkinStatusText(status, now, agent, at)
  const text = status?.state === 'available' ? `${base} · ${t('AgentAccounts.checkinReadOnlyHint', { value1: agentLabel(agent) })}` : base
  const canRetry = status !== undefined && (status === null || status.state === 'error')
  return (
    <SettingsRow
      label={t('AgentAccounts.checkinStatus')}
      description={text}
      control={() => status?.state === 'available'
        ? canOpenCheckinApp() && <button type="button" className="button" disabled={opening} onClick={() => void openApp()}>{t('AgentAccounts.checkinOpenApp', { value1: agentLabel(agent) })}</button>
        : canRetry
          ? <button type="button" className="button ghost" onClick={() => setStatus(undefined)}>{t('AgentAccounts.checkinRetry')}</button>
          : null}
    />
  )
}
