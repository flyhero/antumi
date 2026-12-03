// When to tell the user, on this phone, that its computer has gone away (docs/MOBILE.md, 通知).
// Pure and timer-free: the session feeds it what happened and asks when to look again, so the
// rules are testable without React Native. A notice is owed only for an outage that outlasts the
// grace; a recover is owed only after one was reported. The phone's own lost network pauses the
// judgement rather than blaming the computer.

export type OfflineAlert =
  | { kind: 'offline'; lastOnlineAt: number }
  | { kind: 'online' }

export type OfflineAlertsOptions = {
  // How long the computer must stay unreachable before it is called offline.
  graceMs?: number
  now?: () => number
  onAlert: (alert: OfflineAlert) => void
}

export const OFFLINE_GRACE_MS = 90_000

export class OfflineAlerts {
  readonly graceMs: number
  private enabled = false
  private recovery = false
  // A bridge on the computer's server pushes this notice instead (welcome.offlinePush).
  private relayed = false
  private network = true
  private connected = false
  private lastOnlineAt: number | null = null
  private unreachableAt: number | null = null
  private reported = false
  private readonly now: () => number

  constructor(private readonly onAlert: OfflineAlertsOptions['onAlert'], options: Omit<OfflineAlertsOptions, 'onAlert'> = {}) {
    this.graceMs = options.graceMs ?? OFFLINE_GRACE_MS
    this.now = options.now ?? Date.now
  }

  // The user's choice, or the stored one at boot. Enabling while the computer is already unreachable
  // starts the grace now, not from whenever the connection last dropped.
  configure(enabled: boolean, recovery: boolean, at = this.now()): void {
    const wasEnabled = this.enabled
    this.enabled = enabled
    this.recovery = recovery
    if (!enabled) {
      this.unreachableAt = null
      this.reported = false
      return
    }
    if (!wasEnabled && !this.connected && this.network && this.unreachableAt === null) this.unreachableAt = at
  }

  // The relay owns the notice: no local countdown or notice.
  relay(owned: boolean, at = this.now()): void {
    if (owned === this.relayed) return
    this.relayed = owned
    if (owned) {
      this.unreachableAt = null
    } else if (!this.connected && this.enabled && this.network && !this.reported) {
      this.unreachableAt = at
    }
  }

  // A notice reported before the app closed stays reported, so a restart does not send it again.
  restore(reported: boolean, lastOnlineAt: number | null): void {
    if (!reported || !this.enabled) return
    this.reported = true
    if (lastOnlineAt != null) this.lastOnlineAt = lastOnlineAt
    this.unreachableAt = null
  }

  get isReported(): boolean {
    return this.reported
  }

  // True when an outage notice had been shown, so the caller can clear its stored marker whether or
  // not the user asked for a recovery.
  connectedAt(at: number): boolean {
    const wasReported = this.reported
    this.connected = true
    this.lastOnlineAt = at
    this.unreachableAt = null
    this.reported = false
    if (wasReported && this.enabled && this.recovery && !this.relayed) this.onAlert({ kind: 'online' })
    return wasReported
  }

  // `lastOnlineAt` is what the computer was last seen (its stored value when this run has not seen it
  // yet), for the notice's text.
  disconnectedAt(at: number, lastOnlineAt: number | null = null): void {
    this.connected = false
    if (lastOnlineAt != null) this.lastOnlineAt = lastOnlineAt
    if (!this.enabled || this.relayed || !this.network || this.reported) return
    if (this.unreachableAt === null) this.unreachableAt = at
  }

  networkChanged(available: boolean, at: number): void {
    this.network = available
    if (!available) {
      // The phone cannot tell a gone computer from its own gap, so call neither.
      this.unreachableAt = null
      return
    }
    if (!this.connected && this.enabled && !this.relayed && !this.reported && this.unreachableAt === null) this.unreachableAt = at
  }

  // Milliseconds until the grace ends, or null when nothing is pending.
  nextCheckIn(at = this.now()): number | null {
    if (!this.enabled || this.relayed || !this.network || this.connected || this.reported || this.unreachableAt === null) return null
    return Math.max(0, this.unreachableAt + this.graceMs - at)
  }

  // Reports once; true when it did, so the caller can store that the outage was told of.
  check(at = this.now()): boolean {
    const wait = this.nextCheckIn(at)
    if (wait !== 0 || this.unreachableAt === null) return false
    this.reported = true
    this.onAlert({ kind: 'offline', lastOnlineAt: this.lastOnlineAt ?? this.unreachableAt })
    return true
  }

  // The system refused the notice (permission off, channel closed): it was not shown, so it stays
  // owed. The next outage judges afresh rather than telling of this one twice.
  deliveryFailed(): void {
    this.reported = false
    this.unreachableAt = null
  }

  // The app went to the background without a link: not an outage, just nothing to judge.
  suspend(): void {
    this.connected = false
    this.unreachableAt = null
  }

  // Switching computers, unpairing, or a manual disconnect: nothing is owed for it. The relay's
  // ownership goes too, or the next computer would be thought covered by the old one's bridge.
  reset(): void {
    this.connected = false
    this.unreachableAt = null
    this.reported = false
    this.lastOnlineAt = null
    this.relayed = false
  }
}
