import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OfflineAlerts, OFFLINE_GRACE_MS, type OfflineAlert } from '../../mobile/src/offline-alerts'
import type { CoreToGateway, GatewayToCore } from './gateway-ipc'
import { MobileService, type GatewayLauncher } from './mobile-service'
import { MobileStore } from './mobile-store'
import { TaskStore } from './task-store'

// The offline-notice handoff across a missing answer (docs/MOBILE.md, 通知). A fake bridge applies
// what it receives and records the destination it would post to, so a test can distinguish a
// request that never arrived from one applied whose answer was lost, and from a real rejection.

const DEVICE = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
const DEVICE_B = { id: 'E'.repeat(22), name: 'Phone B', platform: 'android' as const, publicKey: 'b'.repeat(43), access: 'view' as const, pairedAt: 2 }
const URL_A = 'https://ntfy.sh/phone-a'
const URL_B = 'https://ntfy.sh/phone-b'
const URL_C = 'https://ntfy.sh/phone-b-own'

describe('offline-notice handoff', () => {
  let dir: string
  let tasks: TaskStore
  let store: MobileStore
  let service: MobileService
  let sent: CoreToGateway[]
  let toCore: (message: GatewayToCore) => void
  let features: string[] | null
  // Where the bridge would post for each phone; the bridge keeps this in memory across core and
  // control-link restarts, which is exactly why a lost answer must not be read as "never installed".
  let installed: Map<string, string>
  let prepared: { version: number; accepted: Map<string, string>; rejected: { id: string; reason: string }[] } | null
  let reject: Set<string>
  // The message never reached the bridge: it applied nothing.
  let ignorePrepare: boolean
  let ignoreCommit: boolean
  // The bridge applied the message, but the answer never came back.
  let losePrepare: boolean
  let loseCommit: boolean

  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

  function reply(status: Extract<GatewayToCore, { type: 'notifyStatus' }>): void {
    queueMicrotask(() => toCore(status))
  }

  function handle(message: CoreToGateway): void {
    if (message.type !== 'bridgeNotify' || !features?.includes('notify-v3')) return
    if (message.phase === 'prepare') {
      if (ignorePrepare) return
      const named = message.notify ?? []
      const namedIds = new Set(named.map((device) => device.id))
      for (const id of [...installed.keys()]) if (!namedIds.has(id)) installed.delete(id)
      const accepted = new Map<string, string>()
      const rejected: { id: string; reason: string }[] = []
      for (const device of named) {
        if (reject.has(device.id)) {
          rejected.push({ id: device.id, reason: 'destination' })
          continue
        }
        // A prepare installs nothing and withdraws a destination it moved, as the real bridge does.
        if (installed.has(device.id) && installed.get(device.id) !== device.url) installed.delete(device.id)
        accepted.set(device.id, device.url)
      }
      prepared = { version: message.version, accepted, rejected }
      if (!losePrepare) reply({ type: 'notifyStatus', phase: 'prepare', version: message.version, accepted: [...accepted.keys()], rejected })
      return
    }
    if (ignoreCommit) return
    const rejected = prepared?.version === message.version ? prepared.rejected : []
    const accepted: string[] = []
    if (prepared?.version === message.version) {
      const declared = new Set((message.notify ?? []).map((device) => device.id))
      for (const [id, url] of prepared.accepted) {
        if (!declared.has(id)) continue
        installed.set(id, url)
        accepted.push(id)
      }
    }
    if (!loseCommit) reply({ type: 'notifyStatus', phase: 'commit', version: message.version, accepted, rejected })
  }

  function launch(): GatewayLauncher {
    return (onMessage) => {
      toCore = onMessage
      setImmediate(() => onMessage({ type: 'listening', port: 7820 }))
      return {
        send: (message) => {
          sent.push(message)
          handle(message)
        },
        stop() {}
      }
    }
  }

  function emit(message: GatewayToCore): void {
    if (message.type === 'bridge') features = message.state === 'connected' ? message.features ?? [] : []
    toCore(message)
  }

  function create(): MobileService {
    return new MobileService(store, {
      dir: path.join(dir, 'mobile'), connections: () => [], changed() {},
      launch: launch(), addresses: async () => ['192.168.1.2'],
      relay: { obtain: async () => '/bin/wireproxy', launch: () => ({ stop() {} }), probe: async () => null, port: async () => 40000 }
    })
  }

  async function begin(): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-offline-handoff-'))
    tasks = new TaskStore(path.join(dir, 'antumi.db'))
    store = new MobileStore(path.join(dir, 'antumi.db'))
    sent = []
    features = null
    installed = new Map()
    prepared = null
    reject = new Set()
    ignorePrepare = false
    ignoreCommit = false
    losePrepare = false
    loseCommit = false
    toCore = () => {}
    service = create()
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await settle()
    store.add(DEVICE)
    await service.setBridge('bridge.example')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await settle()
  }

  async function handOver(url = URL_A): Promise<number> {
    await service.setOfflineAlerts(DEVICE.id, true, true, url)
    await settle()
    return store.settings().notifyVersion
  }

  async function own(): Promise<number> {
    const version = await handOver()
    await service.ackOfflineAlerts(DEVICE.id, version)
    await settle()
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: true, notifyArmed: false })
    expect(installed.get(DEVICE.id)).toBe(URL_A)
    return version
  }

  async function ownDevice(device: { id: string }, url: string): Promise<void> {
    await service.setOfflineAlerts(device.id, true, true, url)
    await settle()
    await service.ackOfflineAlerts(device.id, store.settings().notifyVersion)
    await settle()
    expect(store.device(device.id)).toMatchObject({ notifyRelay: true, notifyArmed: false })
    expect(installed.get(device.id)).toBe(url)
  }

  afterEach(() => {
    service?.stop()
    vi.useRealTimers()
    store?.close()
    tasks?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('never reads an applied commit whose answer was lost as "never installed" after the timeout', async () => {
    await begin()
    const version = await handOver()
    expect(installed.get(DEVICE.id)).toBeUndefined()
    // The bridge installs the destination, but the answer never comes back.
    loseCommit = true
    const ack = service.ackOfflineAlerts(DEVICE.id, version)
    await settle()
    expect(installed.get(DEVICE.id)).toBe(URL_A)
    await vi.advanceTimersByTimeAsync(4_000)
    // The commit is unknown: the phone keeps its own notice out of the way rather than resuming it.
    expect(await ack).toMatchObject({ state: 'arming', relay: false, pending: true })
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: true })

    // Past the 15-second handoff timeout a reconnecting phone still finds the handoff unresolved.
    await vi.advanceTimersByTimeAsync(15_000)
    await settle()
    expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'arming', relay: false, pending: true })
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: true })
    // One destination is installed, so only the bridge can post; the phone would not.
    expect([...installed]).toEqual([[DEVICE.id, URL_A]])

    // Once an answer gets through, the same commit is idempotent and ownership settles.
    loseCommit = false
    const retry = service.ackOfflineAlerts(DEVICE.id, store.settings().notifyVersion)
    await settle()
    expect(await retry).toMatchObject({ state: 'owned', relay: true, pending: false })
    expect([...installed]).toEqual([[DEVICE.id, URL_A]])
  })

  it('stays local when the request never reached the bridge', async () => {
    await begin()
    ignorePrepare = true
    await handOver()
    await settle()
    // Nothing was accepted, so nothing can have been installed: the phone notifies by itself.
    expect(installed.size).toBe(0)
    expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'local', relay: false })
    // The unanswered handoff is kept, but it cannot be installed without an answer.
    await vi.advanceTimersByTimeAsync(15_000)
    await settle()
    expect(installed.size).toBe(0)
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: false })
  })

  it('lets the phone notify again only after a real rejection', async () => {
    await begin()
    reject.add(DEVICE.id)
    const version = await handOver()
    expect(await service.ackOfflineAlerts(DEVICE.id, version)).toMatchObject({ state: 'local', relay: false, pending: true })
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: false })
    expect(installed.size).toBe(0)
  })

  it('keeps the phone out of the way while a moved destination is unconfirmed', async () => {
    await begin()
    await own()
    // The user changes the topic. The bridge never receives this prepare, so its old destination
    // is still installed; the phone must not resume its own notice and double the outage.
    ignorePrepare = true
    await service.setOfflineAlerts(DEVICE.id, true, true, URL_B)
    await settle()
    expect(installed.get(DEVICE.id)).toBe(URL_A)
    expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'arming', relay: false })
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: true })
    await vi.advanceTimersByTimeAsync(15_000)
    await settle()
    expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'arming', relay: false })

    // The retry gets through: the old address is withdrawn and, because the phone was already
    // armed, the replacement is installed again without another acknowledgement.
    ignorePrepare = false
    await vi.advanceTimersByTimeAsync(15_000)
    await settle()
    expect(installed.get(DEVICE.id)).toBe(URL_B)
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: true, notifyArmed: false })
    expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'owned', relay: true })
  })

  it('keeps the phone silent when turning the notice off cannot be confirmed', async () => {
    await begin()
    await own()
    // The prepare that drops this phone's grant is applied, but its answer is lost.
    losePrepare = true
    const turnedOff = service.setOfflineAlerts(DEVICE.id, false, false)
    await settle()
    expect(installed.size).toBe(0)
    await vi.advanceTimersByTimeAsync(2_000)
    // Not confirmed: the phone stays out of the way rather than assuming the drop took effect.
    expect(await turnedOff).toMatchObject({ state: 'arming', relay: false, pending: true })
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: true })

    // A withdrawal retry is confirmed this time, and only then may the phone notify locally again.
    losePrepare = false
    const again = service.setOfflineAlerts(DEVICE.id, false, false, null, true)
    await settle()
    expect(await again).toMatchObject({ state: 'local', relay: false, pending: false })
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: false })
  })

  it('does not let a lost revoke answer detach a bridge that may still post, and a retry completes it', async () => {
    await begin()
    await own()
    losePrepare = true
    const removal = expect(service.removeBridge()).rejects.toMatchObject({ reason: 'mobile-bridge-revoke-pending' })
    await vi.advanceTimersByTimeAsync(3_000)
    await removal
    // The bridge is kept, and the phone's grant is not silently given up.
    expect(service.status().bridge).not.toBeNull()
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: true })

    // A retry gets the answer and can complete the withdrawal and the removal.
    losePrepare = false
    await service.removeBridge()
    expect(service.status().bridge).toBeNull()
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: false, notifyArmed: false })
  })

  it('re-registers an armed handoff after core starts again', async () => {
    await begin()
    const version = await handOver()
    loseCommit = true
    const ack = service.ackOfflineAlerts(DEVICE.id, version)
    await settle()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(await ack).toMatchObject({ state: 'arming' })
    service.stop()

    // Core comes back, unchanged on disk; the armed commitment survives and is installed again.
    loseCommit = false
    service = create()
    await service.start('ws://127.0.0.1:1/?token=t')
    await settle()
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await settle()
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: true, notifyArmed: false })
    expect(installed.get(DEVICE.id)).toBe(URL_A)
  })

  it.each(['request undelivered', 'prepare reply lost'] as const)(
    'automatically reconciles the first handoff after communication recovers (%s)',
    async (fault) => {
      await begin()
      ignorePrepare = fault === 'request undelivered'
      losePrepare = fault === 'prepare reply lost'
      await handOver()
      await vi.advanceTimersByTimeAsync(16_000)
      expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'local', pending: true })
      expect(installed.size).toBe(0)

      // Application-level communication is back, with no control connection replacement. The phone
      // makes its ordinary reconnect request with the same settings it already had.
      ignorePrepare = false
      losePrepare = false
      await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
      await vi.advanceTimersByTimeAsync(30_000)
      await settle()
      const nextStep = await service.setOfflineAlerts(DEVICE.id, true, true)
      if (nextStep.state === 'arming' && nextStep.version != null) {
        await service.ackOfflineAlerts(DEVICE.id, nextStep.version)
      }
      expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'owned', relay: true, pending: false })
    }
  )

  it.each(['commit undelivered', 'commit reply lost'] as const)(
    'does not let both paths notify after phone/core reconnect (%s)',
    async (fault) => {
      await begin()
      const version = await handOver()
      const local: unknown[] = []
      const pushes: string[] = []
      const phone = new OfflineAlerts((alert) => local.push(alert))
      phone.configure(true, true, 0)
      phone.connectedAt(1)
      phone.relay(true, 1)
      ignoreCommit = fault === 'commit undelivered'
      loseCommit = fault === 'commit reply lost'
      const ack = service.ackOfflineAlerts(DEVICE.id, version)
      await settle()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await ack).toMatchObject({ state: 'arming', pending: true })

      service.stop()
      service = create()
      await service.start('ws://127.0.0.1:1/?token=t')
      await settle()
      emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
      await settle()
      const result = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
      expect(result).toMatchObject({ state: 'arming', pending: true })
      phone.relay(result.state !== 'local', 20_000)
      phone.connectedAt(20_000)

      emit({ type: 'bridge', state: 'connecting', error: null })
      phone.disconnectedAt(20_001)
      await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS)
      phone.check(20_001 + OFFLINE_GRACE_MS)
      pushes.push(...installed.values())
      expect(local).toHaveLength(0)
      expect(pushes).toHaveLength(fault === 'commit reply lost' ? 1 : 0)

      ignoreCommit = false
      loseCommit = false
      emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
      await settle()
      expect(await service.setOfflineAlerts(DEVICE.id, true, true)).toMatchObject({ state: 'owned', pending: false })
    }
  )

  it('reinstalls an owned destination after the bridge restarts and the first prepare reply is lost', async () => {
    await begin()
    await own()
    emit({ type: 'bridge', state: 'connecting', error: null })
    // Nothing can answer while the control link is gone: the handoff stays paused rather than
    // retrying into a dead link.
    const whileGone = sent.filter((message) => message.type === 'bridgeNotify').length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sent.filter((message) => message.type === 'bridgeNotify')).toHaveLength(whileGone)
    // A new bridge process has no runtime deliveries from the previous process.
    installed.clear()
    prepared = null
    losePrepare = true
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await settle()
    // The owned phone is being re-registered, not reported as settled while the new bridge holds
    // nothing.
    expect(service.status().bridge).toMatchObject({ pending: true })
    expect(await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)).toMatchObject({ state: 'owned', pending: true })

    // The first prepare of the new bridge is lost. While the bridge is still online core repeats
    // the same version on its own, without the phone asking again.
    await vi.advanceTimersByTimeAsync(16_000)
    losePrepare = false
    await vi.advanceTimersByTimeAsync(16_000)
    await settle()
    expect(installed.get(DEVICE.id)).toBe(URL_A)
    expect(store.device(DEVICE.id)).toMatchObject({ notifyRelay: true, notifyArmed: false })
    expect(await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)).toMatchObject({ state: 'owned', pending: false })

    const local: unknown[] = []
    const phone = new OfflineAlerts((alert) => local.push(alert))
    phone.configure(true, true, 0)
    phone.relay(true, 1)
    phone.connectedAt(1)
    emit({ type: 'bridge', state: 'connecting', error: null })
    phone.disconnectedAt(2)
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS)
    phone.check(2 + OFFLINE_GRACE_MS)
    const pushes = [...installed.values()]
    expect(local.length + pushes.length).toBe(1)
  })

  // A new bridge holds nothing, so an owned phone is registered again on the same version. Whether
  // the commit never arrived or its answer was lost, the phone must stay silent and the desktop must
  // keep showing it as pending until that bridge answers; a persisted ownership from the old bridge
  // is not that answer.
  it.each(['commit request lost', 'commit reply lost'] as const)(
    'keeps owned re-registration pending and retries its commit after bridge restart (%s)',
    async (fault) => {
      await begin()
      await own()
      emit({ type: 'bridge', state: 'connecting', error: null })
      installed.clear()
      prepared = null
      ignoreCommit = fault === 'commit request lost'
      loseCommit = fault === 'commit reply lost'
      emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
      await settle()
      const version = store.settings().notifyVersion
      const count = () => sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'commit' && message.version === version).length
      const before = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
      const desktopBefore = service.status().bridge?.pending
      const sentBefore = count()
      expect(sentBefore).toBe(1)
      ignoreCommit = false
      loseCommit = false
      await vi.advanceTimersByTimeAsync(31_000)
      await settle()
      const after = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
      const local: OfflineAlert[] = []
      const phone = new OfflineAlerts((alert) => local.push(alert))
      phone.configure(true, true, 0)
      phone.relay(after.state !== 'local', 1)
      phone.connectedAt(1)
      emit({ type: 'bridge', state: 'connecting', error: null })
      phone.disconnectedAt(2)
      await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS)
      phone.check(2 + OFFLINE_GRACE_MS)
      const report = { fault, version, pending: before.pending, desktopBefore, state: after.state, sentBefore, sentAfter: count(), local: local.length, bridge: installed.size }
      expect(report).toMatchObject({ pending: true, desktopBefore: true, state: 'owned', sentAfter: 2, local: 0, bridge: 1 })
    }
  )

  // The same lost-request and lost-answer cases, both before any phone owns the notice and after an
  // owned phone has to be registered with a new bridge. A persisted ownership keeps that phone
  // silent, but only this connection's answer may settle it; until then the desktop and the phone
  // show it as pending, and the same version is retried.
  const FAULTS = ['normal', 'prepare request lost', 'prepare reply lost', 'commit request lost', 'commit reply lost'] as const
  const SCOPES = ['first handoff', 'owned re-registration'] as const
  const FAULT_CASES = SCOPES.flatMap((scope) => FAULTS.map((fault) => [scope, fault] as const))

  function applyFault(fault: (typeof FAULTS)[number], on: boolean): void {
    ignorePrepare = on && fault === 'prepare request lost'
    losePrepare = on && fault === 'prepare reply lost'
    ignoreCommit = on && fault === 'commit request lost'
    loseCommit = on && fault === 'commit reply lost'
  }

  it.each(FAULT_CASES)('%s settles after %s', async (scope, fault) => {
    await begin()
    if (scope === 'owned re-registration') {
      await own()
      emit({ type: 'bridge', state: 'connecting', error: null })
      installed.clear()
      prepared = null
    }
    applyFault(fault, true)
    if (scope === 'first handoff') await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
    else emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await settle()

    if (scope === 'first handoff') {
      // A prepare that was never answered is retried with the same version while the fault lasts.
      if (fault === 'prepare request lost' || fault === 'prepare reply lost') await vi.advanceTimersByTimeAsync(16_000)
      const ready = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
      if (ready.state === 'arming' && ready.version != null) {
        const acked = service.ackOfflineAlerts(DEVICE.id, ready.version)
        await settle()
        if (fault === 'commit request lost' || fault === 'commit reply lost') await vi.advanceTimersByTimeAsync(4_100)
        await acked
      }
    }

    if (fault === 'normal') {
      const settled = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
      expect(settled).toMatchObject({ state: 'owned', relay: true, pending: false })
      expect([...installed.values()]).toEqual([URL_A])
      return
    }

    // Unresolved: the desktop and the phone stay pending. An owned phone keeps its own notice out
    // of the way; a first handoff has not taken responsibility until the phone acknowledges.
    const during = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
    expect(during.pending).toBe(true)
    expect(service.status().bridge).toMatchObject({ pending: true })
    if (scope === 'owned re-registration' || fault === 'commit request lost' || fault === 'commit reply lost') {
      expect(during.state).not.toBe('local')
    }

    // The same version is retried, and only one destination ends up installed.
    applyFault(fault, false)
    await vi.advanceTimersByTimeAsync(31_000)
    await settle()
    let after = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
    if (after.state === 'arming' && after.version != null) {
      await service.ackOfflineAlerts(DEVICE.id, after.version)
      await settle()
      after = await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)
    }
    expect(after).toMatchObject({ state: 'owned', relay: true, pending: false })
    expect([...installed.values()]).toEqual([URL_A])
  })

  it('retries only the phone a restarted bridge has not confirmed', async () => {
    await begin()
    store.add(DEVICE_B)
    await own()
    await ownDevice(DEVICE_B, URL_C)
    // Both were owned before the bridge restarted; the new bridge accepts both, but its commit
    // answers are withheld.
    emit({ type: 'bridge', state: 'connecting', error: null })
    installed.clear()
    prepared = null
    ignoreCommit = true
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await settle()
    const version = store.settings().notifyVersion
    const commits = () => sent.filter((message): message is Extract<CoreToGateway, { type: 'bridgeNotify' }> =>
      message.type === 'bridgeNotify' && message.phase === 'commit' && message.version === version)
    expect(commits()).toHaveLength(1)
    // One phone is confirmed for this connection; the other is not.
    toCore({ type: 'notifyStatus', phase: 'commit', version, accepted: [DEVICE.id], rejected: [] })
    await settle()
    expect(service.status().bridge).toMatchObject({ pending: true })
    // The unconfirmed phone's commit is retried, and the confirmed one is not sent again.
    ignoreCommit = false
    await vi.advanceTimersByTimeAsync(16_000)
    await settle()
    const last = commits().at(-1)
    expect(last?.notify).toEqual([expect.objectContaining({ id: DEVICE_B.id })])
    expect(installed.get(DEVICE_B.id)).toBe(URL_C)
    expect(service.status().bridge).toMatchObject({ pending: false })
    expect(await service.setOfflineAlerts(DEVICE_B.id, true, true, URL_C)).toMatchObject({ state: 'owned', pending: false })
  })

  it.each(['A then B', 'B then A'] as const)(
    'reaches the same ownership whichever order the same version answers arrive (%s)',
    async (label) => {
      await begin()
      store.add(DEVICE_B)
      await own()
      await ownDevice(DEVICE_B, URL_C)
      emit({ type: 'bridge', state: 'connecting', error: null })
      installed.clear()
      prepared = null
      ignoreCommit = true
      emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
      await settle()
      const version = store.settings().notifyVersion
      const order: [{ id: string }, { id: string }] = label === 'A then B' ? [DEVICE, DEVICE_B] : [DEVICE_B, DEVICE]
      const urlOf = (id: string) => (id === DEVICE.id ? URL_A : URL_C)
      toCore({ type: 'notifyStatus', phase: 'commit', version, accepted: [order[0].id], rejected: [] })
      await settle()
      expect(service.status().bridge).toMatchObject({ pending: true })
      expect(await service.setOfflineAlerts(order[1].id, true, true, urlOf(order[1].id))).toMatchObject({ state: 'owned', pending: true })
      toCore({ type: 'notifyStatus', phase: 'commit', version, accepted: [order[1].id], rejected: [] })
      await settle()
      expect(service.status().bridge).toMatchObject({ pending: false })
      // The next outage is judged the same whichever answer came first: both phones stay silent
      // and only the bridge posts.
      for (const device of [DEVICE, DEVICE_B]) {
        expect(await service.setOfflineAlerts(device.id, true, true, urlOf(device.id))).toMatchObject({ state: 'owned', relay: true, pending: false })
      }
    }
  )

  it('does not notify for a gap shorter than the grace after a confirmed re-registration', async () => {
    await begin()
    await own()
    emit({ type: 'bridge', state: 'connecting', error: null })
    installed.clear()
    prepared = null
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await settle()
    expect(await service.setOfflineAlerts(DEVICE.id, true, true, URL_A)).toMatchObject({ state: 'owned', pending: false })
    const local: OfflineAlert[] = []
    const phone = new OfflineAlerts((alert) => local.push(alert))
    phone.configure(true, true, 0)
    phone.relay(true, 1)
    phone.connectedAt(1)
    emit({ type: 'bridge', state: 'failed', error: 'reset' })
    phone.disconnectedAt(2)
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1)
    expect(phone.check(2 + OFFLINE_GRACE_MS - 1)).toBe(false)
    phone.connectedAt(3)
    expect(local).toHaveLength(0)
  })

  it('does not replay a settled handoff on a timer', async () => {
    await begin()
    await own()
    const settled = sent.filter((message) => message.type === 'bridgeNotify').length
    await vi.advanceTimersByTimeAsync(300_000)
    expect(sent.filter((message) => message.type === 'bridgeNotify')).toHaveLength(settled)
  })
})
