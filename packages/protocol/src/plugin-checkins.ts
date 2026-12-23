import { z } from 'zod'
import { PluginQuotaId, PluginSubject } from './plugin-quotas'

// A daily check-in a plugin offers for one of its quotas (contributes.checkins). Reading its state
// and claiming it are two calls, neither made before the user turns it on, and a claim only on
// their click (docs/PLUGINS.md, 每日签到).
export const MAX_PLUGIN_CHECKINS = 4
export const PluginCheckinId = PluginQuotaId
const TimeZone = z.string().min(1).max(64).regex(/^[A-Za-z]/).refine((zone) => {
  try { return Boolean(new Intl.DateTimeFormat('en', { timeZone: zone })) } catch { return false }
}, { message: 'timeZone is an IANA time zone, such as Asia/Shanghai' })
// Strict: an option this version does not know (a schedule, another target) is refused, not dropped.
export const PluginCheckinDeclaration = z.strictObject({
  id: PluginCheckinId,
  target: z.strictObject({ quota: PluginQuotaId }),
  // Where the service's day begins and ends: one reward per calendar day there.
  timeZone: TimeZone
})
export type PluginCheckinDeclaration = z.infer<typeof PluginCheckinDeclaration>

// The first Antumi with check-ins. An older one drops the declaration and installs the rest, so a
// package with one says in engines.antumi that it needs this or later.
export const PLUGIN_CHECKINS_SINCE = '0.23.4-beta.3'
export const PLUGIN_CHECKINS_ENGINES = `A plugin with check-ins needs engines.antumi to start with >=${PLUGIN_CHECKINS_SINCE} or later`

const versionParts = (version: string) => {
  const [, core = '', prerelease] = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version) ?? []
  return { core: core.split('.').map(Number), prerelease: prerelease?.split('.') }
}
// Semver's order, for the one comparison above: the SDK that bundles this carries no semver.
function versionAtLeast(version: string, floor: string): boolean {
  const a = versionParts(version)
  const b = versionParts(floor)
  for (let index = 0; index < 3; index++) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  if (!a.prerelease || !b.prerelease) return !a.prerelease
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const left = a.prerelease[index]
    const right = b.prerelease[index]
    if (left === undefined || right === undefined) return right === undefined
    if (left === right) continue
    const numbers = [/^\d+$/.test(left), /^\d+$/.test(right)]
    if (numbers[0] && numbers[1]) return Number(left) > Number(right)
    return numbers[0] === numbers[1] ? left > right : !numbers[0]
  }
  return true
}
// Whether no Antumi before check-ins fits the range. ^ and ~ let in a pre-release of the version they
// name, so each alternative has to say its lowest version with >=.
export function checkinEnginesReady(range: string): boolean {
  return range.split('||').every((alternative) => alternative.trim().split(/\s+/).some((part) => {
    const lowest = /^>=(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(part)?.[1]
    return lowest !== undefined && versionAtLeast(lowest, PLUGIN_CHECKINS_SINCE)
  }))
}

export const PluginServiceDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((day) => {
  const at = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day)
}, { message: 'A day is written YYYY-MM-DD' })
export const PluginCheckinReward = z.object({ amount: z.number().nonnegative(), unit: z.string().trim().min(1).max(16) })
export type PluginCheckinReward = z.infer<typeof PluginCheckinReward>
const Told = {
  subject: PluginSubject.optional(),
  serviceDay: PluginServiceDay.optional(),
  streakDays: z.number().int().nonnegative().optional(),
  // Plain text for the user. Never a credential, an account's identifier or a response's body.
  message: z.string().max(300).optional()
}
// What the backend's checkinInspect returns. inactive: no such event now; ineligible: not for this
// account; needs_action: the user has something to do with the service first.
export const PluginCheckinInspection = z.object({ ...Told, state: z.enum(['available', 'done', 'inactive', 'ineligible', 'needs_action', 'unknown']) })
  .refine(({ state, subject }) => subject !== undefined || (state !== 'available' && state !== 'done'), { message: 'available and done name the account they are of (subject)', path: ['subject'] })
export type PluginCheckinInspection = z.infer<typeof PluginCheckinInspection>
// What checkinClaim returns. failed: nothing was submitted, or the service refused it outright;
// unconfirmed: it may have been submitted.
export const PluginCheckinReceipt = z.object({ ...Told, state: z.enum(['claimed', 'done', 'inactive', 'ineligible', 'captcha', 'action_required', 'failed', 'unconfirmed']), reward: PluginCheckinReward.optional() })
export type PluginCheckinReceipt = z.infer<typeof PluginCheckinReceipt>
// What a claim is held to: the plugin checks both against the session it submits with.
export const PluginCheckinClaim = z.object({ expectedSubject: PluginSubject, expectedDay: PluginServiceDay, attemptId: z.string().uuid() })
export type PluginCheckinClaim = z.infer<typeof PluginCheckinClaim>

// Where a check-in stands. off: not turned on; changed: turned on for another account or another
// version of the declaration, so it is turned on again before anything is called; identity: whose it
// is cannot be told now; unchecked: not looked up today; pending: a claim may have been submitted and
// is not confirmed; failed: today's claim was refused. The rest are an inspection's.
export const PluginCheckinPhase = z.enum(['off', 'changed', 'identity', 'unchecked', 'available', 'done', 'inactive', 'ineligible', 'needs_action', 'unknown', 'pending', 'failed'])
export type PluginCheckinPhase = z.infer<typeof PluginCheckinPhase>
// Why nothing can be said or claimed now. day-end: the service's day is about to end; clock: this
// computer's date and the service's disagree; records: core's own record of today's claims was lost.
export const PluginCheckinProblem = z.enum(['request-failed', 'day-end', 'clock', 'records'])
export type PluginCheckinProblem = z.infer<typeof PluginCheckinProblem>
export const PluginCheckinMode = z.enum(['off', 'manual'])
export type PluginCheckinMode = z.infer<typeof PluginCheckinMode>
export const PluginCheckin = z.object({
  plugin: z.string().max(120), id: z.string().max(32), quota: z.string().max(32),
  phase: PluginCheckinPhase,
  busy: z.enum(['inspect', 'claim']).optional(),
  // changed: whether the account or the declaration is what changed.
  changed: z.enum(['account', 'declaration']).optional().catch(undefined),
  problem: PluginCheckinProblem.optional().catch(undefined),
  // The account the quota's reading is of (PluginQuota.identity). A client shows an action only beside
  // a reading with the same one; absent, there is none to act for.
  identity: z.string().max(64).optional(),
  // What the user is looking at, for a claim or turning it on to name: core refuses an older one.
  revision: z.string().max(64),
  // When the service's day ends, Unix milliseconds: what is said of today is void from then.
  dayEndsAt: z.number(),
  streakDays: z.number().int().nonnegative().optional(),
  // Only from the claim that got it.
  reward: PluginCheckinReward.optional(),
  message: z.string().max(300).optional(),
  checkedAt: z.number().optional()
})
export type PluginCheckin = z.infer<typeof PluginCheckin>
// One a client cannot read (a newer core's) is left out alone.
export const PluginCheckins = z.object({ checkins: z.array(z.unknown()).transform((checkins) => checkins.flatMap((checkin) => {
  const parsed = PluginCheckin.safeParse(checkin)
  return parsed.success ? [parsed.data] : []
})) })
