import { AGENT_KINDS, agentDescriptor, type AgentKind } from '@antumi/protocol'
import { UsageFetchError } from './usage-source'
import { adapterOf } from './agents'
import type { CheckinClaim, CheckinReading, CreditsAuth } from './agents/agent-adapter'
import type { AgentAccountStore } from './agent-accounts'

// The accounts the user turned the day's check-in on for, claimed once a day each. It does what the service's own button does,
// with what the account reads it with (a token the user gave it, or its own sign-in): asks the service whether the day is open
// and unclaimed, and claims only then.

// auth identifies the opted-in account before checking whether its user is due, and is read again
// before claiming because the sign-in or the user's choice can change during the status request.
export type CheckinAccount = { id: string; claims: boolean; auth(): Promise<CreditsAuth | null> }

export type CheckinDeps = {
  accounts(): readonly CheckinAccount[]
  status(auth: CreditsAuth): Promise<CheckinReading | null>
  claim(auth: CreditsAuth): Promise<CheckinClaim>
  // What happened, for the account's row to say; changed: the account's balance may have changed with it.
  note(account: string, text: string, changed: boolean): void
  // What the service said of the account's day, for the account page to show without asking again.
  seen?(account: string, auth: CreditsAuth, seen: { reading: CheckinReading | null } | { claim: CheckinClaim }): void
  now(): number
  // The service's day: the one a China account's check-in is counted in.
  timezone: string
  // What is said, once, when the service refuses what the account claims with.
  expired: string
  // How long a failure that is not the sign-in's waits before the account is tried again, where not the usual ten minutes.
  retryAfter?(error: unknown): number | undefined
}

const RETRY_AFTER_MS = 10 * 60_000

// Only while the check-in is known to run, today's is known not to be claimed, and this computer can claim it.
export function checkinDue(status: CheckinReading | null): boolean {
  return status !== null && status.active === true && status.checkedIn === false && !status.blocked
}

export function claimNote(claim: CheckinClaim): string {
  if (claim.claimed) {
    const credit = claim.credit === null ? '' : `，得 ${claim.credit} 积分`
    const streak = claim.streakDays === null ? '' : `，连续 ${claim.streakDays} 天`
    return `已签到${credit}${streak}`
  }
  switch (claim.reason) {
    case 'already-claimed': return '今天已经签到过了'
    case 'event-ended': return '签到活动已结束'
    case 'not-eligible': return '这个账号不在签到活动范围内'
    case 'device-missing': return '这台电脑没有服务认可的设备号，没有签到'
    case 'device-used': return '服务说这台电脑今天已经签过到了，这个账号今天没有签到'
  }
}

export class AccountCheckins {
  // A day settled for a user stays settled even if their token renews.
  private readonly settled = new Map<string, { userId: string; day: string }>()
  // An account whose sign-in was refused, with its token: not tried again until it holds another.
  private readonly refused = new Map<string, string>()
  // When an account that failed may be tried again.
  private readonly retryAt = new Map<string, { userId: string; at: number }>()
  // The round under way: a run asked while one is (a slow service, the timer firing again) joins it rather than claiming twice.
  private running: Promise<void> | null = null

  constructor(private readonly deps: CheckinDeps) {}

  private day(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.deps.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.deps.now())
  }

  run(): Promise<void> {
    this.running ??= this.round().finally(() => { this.running = null })
    return this.running
  }

  private async round(): Promise<void> {
    const today = this.day()
    for (const account of this.deps.accounts()) {
      if (!account.claims) continue
      const auth = await account.auth()
      if (!auth || this.refused.get(account.id) === auth.token) continue
      const settled = this.settled.get(account.id)
      if (settled?.userId === auth.userId && settled.day === today) continue
      const retry = this.retryAt.get(account.id)
      if (retry?.userId === auth.userId && this.deps.now() < retry.at) continue
      await this.one(account, auth, today)
    }
  }

  private async one(account: CheckinAccount, auth: CreditsAuth, today: string): Promise<void> {
    const { id } = account
    const settled = { userId: auth.userId, day: today }
    try {
      const status = await this.deps.status(auth)
      this.deps.seen?.(id, auth, { reading: status })
      if (!checkinDue(status)) {
        // Done already today, open but not this computer's to claim, or not running: nothing to claim. The first two settle the
        // day; one that is not running is asked again at the next run, since it may open.
        if (status?.checkedIn) this.settled.set(id, settled)
        else if (status?.blocked) {
          this.settled.set(id, settled)
          this.deps.note(id, claimNote({ claimed: false, reason: status.blocked }), false)
        }
        this.retryAt.delete(id)
        return
      }
      // Still the same sign-in, still turned on: the status took a while, and the user may have switched or turned it off.
      const now = await account.auth()
      if (!now || now.token !== auth.token || now.userId !== auth.userId) return
      const claim = await this.deps.claim(auth)
      this.deps.seen?.(id, auth, { claim })
      this.retryAt.delete(id)
      // Claimed, or an answer that settles the day: done already, not open, or not this computer's to claim.
      this.settled.set(id, settled)
      this.deps.note(id, claimNote(claim), claim.claimed || claim.reason === 'already-claimed')
    } catch (error) {
      if (error instanceof UsageFetchError && error.code === 'auth-expired') {
        if (this.refused.get(id) !== auth.token) this.deps.note(id, this.deps.expired, false)
        this.refused.set(id, auth.token)
        return
      }
      this.retryAt.set(id, { userId: auth.userId, at: this.deps.now() + (this.deps.retryAfter?.(error) ?? RETRY_AFTER_MS) })
    }
  }
}

const CHECKIN_AFTER_MS = 30_000
const CHECKIN_EVERY_MS = 10 * 60_000

// The day's check-in of each agent whose accounts claim it with their own sign-in (descriptor accountCheckin), for the accounts
// the user turned it on for: asked a little after start and then every ten minutes, which settles each account once a day.
export function startSignInCheckins(deps: {
  // Asked late: the account store is made after what this is given to.
  accounts(): Pick<AgentAccountStore, 'list' | 'claimsCheckin' | 'checkinClaimAuth' | 'recordCheckin'>
  balanceChanged(agent: AgentKind, account: string): void
}): void {
  for (const agent of AGENT_KINDS) {
    const checkin = adapterOf(agent).accounts?.checkin
    if (!agentDescriptor(agent).accountCheckin || !checkin) continue
    const checkins = new AccountCheckins({
      accounts: () => deps.accounts().list().accounts.filter((account) => account.agent === agent).map((account) => ({
        id: account.id,
        claims: deps.accounts().claimsCheckin(agent, account.id),
        auth: () => deps.accounts().checkinClaimAuth(agent, account.id)
      })),
      status: checkin.status,
      claim: checkin.claim,
      seen: (id, auth, seen) => deps.accounts().recordCheckin(agent, id, auth, seen),
      note: (id, text, changed) => {
        console.log(`[antumi-core] ${agent} check-in ${id}: ${text}`)
        if (changed) deps.balanceChanged(agent, id)
      },
      now: Date.now,
      timezone: checkin.timezone,
      expired: '登录已过期，没有签到：请重新登录这个账号',
      retryAfter: checkin.retryAfter
    })
    const run = () => void checkins.run().catch((error: unknown) => console.error(`[antumi-core] ${agent} check-in failed`, error))
    setTimeout(run, CHECKIN_AFTER_MS).unref()
    setInterval(run, CHECKIN_EVERY_MS).unref()
  }
}
