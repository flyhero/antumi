import { execFile, fork, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname, networkInterfaces } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MOBILE_PROTOCOL_VERSION,
  base64Url,
  encodeChatLink,
  conversationAlert,
  conversationWaiting,
  waitingCount,
  encodePairingCode,
  type Conversation,
  type ConversationAlert,
  type MobileAccess,
  type MobileGatewayState,
  type MobileOfflineAlerts,
  type MobilePairing,
  type MobilePlatform,
  type MobilePushPayload,
  type MobilePushSubscription,
  type MobileRelaySetup,
  type MobileWebPushSubscription,
  type MobileFailurePush,
  type WorkFailureNotice,
  type TaskReviewNotice,
  quotaAlertText, quotaTarget, type QuotaAlert, type MobileQuotaPush,
  type MobileTaskReviewPush,
  type MobileStatus
} from '@antumi/protocol'
import { generateKeyPair, keyPairFromPrivate, mobileDeviceId, type NoiseKeyPair } from '@antumi/protocol/mobile'
import { GatewayToCore, type CoreToGateway } from './gateway-ipc'
import { isPrivateAddress } from './gateway'
import { bridgeInstallScript, readBridgeBundle } from './bridge-install'
import { BRIDGE_NOTIFY_FEATURE, normalizeNotifyUrl, type BridgeNotifyDevice, type BridgeNotifyStatus } from './bridge-protocol'
import { MobileBridgeSettings } from './mobile-bridge'
import { MobileRelay, type RelayDeps } from './mobile-relay'
import type { MobileSettings, MobileStore, StoredDevice } from './mobile-store'
import { projectLocation } from './conversation-files'
import { Rejection } from './rejection'
import { encryptWebPush, generateVapidKey, vapidAuthorization, vapidKeyFromJwk, type VapidKey } from './web-push'
import { harmonyNotifyId, type HarmonyNotice, type HarmonyPushSender } from './harmony-push'
import { redact, withoutMachinePaths } from './channel-output'
import { noticeExcerpt } from './notice-excerpt'
import type { Connection } from './rpc-server'

// The phone link's control side (docs/MOBILE.md): settings, the computer's key, pairing, paired
// devices, and the gateway child that owns the port. Core decides who may do what; the gateway
// only carries phones' requests to it.

const PAIRING_MS = 5 * 60_000
const CONFIRM_MS = 2 * 60_000
const RESTART_DELAYS_MS = [1_000, 5_000, 30_000, 60_000]
const PUSH_GAP_MS = 30_000
// A handoff the bridge never answers (it went away mid-request) leaves the phone on its own notice.
const HANDOFF_MS = 15_000
// How long a bridge gets to confirm it dropped a phone before core stops using it.
const REVOKE_MS = 2_000
// How long a phone's acknowledgement waits for the bridge to install its destination.
const COMMIT_MS = 4_000

export type GatewayLink = { send(message: CoreToGateway): void; stop(): void }
export type GatewayLauncher = (onMessage: (message: GatewayToCore) => void, onExit: () => void) => GatewayLink

// From source, through the workspace's tsx, as mcp-command does; packaged, the gateway.mjs bundled
// beside core.mjs, on the same binary as plain Node.
export const forkGateway: GatewayLauncher = (onMessage, onExit) => {
  const fromSource = import.meta.url.endsWith('.ts')
  const script = fileURLToPath(new URL(fromSource ? './gateway-main.ts' : './gateway.mjs', import.meta.url))
  const execArgv = fromSource ? ['--import', new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href] : []
  const child: ChildProcess = fork(script, [], {
    execArgv,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
  })
  child.on('message', (raw) => {
    const message = GatewayToCore.safeParse(raw)
    if (message.success) onMessage(message.data)
  })
  child.once('exit', onExit)
  return {
    send: (message) => {
      if (child.connected) child.send(message)
    },
    stop: () => child.kill('SIGTERM')
  }
}

type OpenPairing = {
  id: string
  psk: string
  expiresAt: number
  uri: string
  request: { name: string; platform: MobilePlatform; code: string; publicKey: string } | null
  timer: NodeJS.Timeout
}

export type MobileServiceOptions = {
  // Where the computer's key lives (<home>/mobile).
  dir: string
  connections: () => Iterable<Connection>
  changed: (status: MobileStatus) => void
  launch?: GatewayLauncher
  now?: () => number
  computerName?: string
  // Interfaces' private addresses, and Tailscale's name for this computer if it has one.
  addresses?: () => Promise<string[]>
  // click: what tapping the push opens on the phone, when phone access has a key.
  post?: (url: string, body: string, click: string | null) => Promise<void>
  // An encrypted push to a phone's own endpoint; the push service's HTTP status.
  webPush?: (endpoint: string, headers: Record<string, string>, body: Uint8Array) => Promise<number>
  // Pushes to HarmonyOS phones through Huawei, when the user gave core a service account for it.
  harmonyPush?: HarmonyPushSender | null
  // What the agent said last in a turn that ended, for the HarmonyOS notice; empty when nothing.
  turnReply?: (conversationId: string, turn: { stageId: string; id: string }) => string
  relay?: Partial<RelayDeps>
}

async function projectDirectory(folder: string): Promise<string> {
  if (path.isAbsolute(folder)) {
    const dir = await realpath(folder).catch(() => null)
    if (dir && (await stat(dir).catch(() => null))?.isDirectory()) return dir
  }
  throw new Rejection('mobile-folder-unavailable', '目录不存在或无法读取')
}

export class MobileService {
  private settings: MobileSettings
  private state: MobileGatewayState = 'off'
  private error: string | null = null
  private link: GatewayLink | null = null
  private stopping = false
  private attempts = 0
  private restartTimer: NodeJS.Timeout | null = null
  private key: NoiseKeyPair | null = null
  private vapid: VapidKey | null = null
  private pairing: OpenPairing | null = null
  private coreUrl: string | null = null
  private known: string[] = []
  private readonly now: () => number
  private readonly seen = new Map<string, Conversation>()
  private readonly pushed = new Map<string, number>()
  private readonly pushedNotices = new Set<string>()
  private readonly relay: MobileRelay
  private readonly bridge: MobileBridgeSettings
  // What the bridge in use reports it can do, from the gateway.
  private bridgeFeatures: string[] = []
  private bridgeNotifyReason: 'no-tls' | 'no-destination' | undefined
  // Grows with each change to the offline-notice handoff, persisted so a core restart neither
  // reuses nor falls behind a phone's confirmed version.
  private notifyVersion: number
  // The handoff in flight. A prepare validated destinations; a phone acknowledges its own, one at
  // a time, and only that commit installs it. `accepted` but not `sent` is the arming window, when
  // the phone has taken its notice out of the way and the bridge is not posting yet. `sent` records
  // commits already asked for: one may have installed even if its answer is missing. `confirmed` is
  // the bridge's answer for this connection and version, and is the only thing that settles a
  // phone here; a persisted ownership from an older version must not stand in for it. `prepared` is
  // whether this bridge connection answered the prepare for this version: until it does, nothing
  // is known to be installed, and a lost request or answer is retried with the same version.
  private handoff: { version: number; accepted: Set<string>; rejected: Set<string>; sent: Set<string>; confirmed: Set<string>; prepared: boolean } | null = null
  private handoffTimer: NodeJS.Timeout | null = null
  private readonly preparedWaiters = new Map<number, () => void>()
  private readonly commitWaiters = new Map<string, () => void>()
  // A bridge removal waits for the prepare that drops every grant to be confirmed. Its version is
  // the only one that may resolve the waiter.
  private revokeWaiter: { version: number; resolve: (confirmed: boolean) => void } | null = null

  constructor(private readonly store: MobileStore, private readonly options: MobileServiceOptions) {
    this.settings = store.settings()
    this.notifyVersion = this.settings.notifyVersion
    this.now = options.now ?? Date.now
    this.bridge = new MobileBridgeSettings(options.dir)
    this.relay = new MobileRelay({ dir: options.dir, changed: () => this.notify(), now: this.now, ...(options.relay ? { deps: options.relay } : {}) })
  }

  // Once core's own server is up: the gateway connects to it for each phone.
  async start(coreUrl: string): Promise<void> {
    this.coreUrl = coreUrl
    void this.refreshAddresses()
    if (this.settings.enabled) await this.launch()
  }

  stop(): void {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.clearHandoffTimer()
    this.revokeWaiter?.resolve(false)
    this.revokeWaiter = null
    for (const resolve of this.preparedWaiters.values()) resolve()
    this.preparedWaiters.clear()
    for (const resolve of this.commitWaiters.values()) resolve()
    this.commitWaiters.clear()
    this.closePairing('shutdown')
    this.link?.stop()
    this.link = null
    this.relay.stop()
  }

  status(): MobileStatus {
    const online = new Set([...this.options.connections()].flatMap((connection) => (connection.mobile ? [connection.mobile.deviceId] : [])))
    const pairing: MobilePairing | null = this.pairing
      ? { id: this.pairing.id, uri: this.pairing.uri, expiresAt: this.pairing.expiresAt, request: this.pairing.request ? { name: this.pairing.request.name, platform: this.pairing.request.platform, code: this.pairing.request.code } : null }
      : null
    return {
      enabled: this.settings.enabled,
      port: this.settings.port,
      state: this.state,
      error: this.error,
      addresses: this.hosts(),
      pairing,
      devices: this.store.devices().map((device) => ({
        id: device.id, name: device.name, platform: device.platform, access: device.access, pairedAt: device.pairedAt,
        lastSeenAt: device.lastSeenAt, offlineAlerts: device.offlineAlerts, offlineRecovery: device.offlineRecovery,
        online: online.has(device.id), push: device.id in this.settings.subscriptions
      })),
      pushUrl: this.settings.pushUrl,
      projectRoot: this.settings.projectRoot,
      extraHosts: this.settings.extraHosts,
      relay: this.relay.status(),
      bridge: this.bridgeStatus()
    }
  }

  // The bridge state with what a phone can expect of it: whether it takes notices, and whether a
  // change is still waiting for it to reconnect.
  private bridgeStatus(): MobileStatus['bridge'] {
    const status = this.bridge.status()
    if (!status) return null
    const configured = this.store.devices().filter((device) => device.offlineAlerts && this.notifyUrl(device) !== null)
    // Pending means a phone's choice has not been confirmed by the bridge yet: either it is not
    // owned, or its handoff is still arming. A bridge that is merely unreachable does not make an
    // already owned phone pending. Only this computer's own rows are known here, never a phone edit
    // that has not reached core.
    const handoff = this.handoff
    const pending = configured.some((device) => !device.notifyRelay) || this.handoffUnanswered() ||
      (handoff !== null && [...handoff.accepted].some((id) => !handoff.confirmed.has(id)))
    return {
      ...status,
      notify: this.bridgeFeatures.includes(BRIDGE_NOTIFY_FEATURE),
      ...(this.bridgeNotifyReason ? { notifyReason: this.bridgeNotifyReason } : {}),
      pending
    }
  }

  async setEnabled(enabled: boolean): Promise<MobileStatus> {
    this.save({ ...this.settings, enabled })
    if (enabled) await this.launch()
    else this.shutdown()
    return this.notify()
  }

  async setPort(port: number): Promise<MobileStatus> {
    this.save({ ...this.settings, port })
    if (this.settings.enabled) {
      this.shutdown()
      await this.launch()
    }
    return this.notify()
  }

  setPushUrl(url: string | null): MobileStatus {
    this.save({ ...this.settings, pushUrl: url })
    this.sendDevices()
    this.sendOfflineAlerts()
    return this.notify()
  }

  async setProjectRoot(folder: string | null): Promise<MobileStatus> {
    const projectRoot = folder === null ? null : await projectDirectory(folder)
    this.save({ ...this.settings, projectRoot })
    return this.notify()
  }

  async sharedProject(folder?: string): Promise<string> {
    const root = this.settings.projectRoot
    const requested = folder ?? root
    if (!root || !requested || !path.isAbsolute(requested) || !projectLocation(requested, [root]).root) {
      throw new Rejection('mobile-folder-not-shared', '请在电脑的「设置 → 手机」选择允许访问的项目目录')
    }
    const resolved = await projectDirectory(requested)
    if (!projectLocation(resolved, [root]).root) throw new Rejection('mobile-folder-not-shared', '目录不在电脑允许访问的范围内')
    return resolved
  }

  async projectFolders(folder?: string) {
    const dir = await this.sharedProject(folder)
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => {
      throw new Rejection('mobile-folder-unavailable', '目录不存在或无法读取')
    })
    const folders = entries.filter((entry) => entry.isDirectory() && entry.name !== '.git')
      .map((entry) => path.join(dir, entry.name)).sort((a, b) => a.localeCompare(b))
    return { path: dir, folders }
  }

  // This phone's own choice, kept so a bridge can push while this computer is offline. Only the one
  // device changes, and only the device on this connection may ask. `relay` stays false until the
  // bridge confirms the new destination, so a destination it cannot reach never silences the phone.
  async setOfflineAlerts(deviceId: string, enabled: boolean, recovery: boolean, url?: string | null, withdraw = false): Promise<MobileOfflineAlerts> {
    const before = this.store.device(deviceId)
    if (!before) throw new Rejection('mobile-device-unknown', `no device ${deviceId}`)
    const proposed = url !== undefined ? url || null : before.notifyUrl
    // One downstream topic is one recipient. Two phones on the same normalized address would each
    // believe the notice is theirs while a single POST reaches both; refuse the second at
    // registration, keeping the phone that already had it.
    if (enabled && proposed) {
      const key = normalizeNotifyUrl(proposed)
      if (!key) throw new Rejection('mobile-offline-topic-invalid', 'the push address is not http or https')
      const taken = this.store.devices().some((device) => device.id !== deviceId && device.offlineAlerts && device.notifyUrl && normalizeNotifyUrl(device.notifyUrl) === key)
      if (taken) throw new Rejection('mobile-offline-topic-taken', 'another phone already uses this push topic')
    }
    // `withdraw` is a phone about to forget the pairing: it must confirm the bridge dropped this
    // device even when its stored choice already reads off, or an unconfirmed earlier attempt would
    // look finished.
    const changed = withdraw || before.offlineAlerts !== enabled || before.offlineRecovery !== recovery ||
      (url !== undefined && before.notifyUrl !== (url || null))
    if (!this.store.setOfflineAlerts(deviceId, enabled, recovery, url)) throw new Rejection('mobile-device-unknown', `no device ${deviceId}`)
    // A phone re-sends its stored choice on every connect; only a real change starts a new handoff,
    // or a reconnect would take ownership back from itself each time. It can still push an
    // unfinished handoff forward, with the version core already holds.
    if (!changed) {
      this.resumeHandoff(false)
      return this.offlineState(deviceId, this.pendingFor(deviceId))
    }
    // A change withdraws this phone's handoff until the bridge installs the replacement after this
    // phone has acknowledged it; the others it did not touch keep theirs. The bridge may still hold
    // the old destination (or a commit may be in flight), so the phone stays out of the way until
    // the bridge explicitly rejects the replacement or confirms the drop.
    const held = Boolean(this.bridge.gatewayConfig()) && (before.notifyRelay || before.notifyArmed)
    this.store.setNotifyRelay(deviceId, false)
    this.store.setNotifyArmed(deviceId, held)
    const version = this.beginHandoff()
    this.sendDevices()
    this.sendOfflineAlerts(deviceId)
    // Turning the notice off withdraws it. Answer only once the bridge confirmed it dropped this
    // phone, or say it could not: a phone about to forget the pairing must not assume a bridge that
    // still holds its topic has stopped posting.
    if (!enabled) {
      const confirmed = this.bridge.gatewayConfig() ? (this.canHandoff() ? await this.waitPrepared(version) : false) : true
      return this.offlineState(deviceId, !confirmed)
    }
    return this.offlineState(deviceId, this.pendingFor(deviceId))
  }

  // The phone persisted the arming state and has stopped its own notice: commit its destination,
  // and answer once the bridge installed it (or with the arming state, to retry on reconnect).
  async ackOfflineAlerts(deviceId: string, version: number): Promise<MobileOfflineAlerts> {
    if (version !== this.notifyVersion || !this.handoff || this.handoff.version !== version) return this.offlineState(deviceId, this.pendingFor(deviceId))
    const device = this.store.device(deviceId)
    const candidate = this.candidates().find((each) => each.id === deviceId)
    if (!device || !candidate || !this.handoff.accepted.has(deviceId)) return this.offlineState(deviceId, this.pendingFor(deviceId))
    // A lost commit reply leaves the bridge installed while core still records no ownership. An ack
    // is idempotent and the bridge's commit is too, so send it again rather than wait forever. An
    // owned phone is already silent, but a new bridge has not confirmed it for this version either.
    if (device.notifyRelay && this.handoff.confirmed.has(deviceId)) return this.offlineState(deviceId, false)
    // A commit may already have installed this phone's destination even though its answer never
    // came back. Persist that before asking again, so neither a timeout nor a restart resumes the
    // phone's own notice while the bridge may be posting. An owned phone is already held back by
    // its ownership; only a first handoff needs the arming marker.
    if (!device.notifyRelay) this.store.setNotifyArmed(deviceId, true)
    const committed = this.waitCommitted(version, deviceId)
    this.handoff.sent.add(deviceId)
    this.link?.send({ type: 'bridgeNotify', notify: [candidate], version, phase: 'commit' })
    // A commit sent by a late acknowledgement has no handoff timer left from the prepare; keep
    // retrying this one until the bridge answers, without starting a new version.
    this.armHandoffTimer()
    await committed
    return this.offlineState(deviceId, this.pendingFor(deviceId))
  }

  private offlineState(deviceId: string, pending?: boolean): MobileOfflineAlerts {
    const device = this.store.device(deviceId)
    if (!device) throw new Rejection('mobile-device-unknown', `no device ${deviceId}`)
    return {
      enabled: device.offlineAlerts, recovery: device.offlineRecovery, relay: device.notifyRelay,
      state: this.relayState(device), available: this.canHandoff(), version: this.notifyVersion,
      ...(pending !== undefined ? { pending } : {})
    }
  }

  // A choice the bridge has not applied yet: a wanted relay not owned, or a configured bridge that
  // cannot take the handoff. The phone shows it as waiting to sync rather than claiming it is done.
  private pendingFor(deviceId: string): boolean {
    const device = this.store.device(deviceId)
    if (!device || !this.bridge.gatewayConfig()) return false
    const wanted = device.offlineAlerts && Boolean(this.notifyUrl(device))
    if (!wanted) return false
    // A commit may be installed at the bridge but not yet confirmed: still waiting to settle.
    if (device.notifyArmed) return true
    // The bridge on this connection has not said yet what it holds. An owned phone whose new bridge
    // has not answered is being re-registered, not settled.
    if (this.handoffUnanswered()) return true
    // Within a handoff, only this connection's answer for this version settles the phone. The
    // persisted ownership an older version left is not that answer.
    const handoff = this.handoff
    if (handoff !== null && handoff.version === this.notifyVersion) return !handoff.confirmed.has(deviceId)
    return !device.notifyRelay
  }

  private handoffUnanswered(): boolean {
    return this.handoff !== null && this.handoff.version === this.notifyVersion && !this.handoff.prepared
  }

  private relayState(device: StoredDevice): MobileOfflineAlerts['state'] {
    if (device.notifyRelay) return 'owned'
    // Responsibility may already be with the bridge: a commit was sent and its answer is missing.
    if (device.notifyArmed) return 'arming'
    if (!this.handoff || this.handoff.version !== this.notifyVersion || !this.handoff.accepted.has(device.id)) return 'local'
    // A commit already sent may have installed the destination even when its answer was lost, so
    // the phone must stay out of the way. Before any commit, a bridge that is still connected is
    // about to install it after this phone acknowledges; one that is gone holds nothing, so the
    // phone may safely take its own notice back.
    return this.handoff.sent.has(device.id) || this.canHandoff() ? 'arming' : 'local'
  }

  setExtraHosts(hosts: readonly string[]): MobileStatus {
    this.save({ ...this.settings, extraHosts: [...new Set(hosts)] })
    this.link?.send({ type: 'hosts', hosts: this.hosts() })
    return this.notify()
  }

  async setRelay(server: string, port: number, bandwidth: number | null = null): Promise<MobileStatus> {
    await this.relay.configure(server, port, bandwidth)
    if (this.link) {
      this.relay.stop()
      this.relay.start(this.settings.port)
    }
    this.link?.send({ type: 'hosts', hosts: this.hosts() })
    return this.notify()
  }

  async removeRelay(): Promise<MobileStatus> {
    await this.relay.remove()
    this.link?.send({ type: 'hosts', hosts: this.hosts() })
    return this.notify()
  }

  async setBridge(address: string): Promise<MobileStatus> {
    // The old bridge must drop what it holds before another one can take over, or it could post
    // for a computer it no longer serves. An unconfirmed withdrawal keeps the old bridge and
    // fails the change instead of detaching a link that still has delivery rights.
    if (!(await this.revokeHandoff())) throw new Rejection('mobile-bridge-revoke-pending', 'the old bridge has not confirmed it dropped the phones')
    await this.bridge.configure(address)
    if (this.link) this.bridge.setState('connecting', null)
    this.bridgeFeatures = []
    // A new bridge has not had any phone's notice handed to it.
    this.store.clearNotifyRelay()
    this.nextVersion()
    this.handoff = null
    this.clearHandoffTimer()
    this.link?.send({ type: 'bridge', bridge: this.bridge.gatewayConfig() })
    this.sendDevices()
    this.beginHandoff()
    this.sendOfflineAlerts()
    return this.notify()
  }

  async removeBridge(): Promise<MobileStatus> {
    // Confirm the withdrawal first: a bridge still holding a phone would post a false outage once
    // the computer's control socket is gone. If it cannot confirm, keep it configured.
    if (!(await this.revokeHandoff())) throw new Rejection('mobile-bridge-revoke-pending', 'the bridge has not confirmed it dropped the phones')
    await this.bridge.remove()
    this.bridgeFeatures = []
    // Nothing future leaves through a bridge that is gone; phones keep their own notice.
    this.store.clearNotifyRelay()
    this.nextVersion()
    this.handoff = null
    this.clearHandoffTimer()
    this.link?.send({ type: 'bridge', bridge: null })
    this.sendDevices()
    this.sendOfflineAlerts()
    return this.notify()
  }

  async bridgeInstallScript(): Promise<{ script: string }> {
    let bundle: Uint8Array
    try {
      bundle = await readBridgeBundle()
    } catch {
      throw new Rejection('mobile-bridge-unbuilt', 'the bridge is not bundled: run pnpm build')
    }
    return { script: bridgeInstallScript(bundle) }
  }

  relaySetup(): MobileRelaySetup {
    const setup = this.relay.setup()
    if (!setup) throw new Rejection('mobile-relay-unset', 'set up the relay first')
    return setup
  }

  async beginPairing(): Promise<MobilePairing> {
    if (this.state !== 'running' || !this.key) throw new Rejection('mobile-not-running', 'turn on phone access first')
    this.closePairing('replaced')
    await this.refreshAddresses()
    const id = randomUUID()
    const psk = base64Url.encode(randomBytes(32))
    const expiresAt = this.now() + PAIRING_MS
    const uri = encodePairingCode({
      v: MOBILE_PROTOCOL_VERSION, name: this.computerName(), key: base64Url.encode(this.key.publicKey),
      pairing: id, psk, port: this.settings.port, hosts: this.hosts(), bridges: this.bridge.phoneUrls()
    })
    const timer = setTimeout(() => this.closePairing('expired'), PAIRING_MS)
    timer.unref()
    this.pairing = { id, psk, expiresAt, uri, request: null, timer }
    this.link?.send({ type: 'pairing', pairing: { id, psk, expiresAt } })
    this.notify()
    return { id, uri, expiresAt, request: null }
  }

  cancelPairing(): MobileStatus {
    this.closePairing('cancelled')
    return this.notify()
  }

  confirmPairing(pairingId: string, access: MobileAccess | null): MobileStatus {
    const pairing = this.pairing
    if (!pairing || pairing.id !== pairingId || !pairing.request) throw new Rejection('mobile-pairing-gone', 'this pairing is no longer open')
    const { request } = pairing
    if (access) {
      const deviceId = mobileDeviceId(base64Url.decode(request.publicKey))
      this.store.add({ id: deviceId, name: request.name, platform: request.platform, publicKey: request.publicKey, access, pairedAt: this.now() })
      this.sendDevices()
      this.link?.send({ type: 'answer', pairingId, answer: { deviceId, access } })
      clearTimeout(pairing.timer)
      this.pairing = null
      this.link?.send({ type: 'pairing', pairing: null })
    } else {
      this.closePairing('refused')
    }
    return this.notify()
  }

  setAccess(deviceId: string, access: MobileAccess): MobileStatus {
    if (!this.store.setAccess(deviceId, access)) throw new Rejection('mobile-device-unknown', `no device ${deviceId}`)
    for (const connection of this.options.connections()) {
      if (connection.mobile?.deviceId === deviceId) connection.mobile.access = access
    }
    this.sendDevices()
    return this.notify()
  }

  revoke(deviceId: string): MobileStatus {
    if (!this.store.remove(deviceId)) throw new Rejection('mobile-device-unknown', `no device ${deviceId}`)
    this.dropSubscription(deviceId)
    this.link?.send({ type: 'revoke', deviceId })
    this.sendDevices()
    // The next prepare leaves the revoked phone out, so the bridge drops it at once.
    this.beginHandoff()
    for (const connection of this.options.connections()) {
      if (connection.mobile?.deviceId === deviceId) connection.close?.()
    }
    return this.notify()
  }

  // Whether a HarmonyOS phone may hand in its Push Kit token (the mobile-push-harmony feature).
  pushesToHarmony(): boolean {
    return Boolean(this.options.harmonyPush)
  }

  // A phone's own pushes: the key its endpoint is registered with, then the endpoint itself.
  async pushKey(connection: Connection): Promise<{ key: string }> {
    if (!connection.mobile) throw new Rejection('mobile-only', 'only a phone registers for pushes')
    return { key: (await this.loadVapid()).publicKey }
  }

  setPush(connection: Connection, subscription: MobilePushSubscription | null): void {
    const deviceId = connection.mobile?.deviceId
    if (!deviceId) throw new Rejection('mobile-only', 'only a phone registers for pushes')
    if (subscription && 'harmony' in subscription && !this.options.harmonyPush) throw new Rejection('mobile-push-unsupported', 'this computer has no Huawei push account')
    if (subscription) this.save({ ...this.settings, subscriptions: { ...this.settings.subscriptions, [deviceId]: subscription } })
    else this.dropSubscription(deviceId)
    this.notify()
  }

  private dropSubscription(deviceId: string): void {
    if (!(deviceId in this.settings.subscriptions)) return
    const { [deviceId]: _gone, ...rest } = this.settings.subscriptions
    this.save({ ...this.settings, subscriptions: rest })
  }

  // system.hello from the gateway, for one phone: from here on core holds the connection to what
  // that device may do. A device revoked meanwhile is refused, and the gateway closes the link.
  authorize(connection: Connection, deviceId: string): void {
    // The handshake fixes which device this connection is; a later hello cannot make it another.
    if (connection.mobile && connection.mobile.deviceId !== deviceId) throw new Rejection('mobile-device-unknown', 'this connection already belongs to another device')
    const device = this.store.device(deviceId)
    if (!device) throw new Rejection('mobile-device-unknown', `no device ${deviceId}`)
    connection.mobile = { deviceId, access: device.access }
    this.store.seen(deviceId, this.now())
    connection.onClose(() => {
      this.store.seen(deviceId, this.now())
      this.notify()
    })
    this.notify()
  }

  // Every conversation change: a push for what the desktop would tell of, when a push address is
  // set. First call per conversation only records it; at start, those already waiting are told of.
  conversationChanged(conversation: Conversation, inSquad: (taskId: string) => boolean): void {
    const before = this.seen.get(conversation.id)
    this.seen.set(conversation.id, conversation)
    const alert = conversationAlert(before, conversation, inSquad)
    if (alert) this.push(conversation, alert)
  }

  seed(conversations: readonly Conversation[]): void {
    // All of them first: a HarmonyOS push counts every conversation waiting for the app's icon.
    for (const conversation of conversations) this.seen.set(conversation.id, conversation)
    for (const conversation of conversations) {
      if (conversationWaiting(conversation)) this.push(conversation, 'waiting')
    }
  }

  conversationDeleted(id: string): void {
    this.seen.delete(id)
  }

  pushWorkFailure(notice: WorkFailureNotice): void {
    if (!this.key || !this.rememberNotice(notice.id)) return
    const payload: MobileFailurePush = {
      v: 2, c: base64Url.encode(this.key.publicKey), id: notice.conversationId, eventId: notice.id,
      kind: notice.kind, reason: notice.reason
    }
    for (const [deviceId, subscription] of Object.entries(this.settings.subscriptions)) {
      if (!('endpoint' in subscription) || subscription.failurePayloadVersion !== payload.v || !this.store.device(deviceId)) continue
      void this.webPush(deviceId, subscription, payload)
    }
  }

  pushQuota(alert: QuotaAlert): void {
    if (!this.key || !this.rememberNotice(alert.id)) return
    const c = base64Url.encode(this.key.publicKey)
    for (const [deviceId, subscription] of Object.entries(this.settings.subscriptions)) {
      if (!('endpoint' in subscription) || subscription.quotaPairedAt === undefined || !this.store.device(deviceId)) continue
      void this.webPush(deviceId, subscription, { v: 4, c, id: quotaTarget(alert), eventId: alert.id, pairedAt: subscription.quotaPairedAt,
        title: alert.subject, zh: quotaAlertText(alert, true).body, en: quotaAlertText(alert, false).body })
    }
  }

  pushTaskReview(notice: TaskReviewNotice): void {
    if (!this.key || !this.rememberNotice(notice.id)) return
    const c = base64Url.encode(this.key.publicKey)
    for (const [deviceId, subscription] of Object.entries(this.settings.subscriptions)) {
      if (!('endpoint' in subscription) || subscription.taskReviewPairedAt === undefined || !this.store.device(deviceId)) continue
      void this.webPush(deviceId, subscription, { v: 3, c, id: notice.taskId, eventId: notice.id, pairedAt: subscription.taskReviewPairedAt })
    }
  }

  private rememberNotice(id: string): boolean {
    if (!this.settings.enabled || this.pushedNotices.has(id)) return false
    this.pushedNotices.add(id)
    if (this.pushedNotices.size > 500) this.pushedNotices.delete(this.pushedNotices.values().next().value!)
    return true
  }

  private push(conversation: Conversation, alert: ConversationAlert): void {
    const url = this.settings.pushUrl
    const phones = Object.entries(this.settings.subscriptions)
    if (!url && !phones.length) return
    // Each crash transition is a separate process exit, even after a failed turn or recent exit.
    if (alert !== 'crashed') {
      const turn = alert === 'finished' || alert === 'finishedAsking' ? conversation.lastTurn : null
      const key = turn
        ? `${conversation.id}:turn:${turn.stageId}:${turn.id}`
        : `${conversation.id}:${alert}:${conversation.chat?.request?.requestId ?? ''}`
      const last = this.pushed.get(key)
      if (last !== undefined && (turn || this.now() - last < PUSH_GAP_MS)) return
      this.pushed.set(key, this.now())
      if (this.pushed.size > 500) this.pushed.delete(this.pushed.keys().next().value!)
    }
    // Only that something happened: an ntfy topic may be read by its server, so no titles or text.
    // The tap target names the conversation by its random ID alone.
    const click = this.key ? encodeChatLink({ computer: base64Url.encode(this.key.publicKey), conversation: conversation.id }) : null
    const body = alert === 'waiting' ? '有会话在等你确认或回答' : alert === 'crashed' ? '有会话的 Agent 意外退出了' : alert === 'finishedAsking' ? '有会话本轮结束，并留了一个问题' : '有会话本轮结束了'
    if (url) {
      const post = this.options.post ?? defaultPost
      void post(url, body, click).catch((error: unknown) => console.error('[antumi-core] phone push failed:', error instanceof Error ? error.message : error))
    }
    // A phone's own endpoint gets the title as well: only that phone can read it.
    if (this.key && phones.length) {
      const payload: MobilePushPayload = { v: 1, c: base64Url.encode(this.key.publicKey), id: conversation.id, alert, title: conversation.title.slice(0, 200) }
      const harmony: HarmonyNotice | null = this.options.harmonyPush && phones.some(([, subscription]) => 'harmony' in subscription)
        ? { title: payload.title || 'Antumi', body: this.harmonyBody(conversation, alert), open: click, replaces: harmonyNotifyId(conversation.id), badge: waitingCount(this.seen.values()) }
        : null
      for (const [deviceId, subscription] of phones) {
        if (!('harmony' in subscription)) void this.webPush(deviceId, subscription, payload)
        else if (harmony) void this.harmonyPush(deviceId, subscription.harmony, harmony)
      }
    }
  }

  // Huawei shows the notice itself, so it carries the words, in Chinese: what the agent said last,
  // or the question it asks, as a chat app's notice would. An approval's command stays on the
  // computer. Huawei's servers see the title and this text, as with any app's push through it.
  private harmonyBody(conversation: Conversation, alert: ConversationAlert): string {
    const request = conversation.chat?.request
    const question = () => (request?.kind === 'question' ? this.quoted(conversation, request.title) : '')
    switch (alert) {
      case 'crashed':
        return 'Agent 意外退出了'
      case 'waiting': {
        const asked = question()
        return asked ? `等你回答：${asked}` : '在等你确认或回答'
      }
      case 'finishedAsking': {
        const asked = question()
        return asked ? `留了一个问题：${asked}` : '本轮结束，留了一个问题'
      }
      case 'finished': {
        const turn = conversation.lastTurn
        const reply = turn ? this.options.turnReply?.(conversation.id, turn) : ''
        return (reply && this.quoted(conversation, reply)) || '本轮结束了'
      }
    }
  }

  // Without anything that looks like a secret, or where things are on this computer.
  private quoted(conversation: Conversation, text: string): string {
    const roots = conversation.projectPaths.map((root) => ({ root, name: path.basename(root) }))
    return noticeExcerpt(redact(withoutMachinePaths(text, homedir(), roots)).text)
  }

  private async harmonyPush(deviceId: string, token: string, notice: HarmonyNotice): Promise<void> {
    const send = this.options.harmonyPush
    if (!send) return
    try {
      const result = await send(token, notice)
      if (result === 'gone') {
        const current = this.settings.subscriptions[deviceId]
        if (current && 'harmony' in current && current.harmony === token) {
          this.dropSubscription(deviceId)
          this.notify()
        }
      }
    } catch (error) {
      console.error('[antumi-core] phone push failed:', error instanceof Error ? error.message : error)
    }
  }

  private async webPush(deviceId: string, subscription: MobileWebPushSubscription, payload: MobilePushPayload | MobileFailurePush | MobileTaskReviewPush | MobileQuotaPush): Promise<void> {
    try {
      const vapid = await this.loadVapid()
      const body = encryptWebPush(new TextEncoder().encode(JSON.stringify(payload)), subscription.p256dh, subscription.auth)
      const headers = { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high', Authorization: vapidAuthorization(subscription.endpoint, vapid, this.now()) }
      const status = await (this.options.webPush ?? defaultWebPush)(subscription.endpoint, headers, body)
      // Gone for good: the phone unregistered, or its distributor dropped the endpoint.
      if (status === 404 || status === 410) {
        const current = this.settings.subscriptions[deviceId]
        if (current && 'endpoint' in current && current.endpoint === subscription.endpoint) {
          this.dropSubscription(deviceId)
          this.notify()
        }
      } else if (status >= 400) {
        console.error(`[antumi-core] phone push failed: HTTP ${status}`)
      }
    } catch (error) {
      console.error('[antumi-core] phone push failed:', error instanceof Error ? error.message : error)
    }
  }

  private async loadVapid(): Promise<VapidKey> {
    if (this.vapid) return this.vapid
    await mkdir(this.options.dir, { recursive: true, mode: 0o700 })
    const file = path.join(this.options.dir, 'vapid.json')
    try {
      const key = vapidKeyFromJwk(JSON.parse(await readFile(file, 'utf8')))
      if (key) return (this.vapid = key)
    } catch {
      // None yet: made below. Phones registered with a lost key register again when they connect.
    }
    const jwk = generateVapidKey()
    await writeFile(file, JSON.stringify(jwk), { mode: 0o600 })
    await chmod(file, 0o600)
    this.vapid = vapidKeyFromJwk(jwk)
    if (!this.vapid) throw new Error('could not make a VAPID key')
    return this.vapid
  }

  private save(settings: MobileSettings): void {
    this.settings = settings
    this.store.saveSettings(settings)
  }

  private notify(): MobileStatus {
    const status = this.status()
    this.options.changed(status)
    return status
  }

  private computerName(): string {
    return this.options.computerName ?? hostname().replace(/\.local$/, '')
  }

  // What phones are told to try, at most 16: the interfaces' addresses, then the relay's and the
  // user's own, which keep their place however many the interfaces have.
  private hosts(): string[] {
    const relay = this.relay.address()
    const added = [...new Set([...(relay ? [relay] : []), ...this.settings.extraHosts])]
    const own = this.known.filter((host) => !added.includes(host)).slice(0, Math.max(0, 16 - added.length))
    return [...own, ...added].slice(0, 16)
  }

  private async refreshAddresses(): Promise<void> {
    try {
      this.known = await (this.options.addresses ?? localAddresses)()
      this.link?.send({ type: 'hosts', hosts: this.hosts() })
    } catch {
      // Keep what was known.
    }
  }

  private async loadKey(): Promise<NoiseKeyPair> {
    if (this.key) return this.key
    await mkdir(this.options.dir, { recursive: true, mode: 0o700 })
    const file = path.join(this.options.dir, 'key.json')
    try {
      const saved: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (typeof saved === 'object' && saved !== null && 'privateKey' in saved && typeof saved.privateKey === 'string') {
        this.key = keyPairFromPrivate(base64Url.decode(saved.privateKey))
        return this.key
      }
    } catch {
      // None yet: made below. A key that cannot be read is replaced, and phones pair again.
    }
    const key = generateKeyPair()
    await writeFile(file, JSON.stringify({ privateKey: base64Url.encode(key.privateKey) }), { mode: 0o600 })
    await chmod(file, 0o600)
    this.key = key
    return key
  }

  private async launch(): Promise<void> {
    if (this.link || !this.coreUrl) return
    const key = await this.loadKey()
    this.stopping = false
    this.state = 'starting'
    this.error = null
    const launcher = this.options.launch ?? forkGateway
    let link: GatewayLink | null = null
    link = launcher((message) => this.onGateway(message), () => {
      if (this.link !== link) return
      this.link = null
      this.closePairing('shutdown')
      if (this.stopping || !this.settings.enabled) {
        this.state = 'off'
      } else if (this.state !== 'failed' || this.error !== 'port-in-use') {
        // It went away by itself: try again, more slowly each time.
        this.state = 'starting'
        const delay = RESTART_DELAYS_MS[Math.min(this.attempts, RESTART_DELAYS_MS.length - 1)]!
        this.attempts += 1
        this.restartTimer = setTimeout(() => void this.launch(), delay)
        this.restartTimer.unref()
      }
      this.notify()
    })
    this.link = link
    link.send({ type: 'start', config: { port: this.settings.port, privateKey: base64Url.encode(key.privateKey), coreUrl: this.coreUrl, computerName: this.computerName() } })
    this.sendDevices()
    link.send({ type: 'hosts', hosts: this.hosts() })
    link.send({ type: 'bridge', bridge: this.bridge.gatewayConfig() })
    // A restarted gateway or core re-registers every standing request, so a confirmed handoff
    // survives it without the phone having to ask again.
    this.beginHandoff()
    if (this.bridge.gatewayConfig()) this.bridge.setState('connecting', null)
    this.relay.start(this.settings.port)
    this.notify()
  }

  private shutdown(): void {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.closePairing('shutdown')
    this.link?.stop()
    this.link = null
    this.relay.stop()
    this.bridge.setState('off', null)
    this.state = 'off'
    this.error = null
  }

  private onGateway(message: GatewayToCore): void {
    if (message.type === 'listening') {
      this.state = 'running'
      this.error = null
      this.attempts = 0
    } else if (message.type === 'failed') {
      this.state = 'failed'
      this.error = message.reason === 'port-in-use' ? 'port-in-use' : message.message
    } else if (message.type === 'bridge') {
      this.bridgeFeatures = message.state === 'connected' ? message.features ?? [] : []
      this.bridgeNotifyReason = message.state === 'connected' ? message.notifyReason : undefined
      this.bridge.setState(message.state, message.error)
      if (message.state === 'connected' && this.canHandoff()) {
        // A bridge that reconnected holds nothing from the old control socket: register every
        // standing request again. A confirmed ownership is never taken back just because the link
        // blipped; a removal or a real change is what withdraws it.
        this.beginHandoff()
      } else if (message.state !== 'connected') {
        // The bridge may still be running and post what it installed, so keep the handoff: a phone
        // whose commit was sent but not answered stays armed rather than resuming its own notice.
        // Phones only accepted so far hold nothing at the bridge and are told they may go back to
        // local once the link is gone.
        this.clearHandoffTimer()
        for (const resolve of this.commitWaiters.values()) resolve()
        this.commitWaiters.clear()
        this.sendOfflineAlerts()
      }
      this.sendOfflineAlerts()
    } else if (message.type === 'notifyStatus') {
      this.onNotifyStatus(message)
    } else {
      this.paired(message)
      return
    }
    this.notify()
  }

  // A phone completed the handshake with the open pairing's code: the user confirms on this
  // computer, comparing the code both screens show. The code is spent whatever they answer.
  private paired(message: Extract<GatewayToCore, { type: 'paired' }>): void {
    const pairing = this.pairing
    if (!pairing || pairing.id !== message.pairingId || pairing.request || pairing.expiresAt <= this.now()) {
      this.link?.send({ type: 'answer', pairingId: message.pairingId, answer: { rejected: 'expired' } })
      return
    }
    pairing.request = { name: message.hello.name, platform: message.hello.platform, code: message.code, publicKey: message.publicKey }
    clearTimeout(pairing.timer)
    pairing.timer = setTimeout(() => this.closePairing('timeout'), CONFIRM_MS)
    pairing.timer.unref()
    this.link?.send({ type: 'pairing', pairing: null })
    this.notify()
  }

  private closePairing(reason: string): void {
    const pairing = this.pairing
    if (!pairing) return
    clearTimeout(pairing.timer)
    this.pairing = null
    if (pairing.request) this.link?.send({ type: 'answer', pairingId: pairing.id, answer: { rejected: reason } })
    this.link?.send({ type: 'pairing', pairing: null })
    if (reason === 'expired' || reason === 'timeout') this.notify()
  }

  private sendDevices(): void {
    this.link?.send({
      type: 'devices',
      devices: this.store.devices().map(({ id, publicKey, access, offlineAlerts, offlineRecovery, notifyRelay }) => ({ id, publicKey, access, offlineAlerts, offlineRecovery, offlineRelay: notifyRelay }))
    })
  }

  // Only this phone's own topic: the computer-wide one is for conversation notices, and sharing it
  // would send every offline notice to every phone subscribed to it.
  private notifyUrl(device: StoredDevice): string | null {
    return device.notifyUrl
  }

  // Whether a handoff can be made at all: a bridge is set up and says it takes one.
  private canHandoff(): boolean {
    return Boolean(this.bridge.gatewayConfig()) && this.bridgeFeatures.includes(BRIDGE_NOTIFY_FEATURE)
  }

  // What the bridge should post while this computer is offline, per phone: each has its own
  // recipient, switch and recovery choice, so one phone's change never alters another's. A phone
  // the user enabled with its own topic is a standing request; only the commit makes it ownership.
  private candidates(): BridgeNotifyDevice[] {
    if (!this.bridge.gatewayConfig()) return []
    return this.store.devices().flatMap((device) => {
      const url = this.notifyUrl(device)
      if (!device.offlineAlerts || !url) return []
      return [{ id: device.id, name: this.computerName(), url, recovery: device.offlineRecovery, utcOffsetMinutes: -new Date().getTimezoneOffset() }]
    })
  }

  // Ask the bridge to validate every standing destination. Ownership is not touched here: a phone
  // keeps its own notice until it has persisted the arming state, acknowledged the version, and
  // the bridge has installed that phone's destination. A newer change replaces the list and the
  // version, so an older answer can never decide who owns a notice.
  private beginHandoff(): number {
    const version = this.nextVersion()
    this.clearHandoffTimer()
    this.handoff = null
    // No bridge is configured, so nothing can be holding a destination.
    if (!this.bridge.gatewayConfig()) {
      this.store.clearNotifyRelay()
      return version
    }
    const devices = this.candidates()
    // A bridge that is merely unreachable may still hold what it installed; only its answer (or a
    // confirmed removal) may take that state away. Clearing it here would resume a phone's own
    // notice while the bridge is still posting.
    if (!this.canHandoff()) return version
    this.handoff = { version, accepted: new Set(), rejected: new Set(), sent: new Set(), confirmed: new Set(), prepared: false }
    this.sendPrepare(version)
    this.armHandoffTimer()
    return version
  }

  // A prepare installs nothing: sending the same version again only asks the bridge which of the
  // current destinations it takes, so a lost request or a lost answer never needs a new version.
  private sendPrepare(version: number): void {
    const devices = this.candidates()
    this.link?.send({ type: 'bridgeNotify', notify: devices.length > 0 ? devices : null, version, phase: 'prepare' })
  }

  private nextVersion(): number {
    this.notifyVersion += 1
    this.save({ ...this.settings, notifyVersion: this.notifyVersion })
    return this.notifyVersion
  }

  private onNotifyStatus(status: BridgeNotifyStatus): void {
    if (status.version !== this.notifyVersion) return
    if (this.revokeWaiter?.version === status.version && status.phase === 'prepare') {
      // A prepare that dropped every destination is the confirmation core waits for; the bridge
      // has already stopped posting, whatever happens to the bookkeeping commit.
      this.revokeWaiter.resolve(true)
      this.revokeWaiter = null
      this.store.clearNotifyRelay()
      this.handoff = null
      if (status.phase === 'prepare') {
        this.sendDevices()
        this.sendOfflineAlerts()
        this.notify()
      }
      return
    }
    if (!this.canHandoff()) return
    if (status.phase === 'prepare') {
      if (!this.handoff || this.handoff.version !== status.version) return
      const handoff = this.handoff
      handoff.prepared = true
      handoff.accepted = new Set(status.accepted)
      handoff.rejected = new Set(status.rejected.map((entry) => entry.id))
      // A phone the bridge refused, or the computer no longer names, may notify locally again: the
      // prepare also withdraws its old grant. Anything it accepted stays out of the way.
      for (const device of this.store.devices()) {
        if (handoff.accepted.has(device.id)) continue
        handoff.sent.delete(device.id)
        handoff.confirmed.delete(device.id)
        if (device.notifyRelay) this.store.setNotifyRelay(device.id, false)
        if (device.notifyArmed) this.store.setNotifyArmed(device.id, false)
      }
      const resolve = this.preparedWaiters.get(status.version)
      this.preparedWaiters.delete(status.version)
      resolve?.()
      if (handoff.accepted.size === 0) {
        this.handoff = null
        this.clearHandoffTimer()
      } else {
        // A phone already armed (it stopped its own notice) or owned is installed again without
        // asking: a restarted bridge or core holds nothing. Its persisted state only keeps the
        // phone silent while this commit is unconfirmed; the bridge's answer is what settles it.
        const known = this.candidates().filter((device) => {
          const stored = this.store.device(device.id)
          return handoff.accepted.has(device.id) && !handoff.confirmed.has(device.id) && Boolean(stored?.notifyRelay || stored?.notifyArmed)
        })
        if (known.length > 0) {
          for (const device of known) handoff.sent.add(device.id)
          this.link?.send({ type: 'bridgeNotify', notify: known, version: status.version, phase: 'commit' })
        }
      }
      // Accepted phones that are not armed yet now take their own notice out of the way and
      // acknowledge; the arming notification is also how a reconnected phone learns what it owes.
      this.sendDevices()
      this.sendOfflineAlerts()
      this.notify()
      return
    }
    if (!this.handoff || this.handoff.version !== status.version) return
    const handoff = this.handoff
    const accepted = new Set(status.accepted)
    // Only now does the bridge deliver these phones' notices, and only this answer confirms them
    // for this connection and version.
    for (const id of accepted) {
      this.store.setNotifyRelay(id, true)
      this.store.setNotifyArmed(id, false)
      handoff.confirmed.add(id)
      this.resolveCommit(status.version, id)
    }
    // An explicitly rejected destination is not in effect: the phone may send its own notice.
    for (const entry of status.rejected) {
      if (accepted.has(entry.id)) continue
      this.store.setNotifyRelay(entry.id, false)
      this.store.setNotifyArmed(entry.id, false)
      handoff.accepted.delete(entry.id)
      handoff.rejected.add(entry.id)
      handoff.confirmed.delete(entry.id)
      this.resolveCommit(status.version, entry.id)
    }
    for (const device of this.store.devices()) {
      if (device.notifyRelay && !accepted.has(device.id) && !handoff.accepted.has(device.id)) this.store.setNotifyRelay(device.id, false)
    }
    if (this.handoffSettled(handoff)) {
      this.handoff = null
      this.clearHandoffTimer()
    }
    this.sendDevices()
    this.sendOfflineAlerts()
    this.notify()
  }

  private resolveCommit(version: number, deviceId: string): void {
    const key = `${version}:${deviceId}`
    const resolve = this.commitWaiters.get(key)
    this.commitWaiters.delete(key)
    resolve?.()
  }

  // True once this connection and version confirmed every destination the handoff still owns. A
  // timeout only retries until then; it never treats an unresolved commit as "never installed", and
  // a persisted ownership from an older version is not a confirmation.
  private handoffSettled(handoff: { accepted: Set<string>; confirmed: Set<string> }): boolean {
    return [...handoff.accepted].every((id) => handoff.confirmed.has(id))
  }

  // Drop every grant the current bridge holds, and wait for the prepare that drops them to be
  // confirmed. An unconfirmed withdrawal leaves the bridge configured: detaching a control link
  // that still has delivery rights would let it post a false outage after core let go.
  private async revokeHandoff(): Promise<boolean> {
    if (!this.bridge.gatewayConfig()) {
      this.store.clearNotifyRelay()
      return true
    }
    if (!this.canHandoff()) {
      // No control link, so nothing can confirm a withdrawal. With no grant this is already safe;
      // with one (or with a phone that wanted one or had a commit in flight, whose answer core
      // cannot see) keep the bridge and let the caller report it rather than detach a link that may
      // still post.
      if (this.store.devices().some((device) => device.notifyRelay || device.notifyArmed || (device.offlineAlerts && device.notifyUrl))) return false
      this.store.clearNotifyRelay()
      return true
    }
    const version = this.nextVersion()
    this.clearHandoffTimer()
    this.handoff = null
    const confirmed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.revokeWaiter?.version !== version) return
        this.revokeWaiter = null
        resolve(false)
      }, REVOKE_MS)
      timer.unref()
      this.revokeWaiter = { version, resolve: (ok) => { clearTimeout(timer); resolve(ok) } }
    })
    this.link?.send({ type: 'bridgeNotify', notify: null, version, phase: 'prepare' })
    const ok = await confirmed
    if (ok) {
      this.store.clearNotifyRelay()
      this.sendDevices()
      this.sendOfflineAlerts()
      // The prepare already withdrew every grant; the commit is bookkeeping and may be lost.
      this.link?.send({ type: 'bridgeNotify', notify: null, version, phase: 'commit' })
    }
    return ok
  }

  private armHandoffTimer(): void {
    this.clearHandoffTimer()
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = null
      // A timeout never drops an unresolved handoff: a commit already sent may be installed at the
      // bridge, and an unanswered prepare may already have applied a drop. Ask again instead, and
      // keep the phone's explicit state as it is until an answer settles it. While the control link
      // is gone nothing can answer: stay paused and let the reconnection register the handoff.
      const handoff = this.handoff
      if (!handoff || handoff.version !== this.notifyVersion) return
      if (!this.canHandoff() || !this.link) return
      this.resumeHandoff()
    }, HANDOFF_MS)
    this.handoffTimer.unref()
  }

  // Push the handoff in flight forward without a new version: ask again for a prepare this
  // connection never answered (the same version is idempotent), and repeat only commits that may
  // have installed a destination but were not confirmed. Once everything is settled or waiting on
  // the phone's acknowledgement, nothing is retried on a timer.
  //
  // A phone's own reconnect pushes an unanswered prepare forward; it does not immediately repeat a
  // commit that was just sent, which the timeout already does and which a repeated reconnect would
  // otherwise turn into a burst.
  private resumeHandoff(retryCommit = true): void {
    const handoff = this.handoff
    if (!handoff || handoff.version !== this.notifyVersion || !this.canHandoff() || !this.link) return
    if (!handoff.prepared) {
      this.sendPrepare(handoff.version)
      this.armHandoffTimer()
      return
    }
    if (!retryCommit) return
    const unconfirmed = this.candidates().filter((device) =>
      handoff.accepted.has(device.id) && handoff.sent.has(device.id) && !handoff.confirmed.has(device.id))
    if (unconfirmed.length === 0) {
      this.clearHandoffTimer()
      return
    }
    this.link?.send({ type: 'bridgeNotify', notify: unconfirmed, version: handoff.version, phase: 'commit' })
    this.armHandoffTimer()
  }

  private clearHandoffTimer(): void {
    if (this.handoffTimer) clearTimeout(this.handoffTimer)
    this.handoffTimer = null
  }

  // Resolves when this version's prepare has been answered, or after a bounded wait.
  private waitPrepared(version: number): Promise<boolean> {
    if (!this.handoff || this.handoff.version !== version) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.preparedWaiters.delete(version); resolve(false) }, REVOKE_MS)
      timer.unref()
      this.preparedWaiters.set(version, () => { clearTimeout(timer); resolve(true) })
    })
  }

  // Resolves when the bridge installs this phone's destination for this version, or after a wait.
  private waitCommitted(version: number, deviceId: string): Promise<boolean> {
    const key = `${version}:${deviceId}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.commitWaiters.delete(key); resolve(false) }, COMMIT_MS)
      timer.unref()
      this.commitWaiters.set(key, () => { clearTimeout(timer); resolve(true) })
    })
  }

  // Tell each connected phone its explicit handoff state. Ownership does not follow the control
  // link's momentary state: only a commit or an explicit removal changes it.
  private sendOfflineAlerts(deviceId?: string): void {
    const available = this.bridgeFeatures.includes(BRIDGE_NOTIFY_FEATURE)
    for (const connection of this.options.connections()) {
      const id = connection.mobile?.deviceId
      if (!id || (deviceId !== undefined && id !== deviceId)) continue
      const device = this.store.device(id)
      if (!device) continue
      connection.notify('mobile.offlineAlerts', {
        enabled: device.offlineAlerts, recovery: device.offlineRecovery,
        relay: device.notifyRelay, state: this.relayState(device), available, pending: this.pendingFor(id), version: this.notifyVersion
      })
    }
  }
}

async function defaultPost(url: string, body: string, click: string | null): Promise<void> {
  // ntfy opens Click on a tap; services without it ignore the header.
  const headers: Record<string, string> = { Title: 'Antumi', Tags: 'antumi', ...(click ? { Click: click } : {}) }
  const response = await fetch(url, { method: 'POST', body, headers, signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
}

async function defaultWebPush(endpoint: string, headers: Record<string, string>, body: Uint8Array): Promise<number> {
  const response = await fetch(endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) })
  return response.status
}

// This machine's private IPv4 addresses, Wi-Fi and Ethernet before the rest, then Tailscale's DNS
// name for it, which keeps working when the addresses change.
export async function localAddresses(): Promise<string[]> {
  const found: { address: string; rank: number }[] = []
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4' || !isPrivateAddress(entry.address) || entry.address.startsWith('169.254.')) continue
      const tailscale = entry.address.startsWith('100.')
      found.push({ address: entry.address, rank: tailscale ? 2 : /^(en|eth|wl|wi)/i.test(name) ? 0 : 1 })
    }
  }
  const addresses = found.sort((a, b) => a.rank - b.rank).map((each) => each.address)
  const name = await tailscaleName()
  return [...new Set(name ? [...addresses, name] : addresses)]
}

function tailscaleName(): Promise<string | null> {
  const candidates = process.platform === 'darwin' ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'] : ['tailscale']
  const attempt = (index: number): Promise<string | null> => {
    const command = candidates[index]
    if (!command) return Promise.resolve(null)
    return new Promise((resolve) => {
      execFile(command, ['status', '--json'], { timeout: 2_000, windowsHide: true }, (error, stdout) => {
        if (error) {
          resolve(attempt(index + 1))
          return
        }
        try {
          const status: unknown = JSON.parse(stdout)
          const self = typeof status === 'object' && status !== null && 'Self' in status ? status.Self : null
          const dns = typeof self === 'object' && self !== null && 'DNSName' in self && typeof self.DNSName === 'string' ? self.DNSName.replace(/\.$/, '') : ''
          resolve(dns || null)
        } catch {
          resolve(null)
        }
      })
    })
  }
  return attempt(0)
}
