import { describe, expect, it } from 'vitest'
import { OfflineAlerts, type OfflineAlert } from './offline-alerts'

const GRACE = 60_000

function watcher(options: { recovery?: boolean; relayed?: boolean; network?: boolean } = {}) {
  const alerts: OfflineAlert[] = []
  const w = new OfflineAlerts((alert) => alerts.push(alert), { graceMs: GRACE })
  w.configure(true, options.recovery ?? false, 0)
  w.connectedAt(0)
  if (options.relayed) w.relay(true)
  if (options.network === false) w.networkChanged(false, 1_000)
  return { w, alerts }
}

describe('computer offline notices on the phone', () => {
  it('stays quiet when the link is back before the grace', () => {
    const { w, alerts } = watcher()
    w.disconnectedAt(10_000, 5_000)
    expect(w.nextCheckIn(20_000)).toBe(GRACE - 10_000)
    w.connectedAt(30_000)
    expect(w.nextCheckIn(30_000)).toBeNull()
    expect(w.check(100_000)).toBe(false)
    expect(alerts).toEqual([])
  })

  it('sends one notice for an outage and none again for the same one', () => {
    const { w, alerts } = watcher()
    w.disconnectedAt(10_000, 5_000)
    expect(w.check(10_000 + GRACE - 1)).toBe(false)
    expect(w.check(10_000 + GRACE)).toBe(true)
    expect(w.check(10_000 + GRACE + 60_000)).toBe(false)
    w.disconnectedAt(10_000 + GRACE + 60_000)
    expect(w.check(10_000 + 2 * GRACE + 60_000)).toBe(false)
    expect(alerts).toEqual([{ kind: 'offline', lastOnlineAt: 5_000 }])
  })

  it('sends a recovery only when asked and only after the notice', () => {
    const quiet = watcher({ recovery: true })
    quiet.w.connectedAt(0)
    expect(quiet.alerts).toEqual([])

    const { w, alerts } = watcher({ recovery: true })
    w.disconnectedAt(10_000, 5_000)
    w.check(10_000 + GRACE)
    w.connectedAt(10_000 + GRACE + 1_000)
    expect(alerts).toEqual([
      { kind: 'offline', lastOnlineAt: 5_000 },
      { kind: 'online' }
    ])

    const off = watcher({ recovery: false })
    off.w.disconnectedAt(10_000, 5_000)
    off.w.check(10_000 + GRACE)
    off.w.connectedAt(10_000 + GRACE + 1_000)
    expect(off.alerts).toHaveLength(1)
  })

  it('pauses while the phone has no network, then waits a fresh grace after it returns', () => {
    const { w, alerts } = watcher()
    w.disconnectedAt(10_000, 5_000)
    w.networkChanged(false, 20_000)
    expect(w.nextCheckIn(100_000)).toBeNull()
    expect(w.check(100_000)).toBe(false)

    w.networkChanged(true, 120_000)
    expect(w.nextCheckIn(120_000)).toBe(GRACE)
    expect(w.check(120_000 + GRACE - 1)).toBe(false)
    expect(w.check(120_000 + GRACE)).toBe(true)
    expect(alerts).toEqual([{ kind: 'offline', lastOnlineAt: 5_000 }])
  })

  it('leaves the notice to the relay when the computer says it can push', () => {
    const { w, alerts } = watcher({ relayed: true })
    w.disconnectedAt(10_000, 5_000)
    expect(w.nextCheckIn(200_000)).toBeNull()
    expect(w.check(200_000)).toBe(false)
    expect(alerts).toEqual([])

    // The relay stopped applying: a fresh countdown for the local path.
    w.relay(false, 200_000)
    expect(w.nextCheckIn(200_000)).toBe(GRACE)
    expect(w.check(200_000 + GRACE)).toBe(true)
  })

  it('does nothing when turned off, and does not repeat a notice across a restart', () => {
    const alerts: OfflineAlert[] = []
    const w = new OfflineAlerts((alert) => alerts.push(alert), { graceMs: GRACE })
    w.configure(false, false, 0)
    w.disconnectedAt(1_000, 0)
    expect(w.check(1_000 + GRACE)).toBe(false)

    w.configure(true, false, 0)
    w.restore(true, 4_000)
    w.disconnectedAt(1_000, 4_000)
    expect(w.check(1_000 + GRACE)).toBe(false)
    expect(alerts).toEqual([])
  })

  it('starts a fresh grace when the user turns notices on while offline', () => {
    const alerts: OfflineAlert[] = []
    const w = new OfflineAlerts((alert) => alerts.push(alert), { graceMs: GRACE })
    w.configure(false, false, 0)
    w.disconnectedAt(1_000, 0)
    w.configure(true, false, 50_000)
    expect(w.nextCheckIn(50_000)).toBe(GRACE)
    expect(w.check(50_000 + GRACE)).toBe(true)
  })

  it('suspends and resets without a notice', () => {
    const { w, alerts } = watcher()
    w.disconnectedAt(10_000, 5_000)
    w.suspend()
    expect(w.nextCheckIn(100_000)).toBeNull()
    w.reset()
    expect(w.check(200_000)).toBe(false)
    expect(alerts).toEqual([])
  })

  it('takes back the relay ownership on reset, so the next computer counts down locally', () => {
    // Switching computers after one whose bridge owned the notice: the old relay must not keep the
    // new computer's outage silent.
    const { w, alerts } = watcher({ relayed: true })
    w.disconnectedAt(10_000, 5_000)
    w.reset()
    w.configure(true, true, 20_000)
    w.disconnectedAt(20_000, 5_000)
    expect(w.nextCheckIn(20_000)).toBe(GRACE)
    expect(w.check(20_000 + GRACE)).toBe(true)
    expect(alerts).toEqual([{ kind: 'offline', lastOnlineAt: 5_000 }])
  })

  it('keeps a refused system notice owed, with a fresh grace next time', () => {
    const { w, alerts } = watcher()
    w.disconnectedAt(10_000, 5_000)
    expect(w.check(10_000 + GRACE)).toBe(true)
    // The system refused it (permission off, channel closed): not shown, so not reported.
    w.deliveryFailed()
    expect(w.isReported).toBe(false)
    expect(w.nextCheckIn(10_000 + GRACE + 1)).toBeNull()
    w.disconnectedAt(10_000 + GRACE + 1, 5_000)
    expect(w.nextCheckIn(10_000 + GRACE + 1)).toBe(GRACE)
    expect(w.check(10_000 + 2 * GRACE + 1)).toBe(true)
    expect(alerts).toHaveLength(2)
  })
})
