import type { AccountCheckin, AccountCheckinClaim } from '@antumi/protocol'
import { t } from './i18n'

export function todayIn(timezone: string, at: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}

export function checkinDayChanged(status: AccountCheckin | null | undefined, now: number): boolean {
  return Boolean(status?.day && status.timezone && status.day !== todayIn(status.timezone, now))
}

function withErrorCodes(message: string, status: AccountCheckin): string {
  const codes = [
    status.httpStatus === undefined ? null : `HTTP ${status.httpStatus}`,
    status.serviceCode === undefined ? null : t('AgentAccounts.checkinServiceCode', { value1: status.serviceCode })
  ].filter(Boolean)
  return codes.length ? t('AgentAccounts.checkinErrorDetails', { value1: message, value2: codes.join(' · ') }) : message
}

export function checkinStatusText(status: AccountCheckin | null | undefined, now: number): string {
  if (!status || checkinDayChanged(status, now)) return t('AgentAccounts.checkinReading')
  switch (status.state) {
    case 'checked-in':
      return status.streakDays === null
        ? t('AgentAccounts.checkinCheckedIn')
        : `${t('AgentAccounts.checkinCheckedIn')} · ${t('AgentAccounts.checkinStreak', { value1: status.streakDays })}`
    case 'available': return t('AgentAccounts.checkinAvailable')
    case 'not-eligible': return t('AgentAccounts.checkinNotEligible')
    case 'ended': return t('AgentAccounts.checkinEnded')
    case 'unsupported': return t('AgentAccounts.checkinUnsupported')
    case 'missing': return t('AgentAccounts.checkinMissing')
    case 'error': return withErrorCodes(t(status.error === 'auth-expired' ? 'AgentAccounts.checkinAuthExpired' : 'AgentAccounts.checkinFailed'), status)
  }
}

export function canClaimCheckin(status: AccountCheckin | null | undefined, now: number): boolean {
  return status?.state === 'available' && !checkinDayChanged(status, now)
}

export function canRetryCheckin(status: AccountCheckin | null | undefined, now: number): boolean {
  return (status === null || status?.state === 'error') && !checkinDayChanged(status, now)
}

export function checkinOutcomeText(result: AccountCheckinClaim | null): string {
  if (!result) return t('AgentAccounts.checkinClaimFailed')
  switch (result.outcome) {
    case 'claimed':
      return result.credit === null ? t('AgentAccounts.checkinSucceeded') : t('AgentAccounts.checkinSucceededCredit', { value1: result.credit })
    case 'already-claimed': return t('AgentAccounts.checkinAlready')
    case 'not-eligible': return t('AgentAccounts.checkinNotEligible')
    case 'event-ended': return t('AgentAccounts.checkinEnded')
    case 'failed': return withErrorCodes(t(result.status.error === 'auth-expired' ? 'AgentAccounts.checkinClaimExpired' : 'AgentAccounts.checkinClaimFailed'), result.status)
  }
}
