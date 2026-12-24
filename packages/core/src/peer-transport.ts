import { randomUUID } from 'node:crypto'
import os from 'node:os'
import type { Readable, Writable } from 'node:stream'
import {
  PeerPairConfirm, PeerPairRefuse, decodeFrames, encodeFrame,
  PEER_WIRE_HELLO, PEER_WIRE_PAIR_CONFIRM, PEER_WIRE_PAIR_REFUSE, PEER_WIRE_RPC, PEER_WIRE_VERSION, type NodeIdentity
} from '@antumi/protocol/node'
import { PeerService } from './peer-service'
import { sshFailureFrom } from './peer-ssh'
import { Rejection } from './rejection'

// The cross-host channel (docs/PRD 跨主机智能体团队, FR-01): this node reaches a paired target over
// SSH, exchanges identities in a handshake, and pairs when the other side confirms. The channel is
// a pair of byte streams — the stdio of the ssh process this node starts on the target — carrying
// peer-wire frames. The real spawn lives beside the ssh wrapper (desktop); tests stand theirs in.
//
// This file covers the pairing handshake, the channel's life, and the rpc frames that ride it once
// the pair is written: `call` puts a json-rpc frame on the wire and resolves with the peer's answer
// (design-T9b §4). The channel dropping fails every pending call rather than leaving them hanging.
export type PeerTransportOptions = {
  // This node's own identity, sent in every hello.
  identity: () => NodeIdentity
  // Starts the peer bridge on the target; the streams are its stdio.
  spawn: (target: string) => { stdin: Writable; stdout: Readable; stderr: Readable | null }
  now?: () => number
  // How long the handshake waits for the other side's answer before the channel is dropped.
  // Configurable per PRD FR-01 (MC-03): the owner may take a while to confirm, so the default is
  // 60 seconds, not the 15 seconds the channel originally used.
  handshakeTimeoutMs?: number
  // Notifies the hub when a pairing channel comes up or drops, so the initiator can mark its
  // in-flight works unreachable and reconnect them on recovery (FR-06).
  onConnected?: (peerId: string) => void
  onDisconnected?: (peerId: string) => void
  // The far node answered a handshake saying this pairing is revoked (FR-09/MC-04): drop the local
  // copy of that node's teams and its pending pushes too.
  onRevoked?: (peerId: string) => void
}

// The handshake wait for the owner's pairing decision (PRD FR-01): 60 seconds by default,
// overridable through ANTUMI_PEER_HANDSHAKE_TIMEOUT_MS for a site that wants a different wait.
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 60_000
// How long a call may wait for the peer's answer before it fails as channel-timeout (design-T9b
// §4): a hung bridge or a stalled ssh must not hold the caller forever. `remoteWorks.dispatch`
// may legally wait in the executor's capacity queue, so its callers pass a longer timeout that
// covers it.
export const PEER_CALL_TIMEOUT_MS = 120_000
// One epoch per channel instance: a re-dial counts its sequence from 1 again under a new epoch,
// so the far side accepts the reset instead of mistaking the lower sequence for a replay, while
// frames from an older channel (or an older process) stay bound by the far side's age window
// (FR-10).

export function handshakeTimeoutFromEnv(): number {
  const raw = Number(process.env.ANTUMI_PEER_HANDSHAKE_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HANDSHAKE_TIMEOUT_MS
}

// A call the transport made and is waiting on: the peer's answer settles it, a dropped channel fails
// it. `method` rides along only for the failure's message, never the payload.
type PendingCall = { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string }

// The peer's error frame keeps the rejection it threw: `{ code, message, data: { reason, payload } }`
// (FR-07/FR-09). Unpack it so callers see the business reason (project-dirty, config-conflict,
// session-gone) instead of a generic transport failure; an older peer without `data.reason` still
// reads as `peer-error`.
function remoteRejection(error: unknown, method: string): Rejection {
  const frame = (error ?? {}) as { message?: unknown; data?: { reason?: unknown; payload?: unknown } }
  const reason = typeof frame.data?.reason === 'string' && frame.data.reason ? frame.data.reason : 'peer-error'
  const message = typeof frame.message === 'string' && frame.message ? frame.message : `对端调用 ${method} 失败`
  return new Rejection(reason, message, undefined, frame.data?.payload)
}

export class PeerTransport {
  private peerId: string | null = null
  private stdin: Writable | null = null
  private stdout: Readable | null = null
  private buffer: Buffer = Buffer.alloc(0)
  // Set the moment the channel drops, before `closed` settles, so a drop is noticed at once.
  private down = false
  private closedSettled = false
  private closedNow: () => void = () => {}
  // Settles when the channel drops, so the caller can tell a live channel from a dead one.
  closed = new Promise<void>((resolve) => { this.closedNow = resolve })
  // Calls made over the channel and waiting on the peer's answer.
  private pending = new Map<number, PendingCall>()
  private nextId = 1
  // Monotonic sequence per channel for the peer's replay check (FR-10). Memory only: a restart
  // starts at 1 again under a new epoch, and pre-restart frames stay bound by the far side's age
  // window, not by a cross-host clock comparison.
  private nextSeq = 1
  private readonly epoch = randomUUID()
  // The route that reads rpc frames off the channel once the handshake is done.
  private routing: ((chunk: Buffer) => void) | null = null
  // The tail of ssh's stderr, so a refused login or unconfirmed host key is reported at once
  // with a useful hint instead of a bare channel timeout (FR-01).
  private stderrText = ''
  private abortHandshake: ((error: Error) => void) | null = null
  // Whether the pairing record currently counts this channel as one of its live connections
  // (FR-06): the record goes disconnected only when its last connection closes.
  private channelHeld = false

  constructor(private readonly service: PeerService, private readonly options: PeerTransportOptions) {}

  // Dials the peer's target, sends the hello with its pairing request, and resolves once the other
  // side confirms (the pair is written) or refuses (the request is dropped). The channel stays up
  // after this resolves, until it drops.
  async connect(peerId: string): Promise<void> {
    const peer = this.service.get(peerId)
    if (peer.status === 'revoked') throw new Rejection('peer-revoked', '该节点已撤销互信，不能建立通道')
    // A live channel to the same paired peer is reusable: wait notices, cancellations and results
    // all call connect() before sending, and redialing each time would drop the peer's status on
    // the other side and break its in-flight work (FR-06).
    if (!this.down && this.peerId === peerId && this.stdin && peer.status === 'paired') return
    this.drop()
    const streams = this.options.spawn(peer.target)
    this.peerId = peerId
    this.stdin = streams.stdin
    this.stdout = streams.stdout
    this.buffer = Buffer.alloc(0)
    this.stderrText = ''
    this.down = false
    this.closedSettled = false
    this.closed = new Promise<void>((resolve) => { this.closedNow = resolve })
    streams.stderr?.on('data', (chunk: Buffer) => {
      this.stderrText = (this.stderrText + chunk.toString('utf8')).slice(-2000)
      const failure = this.sshFailure() ?? this.bridgeFailure()
      if (failure && this.abortHandshake) {
        const abort = this.abortHandshake
        this.abortHandshake = null
        abort(failure)
      }
    })
    streams.stdin.on('error', () => {})
    streams.stdout.on('error', () => this.onClosed())
    streams.stdout.on('end', () => this.onClosed())
    streams.stdout.on('close', () => this.onClosed())
    // `name`/`target` describe the far node as this node knows it; `callbackTarget`/`callbackName`
    // describe this node as the far node can dial back and label it (FR-01 双侧各自配置).
    const hostname = os.hostname().trim().slice(0, 80)
    this.stdin.write(encodeFrame({ type: PEER_WIRE_HELLO, payload: { hello: {
      ...this.options.identity(),
      version: PEER_WIRE_VERSION,
      pairing: {
        requestId: peer.id, name: peer.name, target: peer.target, autoAccept: peer.autoAccept,
        ...(peer.callbackTarget ? { callbackTarget: peer.callbackTarget } : {}),
        ...(hostname ? { callbackName: hostname } : {})
      }
    } } }))
    return this.handshake()
  }

  // The handshake: the first frames back decide. Confirm writes the pair; refuse drops the request.
  private handshake(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let done = false
      const finish = (error?: Error) => {
        if (done) return
        done = true
        this.abortHandshake = null
        this.stdout?.off('data', onData)
        clearTimeout(timer)
        if (error) {
          // A failed handshake never leaves a half-open channel behind: the streams are torn down,
          // so a later connect() dials again instead of reusing a transport nobody reads answers
          // on (FR-01). The pairing record keeps its own state.
          this.drop()
          reject(error)
          return
        }
        // The pair is written: from here on the channel carries rpc frames, not pairing control.
        this.startRouting()
        if (this.peerId) {
          this.service.holdChannel(this.peerId, this)
          this.channelHeld = true
          this.options.onConnected?.(this.peerId)
        }
        resolve()
      }
      this.abortHandshake = (error: Error) => {
        this.drop()
        finish(error)
      }
      const onData = (chunk: Buffer) => {
        let decoded: ReturnType<typeof decodeFrames>
        try {
          decoded = decodeFrames(this.buffer = Buffer.concat([this.buffer, chunk]))
          this.buffer = decoded.rest
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)))
          return
        }
        for (const frame of decoded.frames) {
          if (frame.type === PEER_WIRE_PAIR_CONFIRM) {
            const answer = PeerPairConfirm.safeParse(frame.payload)
            if (!answer.success) { finish(new Rejection('invalid-identity', '对端节点身份不完整')); return }
            try {
              // An open request is opened; a channel that is already paired is refreshed (FR-01).
              const held = this.service.get(answer.data.requestId)
              if (held.status === 'paired') this.service.confirmPaired(answer.data)
              else this.service.confirm(answer.data)
              finish()
            } catch (error) { finish(error instanceof Error ? error : new Error(String(error))) }
            return
          }
          if (frame.type === PEER_WIRE_PAIR_REFUSE) {
            const refusal = PeerPairRefuse.safeParse(frame.payload)
            if (!refusal.success) { finish(new Rejection('invalid-refusal', '对端拒绝信息不完整')); return }
            if (refusal.data.reason === 'revoked') {
              // The far node revoked this pairing: revoke here and drop its synced copies too
              // (FR-09/MC-04), so an offline peer that dials in cleans itself up.
              const peerId = refusal.data.requestId
              try { this.service.markRevoked(peerId) } catch { /* record gone */ }
              this.options.onRevoked?.(peerId)
              this.drop()
              finish(new Rejection('peer-revoked', '对端已撤销互信'))
              return
            }
            if (refusal.data.reason === 'version') {
              // The far node speaks an older wire than this hello declared (FR-01): the request is
              // dropped here and the channel torn down, and the user upgrades the far node.
              try { this.service.refuse({ requestId: refusal.data.requestId }) } catch { /* gone */ }
              this.drop()
              finish(new Rejection('peer-version', '对端 Antumi 版本过旧，不支持本端的跨主机通道协议，请先升级对端 Antumi 后重试'))
              return
            }
            try {
              this.service.refuse({ requestId: refusal.data.requestId })
              // A refused pairing is no channel: tear the streams down first, so neither
              // startRouting nor onConnected fires — the request is gone, there is nothing to
              // route and no work to resume (FR-01).
              this.drop()
              finish()
            } catch (error) { finish(error instanceof Error ? error : new Error(String(error))) }
            return
          }
        }
      }
      const timer = setTimeout(() => {
        this.drop()
        finish(this.sshFailure() ?? new Rejection('channel-timeout', '节点通道握手超时'))
      }, this.options.handshakeTimeoutMs ?? handshakeTimeoutFromEnv())
      timer.unref()
      this.stdout?.on('data', onData)
      // A channel that drops mid-handshake fails it rather than waiting for an answer that cannot come.
      void this.closed.then(() => finish(this.sshFailure() ?? this.bridgeFailure() ?? new Rejection('channel-lost', '节点通道已断开')))
    })
  }

  // ssh's own words when the connection itself failed, before any handshake could happen: a refused
  // login or an unconfirmed host key is reported at once with what the operator should do (FR-01).
  private sshFailure(): Rejection | null {
    return sshFailureFrom(this.stderrText)
  }

  // The bridge's last words when the far core refused the handshake: peer-bridge-main writes
  // `[antumi-peer-bridge] <reason>` to stderr and exits, which alone would read as a bare channel
  // drop. The reason is the far core's Rejection as JSON — its business reason and message are the
  // ones the operator can act on; a plain line is its message as-is. Only complete lines count.
  private bridgeFailure(): Rejection | null {
    const at = this.stderrText.lastIndexOf('[antumi-peer-bridge] ')
    if (at === -1) return null
    const line = this.stderrText.slice(at + '[antumi-peer-bridge] '.length)
    const end = line.indexOf('\n')
    if (end === -1) return null
    const text = line.slice(0, end).trim()
    let reason = 'peer-bridge-error'
    let message = text
    try {
      const parsed = JSON.parse(text) as { message?: unknown; data?: { reason?: unknown } }
      if (typeof parsed.message === 'string' && parsed.message) message = parsed.message
      if (typeof parsed.data?.reason === 'string' && parsed.data.reason) reason = parsed.data.reason
    } catch { /* the line is its own message */ }
    return new Rejection(reason, message)
  }

  // Once the pair is written, the channel's frames are rpc answers: route them to the pending call
  // each one carries. A stray pairing frame after this point is ignored — the exchange is over.
  private startRouting(): void {
    if (!this.stdout || this.routing) return
    const route = (chunk: Buffer) => {
      let decoded: ReturnType<typeof decodeFrames>
      try {
        decoded = decodeFrames(this.buffer = Buffer.concat([this.buffer, chunk]))
        this.buffer = decoded.rest
      } catch (error) {
        this.onClosed()
        return
      }
      for (const frame of decoded.frames) {
        if (frame.type !== PEER_WIRE_RPC) continue
        const answer = (frame.payload as { rpc?: { id?: number; result?: unknown; error?: unknown } }).rpc
        if (!answer || typeof answer.id !== 'number') continue
        const held = this.pending.get(answer.id)
        if (!held) continue
        this.pending.delete(answer.id)
        if (answer.error !== undefined) held.reject(remoteRejection(answer.error, held.method))
        else held.resolve(answer.result)
      }
    }
    this.routing = route
    this.stdout.on('data', route)
  }

  // A call over the established channel: the peer's answer resolves it, a dropped channel fails it
  // with `channel-lost`, an answer that never comes fails it as `channel-timeout` after
  // `timeoutMs` (design-T9b §4). Refused once the channel is down or never opened.
  call(method: string, params: unknown, timeoutMs: number = PEER_CALL_TIMEOUT_MS): Promise<unknown> {
    if (!this.stdin || this.down) return Promise.reject(new Rejection('channel-lost', '节点通道已断开'))
    const id = this.nextId++
    const sentAt = this.options.now?.() ?? Date.now()
    const seq = this.nextSeq++
    // Every dispatch, config sync and result carries its epoch, sequence and timestamp (FR-10).
    // The server's replay gate reads them before zod strips them from the handler's params.
    const wireParams = params !== null && typeof params === 'object' && !Array.isArray(params)
      ? { ...params, epoch: this.epoch, seq, sentAt }
      : params
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Rejection('channel-timeout', `对端调用 ${method} 超时`))
      }, timeoutMs)
      timer.unref()
      // The timer is disarmed on either settlement; a channel that drops first fails the call
      // through failAll, and the armed timer then finds nothing to reject.
      const settle = {
        resolve: (value: unknown) => { clearTimeout(timer); resolve(value) },
        reject: (error: Error) => { clearTimeout(timer); reject(error) }
      }
      this.pending.set(id, { resolve: settle.resolve, reject: settle.reject, method })
      this.stdin?.write(encodeFrame({ type: PEER_WIRE_RPC, payload: { rpc: { jsonrpc: '2.0', id, method, params: wireParams } } }))
    })
  }

  // The channel dropped: a paired peer of it goes disconnected (FR-01/FR-06), every pending call
  // fails, and `closed` settles.
  private onClosed(): void {
    if (this.closedSettled) return
    this.closedSettled = true
    this.down = true
    this.releaseHeldChannel()
    this.failAll(new Rejection('channel-lost', '节点通道已断开'))
    if (this.peerId) this.options.onDisconnected?.(this.peerId)
    this.closedNow()
  }

  private failAll(error: Error): void {
    for (const held of this.pending.values()) held.reject(error)
    this.pending.clear()
  }

  private drop(): void {
    this.releaseHeldChannel()
    this.stdin?.end()
    this.stdin = null
    if (this.stdout) {
      this.stdout.removeAllListeners('data')
      this.stdout.removeAllListeners('end')
      this.stdout.removeAllListeners('close')
      this.stdout.removeAllListeners('error')
    }
    this.stdout = null
    this.buffer = Buffer.alloc(0)
    this.peerId = null
    this.routing = null
    this.failAll(new Rejection('channel-lost', '节点通道已断开'))
  }

  // The pairing record stops counting this channel, disconnecting the record only when its last
  // connection is gone (FR-06). Idempotent; safe before the record or the pairing is gone.
  private releaseHeldChannel(): void {
    if (!this.channelHeld || !this.peerId) return
    this.channelHeld = false
    try { this.service.releaseChannel(this.peerId, this) } catch { /* record gone: nothing to mark */ }
  }

  // Tears the channel down for good.
  async close(): Promise<void> {
    this.drop()
    if (!this.closedSettled) {
      this.closedSettled = true
      this.closedNow()
    }
    await this.closed
  }
}