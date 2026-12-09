import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountCheckin, AgentAccount } from '@antumi/protocol'
import { t } from '../i18n'
import { accountCheckinStatus, claimAccountCheckin, useAccountCheckinStatusSupported } from '../core-store'
import { canClaimCheckin, canRetryCheckin, checkinOutcomeText, checkinStatusText, todayIn } from '../account-checkin'
import { useNow } from '../usage-format'
import { SettingsRow } from './SettingsControls'

// What a reading belongs to: the token it was taken with. A token replaced in the same slot (another user, or none) never keeps the
// previous account's answer on the page.
type CheckinView = { identity: number | null; status: AccountCheckin | null; loaded: boolean; feedback: string | null }
// A request is just as tied to the token it was started for: one still out for a replaced token must not disable, or later release,
// the next account's button.
type CheckinBusy = { identity: number | null; kind: 'reading' | 'claiming' }

// Today's check-in on the account the service has one for: its state, and the button that claims it. The answer comes from the
// service, so a missing token, no check-in on this edition, an ended activity and a failed read each read as themselves.
export function AccountCheckinRow({ account }: { account: AgentAccount }) {
  const supported = useAccountCheckinStatusSupported()
  const identity = account.creditsUpdatedAt ?? null
  const [view, setView] = useState<CheckinView | null>(null)
  const [busy, setBusy] = useState<CheckinBusy | null>(null)
  const now = useNow(60_000)
  const identityRef = useRef(identity)
  useEffect(() => {
    identityRef.current = identity
  }, [identity])
  const busyKind = busy?.identity === identity ? busy.kind : null
  const shown = view?.identity === identity ? view : null
  const status = shown?.status ?? null
  const loaded = shown?.loaded ?? false
  const feedback = shown?.feedback ?? null
  const load = useCallback(async () => {
    const asked = identity
    const found = await accountCheckinStatus(account.agent, account.id)
    if (identityRef.current !== asked) return
    setView({ identity: asked, status: found, loaded: true, feedback: null })
  }, [account.agent, account.id, identity])
  // A token given, taken away, replaced with another user's, or the auto-claim switch moved asks the service again.
  useEffect(() => {
    if (supported) void load()
  }, [supported, load, account.credits, account.checkin])
  // Settings left open across the service's midnight: yesterday's answer is not today's.
  useEffect(() => {
    if (!supported || !status?.day || !status.timezone || status.day === todayIn(status.timezone, now)) return
    void load()
  }, [supported, status, now, load])
  if (!supported) return null
  const claim = async () => {
    const asked = identity
    setBusy({ identity: asked, kind: 'claiming' })
    setView((current) => (current?.identity === asked ? { ...current, feedback: null } : current))
    try {
      const result = await claimAccountCheckin(account.agent, account.id)
      if (identityRef.current !== asked) return
      if (result) setView({ identity: asked, status: result.status, loaded: true, feedback: checkinOutcomeText(result) })
      else setView((current) => (current?.identity === asked ? { ...current, feedback: t('AgentAccounts.checkinFailed') } : current))
    } finally {
      setBusy((current) => (current?.identity === asked ? null : current))
    }
  }
  const retry = async () => {
    const asked = identity
    setBusy({ identity: asked, kind: 'reading' })
    setView((current) => (current?.identity === asked ? { ...current, feedback: null } : current))
    try {
      await load()
    } finally {
      setBusy((current) => (current?.identity === asked ? null : current))
    }
  }
  const canClaim = canClaimCheckin(status, now)
  const canRetry = canRetryCheckin(status, now)
  const text = loaded && status === null ? t('AgentAccounts.checkinFailed') : checkinStatusText(status, now)
  return (
    <SettingsRow
      label={t('AgentAccounts.checkinStatus')}
      description={<>
        {busyKind === 'reading' ? t('AgentAccounts.checkinReading') : text}
        {feedback && <span className="account-checkin-feedback" role="status" data-outcome={feedback}>{feedback}</span>}
      </>}
      control={() => canClaim
        ? <button type="button" className="button" disabled={busyKind !== null} onClick={() => void claim()}>{busyKind === 'claiming' ? t('AgentAccounts.checkinClaiming') : t('AgentAccounts.checkinClaim')}</button>
        : canRetry
          ? <button type="button" className="button ghost" disabled={busyKind !== null} onClick={() => void retry()}>{t('AgentAccounts.checkinRetry')}</button>
          : null}
    />
  )
}
