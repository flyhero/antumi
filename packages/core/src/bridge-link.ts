import { WebSocket } from 'ws'
import { BRIDGE_NOTIFY_FEATURE, bridgeControl, bridgePaths, bridgeUrl, sealNotify, type BridgeNotifyDevice, type BridgeNotifyPhase, type BridgeNotifyReason, type BridgeNotifyStatus } from './bridge-protocol'

// The gateway's side of the bridge (docs/MOBILE.md): a control socket kept open to it, and for each
// phone it announces, a socket opened for that phone, handed to the gateway like one a phone opened
// on the port. The phone link runs over it unchanged.

export type BridgeLinkState = { state: 'connecting' | 'connected' | 'failed'; error: string | null; features?: string[]; notifyReason?: BridgeNotifyReason }

export type BridgeNotify = { devices: BridgeNotifyDevice[] | null; version: number }

export type BridgeLinkOptions = {
  address: string
  id: string
  secret: string
  // A phone's socket, open and with the bridge's hello sent; `from` is the phone's address.
  onSocket(socket: WebSocket, from: string): void
  onState(state: BridgeLinkState): void
  // The bridge's answer to a prepare or commit, so core can finish the handoff.
  onNotifyStatus?(status: BridgeNotifyStatus): void
  // What the bridge should post while this computer cannot answer, per phone, with the version
  // that came before. Sent as a prepare until core commits what the bridge accepted.
  notify?: BridgeNotify
  // For tests of a local bridge over plain `ws://`: production only sends a push address over a
  // `wss://` control link whose certificate Node verified, or one the operator explicitly trusts.
  allowPlainNotify?: boolean
}

const RETRY_MS = [1_000, 5_000, 15_000, 30_000, 60_000]
const PING_MS = 25_000

export class BridgeLink {
  private control: WebSocket | null = null
  private retry: NodeJS.Timeout | null = null
  private pinger: NodeJS.Timeout | null = null
  private attempts = 0
  private stopped = false
  private ready = false
  private features: string[] = []
  private notify: BridgeNotify

  constructor(private readonly options: BridgeLinkOptions) {
    this.notify = options.notify ?? { devices: null, version: 0 }
  }

  start(): void {
    this.stopped = false
    this.connect()
  }

  // The list core wants the bridge to hold. `prepare` asks it to validate, `commit` installs what
  // it accepted. A bridge that does not know this form is never sent one.
  setNotify(notify: BridgeNotify, phase: BridgeNotifyPhase = 'commit'): void {
    this.notify = notify
    if (this.ready && this.control?.readyState === WebSocket.OPEN) this.sendNotify(this.control, phase)
  }

  // Null is sent too: it is how the bridge learns the notices were turned off. Sealed with this
  // computer's secret, so the push address never crosses the control link in the clear.
  private sendNotify(control: WebSocket, phase: BridgeNotifyPhase): void {
    if (!this.features.includes(BRIDGE_NOTIFY_FEATURE)) return
    // The bridge refuses to read a push address over a plain link; do not even send one. Node
    // verifies a `wss://` certificate unless the operator deliberately disabled it.
    if (!this.options.allowPlainNotify && !/^wss:\/\//i.test(bridgeUrl(this.options.address))) return
    const sealed = sealNotify(this.notify.devices, this.notify.version, this.options.secret, phase)
    control.send(JSON.stringify({ type: 'notify', sealed }))
  }

  stop(): void {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    if (this.pinger) clearInterval(this.pinger)
    this.control?.close()
    this.control = null
  }

  private connect(): void {
    const { address, id, secret } = this.options
    this.options.onState({ state: 'connecting', error: null })
    const control = new WebSocket(`${bridgeUrl(address)}${bridgePaths.computer(id)}`, { handshakeTimeout: 10_000 })
    this.control = control
    let alive = true
    let reason: string | null = null
    control.on('open', () => {
      control.send(JSON.stringify({ secret }))
      this.pinger = setInterval(() => {
        // No pong since the last ping: the way to the bridge is gone, though no close said so.
        if (!alive) control.terminate()
        alive = false
        control.ping()
      }, PING_MS)
      this.pinger.unref()
    })
    control.on('pong', () => (alive = true))
    control.on('message', (data) => {
      const message = bridgeControl(data.toString())
      if (!message) return
      if (message.type === 'ready') {
        this.attempts = 0
        this.ready = true
        this.features = message.features
        // A new control connection carries no grants the bridge kept from an earlier one, and this
        // computer's standing requests are still what the user last chose: ask again. Core then
        // re-confirms with a newer prepare, which supersedes this one.
        this.sendNotify(control, 'prepare')
        this.options.onState({ state: 'connected', error: null, features: message.features, ...(message.notify ? { notifyReason: message.notify } : {}) })
      } else if (message.type === 'notifyStatus') {
        this.options.onNotifyStatus?.(message)
      } else {
        this.answer(message.stream, message.from)
      }
    })
    control.on('unexpected-response', (_request, response) => {
      reason = `HTTP ${response.statusCode}`
      control.terminate()
    })
    control.on('error', (error) => {
      reason = reason ?? error.message
    })
    control.on('close', (code, why) => {
      if (this.pinger) clearInterval(this.pinger)
      if (this.control !== control || this.stopped) return
      this.control = null
      this.ready = false
      this.features = []
      this.options.onState({ state: 'failed', error: code === 4401 ? 'wrong-secret' : why.toString() || reason || `closed ${code}` })
      const delay = RETRY_MS[Math.min(this.attempts, RETRY_MS.length - 1)]!
      this.attempts += 1
      this.retry = setTimeout(() => this.connect(), delay)
      this.retry.unref()
    })
  }

  private answer(stream: string, from: string): void {
    const { address, id, secret } = this.options
    const socket = new WebSocket(`${bridgeUrl(address)}${bridgePaths.accept(id, stream)}`, { handshakeTimeout: 10_000, maxPayload: 66 * 1024 })
    socket.on('error', () => socket.terminate())
    socket.once('open', () => {
      socket.send(JSON.stringify({ secret }))
      this.options.onSocket(socket, from)
    })
  }
}
