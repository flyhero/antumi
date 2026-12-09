import type { AccountCheckin, AccountCheckinClaim } from '@antumi/protocol'
import { t } from './i18n'

// What the account page says of the day's check-in. The day is the service's own, so a reading from yesterday is never shown as
// today's: it reads as still being checked until the new day's answer comes.
export function todayIn(timezone: string, at: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}

const fromAnotherDay = (status: AccountCheckin, now: number): boolean =>
  status.day !== null && status.timezone !== null && status.day !== todayIn(status.timezone, now)

function errorText(status: AccountCheckin): string {
  return status.error === 'auth-expired' ? t('AgentAccounts.checkinAuthExpired') : t('AgentAccounts.checkinFailed')
}

export function checkinStatusText(status: AccountCheckin | null, now: number): string {
  if (!status || fromAnotherDay(status, now)) return t('AgentAccounts.checkinReading')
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
    case 'error': return errorText(status)
  }
}

export function canClaimCheckin(status: AccountCheckin | null, now: number): boolean {
  return status !== null && !fromAnotherDay(status, now) && status.state === 'available'
}

export function canRetryCheckin(status: AccountCheckin | null, now: number): boolean {
  return status !== null && !fromAnotherDay(status, now) && status.state === 'error'
}

// What a claim answered, said at once before the row reads its new state: a success names the credit only where the service
// named one.
export function checkinOutcomeText(result: AccountCheckinClaim): string {
  switch (result.outcome) {
    case 'claimed':
      return result.credit === null ? t('AgentAccounts.checkinSucceeded') : t('AgentAccounts.checkinSucceededCredit', { value1: result.credit })
    case 'already-claimed': return t('AgentAccounts.checkinAlready')
    case 'not-eligible': return t('AgentAccounts.checkinNotEligible')
    case 'event-ended': return t('AgentAccounts.checkinEnded')
    case 'failed': return errorText(result.status)
  }
}
