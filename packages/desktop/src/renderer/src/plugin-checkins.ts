import type { PluginCheckin, PluginCheckinPhase } from '@antumi/protocol'
import { HERE } from './host-place'
import { getLanguage, t, type MessageKey } from './i18n'
import { createPerHostStore } from './per-host-store'
import type { HostKey } from '../../shared/backend-location'

export const PLUGIN_CHECKINS_FEATURE = 'plugin-checkins'

// The check-ins of plugins' quotas, as core last sent them: it always sends them all.
// revealed: the quota (ShownPluginQuota.key) whose row the settings are to open at, until they have.
export const usePluginCheckins = createPerHostStore<{ checkins: readonly PluginCheckin[]; revealed: string | null }>(() => ({ checkins: [], revealed: null }))
export const receivePluginCheckins = (host: HostKey, checkins: readonly PluginCheckin[]): void => usePluginCheckins.of(host).setState({ checkins })

// What can be pressed: turn it on (asked about first), claim, or only look it up.
export type CheckinAction = 'enable' | 'claim' | 'inspect'
// problem: something for the user to see to. done: today's is in.
export type CheckinLook = { status: string; tone?: 'done' | 'problem'; action?: CheckinAction; facts: string[]; message?: string }

const STATUS = {
  off: 'PluginCheckin.off', changed: 'PluginCheckin.changedDeclaration', identity: 'PluginCheckin.identity', unchecked: 'PluginCheckin.unchecked', available: 'PluginCheckin.available', done: 'PluginCheckin.done',
  inactive: 'PluginCheckin.inactive', ineligible: 'PluginCheckin.ineligible', needs_action: 'PluginCheckin.needsAction', unknown: 'PluginCheckin.unknown', pending: 'PluginCheckin.pending', failed: 'PluginCheckin.failed'
} as const satisfies Record<PluginCheckinPhase, MessageKey>
const PROBLEM = {
  'request-failed': 'PluginCheckin.requestFailed', 'day-end': 'PluginCheckin.dayEnd', clock: 'PluginCheckin.clock', records: 'PluginCheckin.records'
} as const satisfies Record<NonNullable<PluginCheckin['problem']>, MessageKey>

// Consent is not today's: it stands from one day to the next.
const standing = (phase: PluginCheckinPhase) => phase === 'off' || phase === 'changed'

// Whether the plugin may be asked, with nothing more agreed to.
export const checkinOn = ({ phase }: PluginCheckin): boolean => !standing(phase)

// What to say and offer beside a reading of the account `identity`. Nothing said of a day that has
// ended is kept, and nothing is offered for another account than the one whose balance is shown.
export function checkinLook(checkin: PluginCheckin, identity: string | undefined, now: number, at = HERE): CheckinLook {
  const matches = identity !== undefined && identity === checkin.identity
  const over = now >= checkin.dayEndsAt
  const phase = standing(checkin.phase) ? checkin.phase : !matches ? 'identity' : over ? 'unchecked' : checkin.phase
  if (checkin.busy && !standing(phase)) return { status: t(checkin.busy === 'claim' ? 'PluginCheckin.claiming' : 'PluginCheckin.inspecting'), facts: [] }
  const today = phase === checkin.phase && !standing(phase) && phase !== 'identity'
  const facts = !today ? [] : [
    ...(checkin.streakDays ? [t('PluginCheckin.streak', { count: checkin.streakDays })] : []),
    ...(checkin.reward ? [t('PluginCheckin.reward', { amount: checkin.reward.amount.toLocaleString(getLanguage()), unit: checkin.reward.unit })] : [])
  ]
  const said = { facts, ...(today && checkin.message ? { message: checkin.message } : {}) }
  if (standing(phase)) {
    if (!matches) return { ...said, status: t('PluginCheckin.identity') }
    return { ...said, status: t(phase === 'changed' && checkin.changed === 'account' ? 'PluginCheckin.changedAccount' : STATUS[phase]), action: 'enable', ...(phase === 'changed' ? { tone: 'problem' as const } : {}) }
  }
  if (phase === 'identity') return { ...said, status: t('PluginCheckin.identity'), tone: 'problem' }
  const problem = today ? checkin.problem : undefined
  if (phase === 'available') {
    if (problem === 'request-failed') return { ...said, status: t('PluginCheckin.notSent'), tone: 'problem', action: 'claim' }
    return problem ? { ...said, status: t(PROBLEM[problem], at), tone: 'problem' } : { ...said, status: t(STATUS.available), action: 'claim' }
  }
  if (phase === 'done') return { ...said, status: t(STATUS.done), tone: 'done' }
  // A claim that may be in matters more than that the last look at it failed.
  const status = problem && phase !== 'pending' && phase !== 'failed' ? PROBLEM[problem] : STATUS[phase]
  return { ...said, status: t(status, at), action: 'inspect', ...(problem || phase === 'pending' || phase === 'needs_action' || phase === 'failed' ? { tone: 'problem' as const } : {}) }
}
