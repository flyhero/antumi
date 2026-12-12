import { useEffect, useRef, useState } from 'react'
import type { AccountCheckin, AgentAccount } from '@antumi/protocol'
import { t } from '../i18n'
import { accountCheckinStatus, claimAccountCheckin } from '../core-store'
import { canClaimCheckin, canRetryCheckin, checkinDayChanged, checkinOutcomeText, checkinStatusText } from '../account-checkin'
import { useNow } from '../usage-format'
import { SettingsRow } from './SettingsControls'

export function AccountCheckinRow({ account }: { account: AgentAccount }) {
  const { agent, id } = account
  const [status, setStatus] = useState<AccountCheckin | null>()
  const [claiming, setClaiming] = useState(false)
  const [feedback, setFeedback] = useState('')
  const now = useNow(60_000)
  const lifetime = useRef<AbortSignal>(null)
  useEffect(() => {
    const mounted = new AbortController()
    lifetime.current = mounted.signal
    return () => mounted.abort()
  }, [])

  const reading = status === undefined || checkinDayChanged(status, now)
  useEffect(() => {
    if (!reading || claiming) return
    const signal = lifetime.current
    setFeedback('')
    void accountCheckinStatus(agent, id).then((result) => {
      if (!signal?.aborted) setStatus(result)
    })
  }, [agent, id, reading, claiming])

  const claim = async () => {
    const signal = lifetime.current
    setClaiming(true)
    setFeedback('')
    const result = await claimAccountCheckin(agent, id)
    if (signal?.aborted) return
    if (result && result.outcome !== 'failed') setStatus(result.status)
    setFeedback(checkinOutcomeText(result, agent))
    setClaiming(false)
  }

  const canClaim = canClaimCheckin(status, now)
  const canRetry = canRetryCheckin(status, now)
  const text = status === null ? t('AgentAccounts.checkinFailed') : checkinStatusText(status, now, agent)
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
