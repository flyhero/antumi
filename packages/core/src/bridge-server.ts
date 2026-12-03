import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns'
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIPv4, isIPv6, type LookupFunction } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  BRIDGE_NOTIFY_FEATURE, bridgeHelloSecret, bridgeNotifyMessage, isBridgeId, isBridgeStream, normalizeNotifyUrl,
  type BridgeControl, type BridgeNotifyDevice, type BridgeNotifyMessage, type BridgeNotifyReason, type BridgeNotifyStatus
} from './bridge-protocol'
export { openNotify, sealNotify } from './bridge-protocol'

// The bridge, run on the user's own server (bridge-server-main.ts, docs/MOBILE.md). It pairs a
// phone's socket with one its computer opens for it and passes messages across unchanged; it holds
// no key of the phone link and cannot read what passes. A computer proves itself with the secret it
// gave the first time its id was seen.

export type BridgeRecord = { hash: string; seenAt: number }

export type ResolvedAddress = { address: string; family: number }

// The destinations an administrator allows offline notices to leave through. A computer may ask
// for any URL, so the server's own operator names what may be reached, whatever the computer or a
// DNS answer says.
export type BridgeNotifyPolicy = {
  // host or host:port; a bare host allows any port.
  hosts: readonly string[]
  // Loopback and private addresses are refused unless the operator says otherwise (a self-hosted
  // ntfy on the same machine); tests use this.
  allowPrivate?: boolean
}

export type BridgeServerOptions = {
  port: number
  host?: string
  // Computers seen before, by id; `persist` is told when that changes.
  records?: Record<string, BridgeRecord>
  persist?: (records: Record<string, BridgeRecord>) => void
  now?: () => number
  limits?: Partial<typeof LIMITS>
  // How long a computer must stay gone before its bridge posts; a reconnect before then is silent.
  notifyGraceMs?: number
  // What a notice may be posted to; without it the bridge advertises no notice capability at all
  // and a computer that asks falls back to its own phone-side notice.
  notify?: BridgeNotifyPolicy
  // For tests; an ntfy-style POST otherwise.
  post?: (url: string, body: string, title: string, addresses?: readonly ResolvedAddress[]) => Promise<void>
  // For tests; the DNS resolver otherwise. A callback API: Node 14.17's ESM loader cannot import
  // `node:dns/promises`, and this bundle runs on whatever Node the user's server already has.
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>
  // For tests; whether this control socket is confidential (TLS, or a trusted proxy over loopback).
  secure?: (request: IncomingMessage) => boolean
  // The operator says a TLS reverse proxy on this same host forwards to the bridge over loopback.
  // Without this, a bare loopback `ws://` is not trusted with a push address: the proxy hop would
  // be a local test, not a verified channel the operator chose.
  trustLoopbackProxy?: boolean
}

// One phone's notice: what the computer allows, and where the bridge may actually connect.
type DeviceTarget = { notify: BridgeNotifyDevice; addresses: ResolvedAddress[] }

type NotifyRejection = { id: string; reason: string }

// A handoff the bridge validated but has not installed: the computer must commit it first. Until
// then an older target for the same phone keeps posting, unless the computer changed or withdrew it.
type Prepared = { version: number; accepted: Map<string, DeviceTarget>; rejected: NotifyRejection[] }

// What this round renders for one phone. Frozen when the round begins, so a reconnect that brings a
// new name or time zone still retries the same notice the outage actually sent.
type FrozenNotice = { name: string; utcOffsetMinutes: number }

// One address's recovery in a round. The attempt count survives a control blip, so a short drop
// neither forgets the recovery owed nor refills its bounded retry budget.
type RecoveryAttempt = {
  attempts: number
  // A POST is on its way; a resume waits for it instead of starting a second.
  posting: boolean
  // Its outcome is decided, so no later commit or reconnect posts to this address again this round.
  settled: boolean
}

// One outage's delivery. Kept apart from any later outage, so a slow POST can only settle the
// round that started it, and the recovery it owes can never be mistaken for the next one's.
type Outage = {
  // The round this delivery belongs to. A later outage supersedes a recovery this one has not
  // sent: a "recovered" line would contradict the newer offline notice.
  round: number
  // The computer's last authenticated moment when this round began. Frozen here, so a reconnect,
  // a slow DNS answer or a 503 retry cannot rewrite the time this outage reports.
  lastOnlineAt: number
  // The name and zone this round renders per phone, frozen at the same moment as the time.
  frozen: Map<string, FrozenNotice>
  // Phones whose offline notice a downstream accepted, and the address that received it; a
  // recovery only follows one of these, and only at that address: a phone that moved its topic
  // must not get a "recovered" line on a topic that never saw the outage.
  delivered: Map<string, string>
  // All of this round's notices, whether or not they reached a phone; a recovery never overtakes it.
  posting: Promise<void>
  // Phones of this round whose recovery is settled: sent, refused for good, or out of budget, so a
  // replayed commit adds no second.
  recovered: Set<string>
  // Recoveries by normalized address, kept across a reconnect so only the owed ones resume.
  recovery: Map<string, RecoveryAttempt>
}

// Kept only in memory: the addresses may carry a topic that others on its server can read.
type NotifyState = {
  devices: Map<string, DeviceTarget>
  // The newest handoff validated for this computer, waiting for its commit.
  prepared: Prepared | null
  // When this computer's control socket last answered, in the computer's meaning of online.
  lastSeenAt: number
  timer: NodeJS.Timeout | null
  // The outage whose notices are going out, from the grace firing until the computer is back.
  outage: Outage | null
  // The outage a reconnected computer is recovering: its recovery waits for that round's posts.
  recovering: Outage | null
  // The newest outage round. Only it may recover; a new round retires every earlier claim.
  round: number
  // A reconnect ended an outage that was reported; wait briefly for the computer's new settings,
  // then send each recovery, so a phone it just removed gets none.
  reconcile: NodeJS.Timeout | null
  // The newest settings accepted, so a message overtaken by a newer one is ignored.
  version: number
  // Whether this control socket may be trusted with a push address at all.
  secure: boolean
}

const LIMITS = {
  // Each phone link carries one Noise message, at most 64 KiB, per WebSocket message.
  maxPayload: 70 * 1024,
  streamsPerComputer: 8,
  // How long a phone waits for its computer to answer.
  answerMs: 10_000,
  // What a phone may send before its computer answers: its opening and first handshake message.
  heldMessages: 8,
  connectionsPerMinute: 60,
  computers: 10_000,
  // Past this much queued toward a slow side, the faster side is paused.
  highWater: 1024 * 1024
}
const HELLO_MS = 5_000
const PING_MS = 30_000
const NOTIFY_GRACE_MS = 90_000
// A reconnected computer's new settings arrive at once; past this, its old settings stand.
const RECONCILE_MS = 1_000
const PUSH_TIMEOUT_MS = 10_000
const RESPONSE_LIMIT_BYTES = 8 * 1024
// A downstream that explicitly refuses (or is briefly unavailable) gets a bounded retry. A lost
// response is not retried: the notice may already have been delivered, and a second one is worse.
const PUSH_ATTEMPTS = 3
const PUSH_RETRY_MS = 120
// ASCII only: Node refuses a non-Latin-1 header value, which is what a Chinese title was.
const PUSH_TITLE = 'Antumi'
// A matching URL is one publication: two phones subscribed to the same topic would otherwise get
// two copies of the same outage.
const PUSH_RETRYABLE = /^HTTP (429|5\d\d)$/

type Waiting = { id: string; phone: WebSocket; held: { data: RawData; binary: boolean }[]; timer: NodeJS.Timeout }

export class BridgeServer {
  private readonly http: Server
  private readonly sockets: WebSocketServer
  private readonly records: Map<string, BridgeRecord>
  private readonly computers = new Map<string, WebSocket>()
  private readonly notices = new Map<string, NotifyState>()
  private readonly waiting = new Map<string, Waiting>()
  private readonly streams = new Map<string, number>()
  private readonly hits = new Map<string, number[]>()
  private readonly limits: typeof LIMITS
  private readonly now: () => number
  private pinger: NodeJS.Timeout | null = null
  private stopped = false
  // Grows on every stop: a POST or DNS answer that was already on its way can then never act for a
  // later run of this same server.
  private epoch = 0
  // Sockets that answered the last ping; one that did not by the next is gone.
  private readonly aliveSockets = new WeakSet<WebSocket>()

  constructor(private readonly options: BridgeServerOptions) {
    this.limits = { ...LIMITS, ...options.limits }
    this.now = options.now ?? Date.now
    this.records = new Map(Object.entries(options.records ?? {}))
    this.sockets = new WebSocketServer({ noServer: true, maxPayload: this.limits.maxPayload })
    this.http = createServer((request, response) => {
      response.writeHead(request.url === '/' ? 200 : 404, { 'content-type': 'text/plain' })
      response.end(request.url === '/' ? 'Antumi bridge\n' : 'Not found\n')
    })
    this.http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => this.upgrade(request, socket, head))
  }

  start(): Promise<number> {
    this.stopped = false
    return new Promise((resolve, reject) => {
      this.http.once('error', reject)
      this.http.listen(this.options.port, this.options.host, () => {
        const address = this.http.address()
        this.pinger = setInterval(() => this.ping(), PING_MS)
        this.pinger.unref()
        resolve(typeof address === 'object' && address ? address.port : this.options.port)
      })
    })
  }

  stop(): Promise<void> {
    this.stopped = true
    this.epoch += 1
    if (this.pinger) clearInterval(this.pinger)
    this.pinger = null
    for (const state of this.notices.values()) {
      if (state.timer) clearTimeout(state.timer)
      if (state.reconcile) clearTimeout(state.reconcile)
      state.outage = null
      state.recovering = null
    }
    this.notices.clear()
    this.computers.clear()
    this.sockets.clients.forEach((socket) => socket.terminate())
    return new Promise((resolve) => this.http.close(() => resolve()))
  }

  // Whether work started for this run of the server may still act. A retry or DNS answer that
  // outlived stop() must not post, and starting again must not revive it.
  private running(epoch: number): boolean {
    return !this.stopped && epoch === this.epoch
  }

  // A push address is a bearer secret; it may only cross a channel whose confidentiality is
  // verified (TLS to this bridge or to a proxy in front of it). Anything else gets no capability,
  // so the computer and phone keep the notice local.
  private features(secure: boolean): string[] {
    return secure && this.options.notify && this.options.notify.hosts.length > 0 ? [BRIDGE_NOTIFY_FEATURE] : []
  }

  // What the bridge would need to be able to push, when it cannot. A push address is a bearer
  // secret, so a plain control link is never enough; the operator must either terminate TLS in
  // front of the bridge or say a local proxy forwards over loopback.
  private notifyReason(secure: boolean): BridgeNotifyReason | undefined {
    if (!this.options.notify || this.options.notify.hosts.length === 0) return 'no-destination'
    if (!secure) return 'no-tls'
    return undefined
  }

  private secure(request: IncomingMessage): boolean {
    if (this.options.secure) return this.options.secure(request)
    if ('encrypted' in request.socket && request.socket.encrypted === true) return true
    if (!this.options.trustLoopbackProxy) return false
    // With the operator's say-so, a TLS proxy on this host forwarding over loopback. A remote
    // client's `x-forwarded-proto` is its own claim, so it is never believed.
    const remote = (request.socket.remoteAddress ?? '').toLowerCase()
    return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  }

  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const from = request.socket.remoteAddress ?? ''
    const secure = this.secure(request)
    const refuse = (status: 400 | 404 | 429) => {
      const reason = status === 400 ? 'Bad Request' : status === 404 ? 'Not Found' : 'Too Many Requests'
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`)
    }
    if (this.limited(from)) return refuse(429)
    let pathname: string
    try {
      pathname = new URL(request.url ?? '/', 'http://bridge').pathname
    } catch {
      return refuse(400)
    }
    const [version, kind, id, stream] = pathname.split('/').filter(Boolean)
    if (version !== 'v1' || !isBridgeId(id)) return refuse(404)
    const accept = (then: (socket: WebSocket) => void) => this.sockets.handleUpgrade(request, socket, head, (ws) => {
      this.aliveSockets.add(ws)
      ws.on('pong', () => this.aliveSockets.add(ws))
      then(ws)
    })
    if (kind === 'computer') return accept((ws) => this.computer(ws, id, secure))
    if (kind === 'phone') {
      // Turned away before the socket opens, so a phone trying several addresses moves on at once.
      if (!this.computers.has(id)) return refuse(404)
      if ((this.streams.get(id) ?? 0) >= this.limits.streamsPerComputer) return refuse(429)
      return accept((ws) => this.phone(ws, id, from))
    }
    if (kind === 'accept' && isBridgeStream(stream) && this.waiting.get(stream)?.id === id) {
      return accept((ws) => this.answer(ws, id, stream))
    }
    refuse(404)
  }

  private limited(from: string): boolean {
    const recent = (this.hits.get(from) ?? []).filter((at) => this.now() - at < 60_000)
    recent.push(this.now())
    this.hits.set(from, recent)
    if (this.hits.size > 10_000) {
      for (const [address, times] of this.hits) if (times.every((at) => this.now() - at >= 60_000)) this.hits.delete(address)
    }
    return recent.length > this.limits.connectionsPerMinute
  }

  // The first message on a computer's socket proves it is that computer. The secret is kept for the
  // socket's life only, to open its sealed notice settings.
  private hello(ws: WebSocket, id: string, then: (secret: string) => void): void {
    const timer = setTimeout(() => ws.close(4401, 'no hello'), HELLO_MS)
    ws.once('message', (data) => {
      clearTimeout(timer)
      const secret = bridgeHelloSecret(rawText(data))
      if (!secret) {
        ws.close(4400, 'bad hello')
        return
      }
      const hash = createHash('sha256').update(secret).digest()
      const record = this.records.get(id)
      if (!record) {
        if (this.records.size >= this.limits.computers) {
          ws.close(4429, 'full')
          return
        }
        this.records.set(id, { hash: hash.toString('base64'), seenAt: this.now() })
        this.save()
      } else if (!timingSafeEqual(Buffer.from(record.hash, 'base64'), hash)) {
        ws.close(4401, 'wrong secret')
        return
      } else if (this.now() - record.seenAt > 86_400_000) {
        record.seenAt = this.now()
        this.save()
      }
      then(secret)
    })
  }

  private computer(ws: WebSocket, id: string, secure: boolean): void {
    this.hello(ws, id, (secret) => {
      if (this.stopped) {
        ws.close(1001, 'stopping')
        return
      }
      const state = this.noticeState(id)
      this.computers.get(id)?.close(4000, 'replaced')
      this.computers.set(id, ws)
      state.secure = secure
      // Back before the grace ran out, or after a push was sent: the latter gets its recovery.
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = null
      }
      // This socket proved itself with the secret, so it counts as an online moment.
      state.lastSeenAt = this.now()
      // A new control connection is a new generation: its settings are the computer's current ones,
      // even if a restarted core counts from zero again.
      state.version = -1
      state.prepared = null
      // A reconnect ends the outage in progress, whichever version of the computer it is: give the
      // new settings a moment to arrive, then recover what is no longer named. The notices may
      // still be posting; the recovery waits for them and only answers an accepted one. A round
      // still owed a recovery after a brief second drop is retried the same way.
      if (state.outage || state.recovering) this.waitForReconcile(id, ws, state)
      const reason = this.notifyReason(secure)
      ws.send(JSON.stringify({ type: 'ready', features: this.features(secure), ...(reason ? { notify: reason } : {}) } satisfies BridgeControl))
      ws.on('pong', () => {
        // Only the socket that still is this computer's may say it is online.
        if (this.computers.get(id) === ws) state.lastSeenAt = this.now()
      })
      ws.on('message', (data) => {
        // A message from a socket already replaced must not change settings or "last online".
        if (this.computers.get(id) !== ws) return
        const message = bridgeNotifyMessage(rawText(data), secret)
        if (!message) return
        state.lastSeenAt = this.now()
        this.receiveNotify(id, ws, state, message)
      })
      ws.on('close', () => {
        if (this.computers.get(id) !== ws) return
        this.computers.delete(id)
        this.wentOffline(id, state)
      })
    })
    ws.on('error', () => ws.terminate())
  }

  private noticeState(id: string): NotifyState {
    const known = this.notices.get(id)
    if (known) return known
    const state: NotifyState = {
      devices: new Map(), prepared: null, lastSeenAt: this.now(), timer: null,
      outage: null, recovering: null, round: 0, reconcile: null, version: 0, secure: false
    }
    this.notices.set(id, state)
    return state
  }

  // The computer names what it now wants. A prepare validates and removes what it withdrew; a
  // commit installs exactly what the matching prepare accepted. A computer from before this form
  // sends only a commit, which is validated here the same way.
  private receiveNotify(id: string, ws: WebSocket, state: NotifyState, message: BridgeNotifyMessage): void {
    // A push address is a bearer secret: without a confidential control link the bridge never reads
    // one, so the computer and phone keep the notice local.
    if (!state.secure) return
    if (message.version < state.version) return
    const epoch = this.epoch
    if (message.phase === 'prepare') void this.prepare(id, ws, state, message.notify ?? [], message.version, epoch)
    else void this.commit(id, ws, state, message.notify, message.version, epoch)
  }

  // A prepare validates every destination and installs nothing. It does withdraw grants the
  // computer no longer names or moved, so a phone it took away stops posting at once even if the
  // commit never comes. A destination this bridge cannot reach is rejected; the phone keeps its
  // own notice until a later commit installs an accepted one.
  private async prepare(id: string, ws: WebSocket, state: NotifyState, notify: BridgeNotifyDevice[], version: number, epoch: number): Promise<void> {
    state.version = version
    state.prepared = null
    // A device already installed wins a duplicate topic: a second phone on the same address is
    // refused rather than sharing it silently.
    const ordered = [...notify].sort((a, b) => Number(state.devices.has(b.id)) - Number(state.devices.has(a.id)))
    // A moved or withdrawn destination loses its grant before any DNS lookup can yield, so an older
    // recovery still resolving cannot read the old grant and post to a topic this prepare dropped.
    // An unchanged normalized address keeps its grant: the same input must not withdraw it.
    const requested = new Map(notify.map((device) => [device.id, normalizeNotifyUrl(device.url)]))
    for (const [key, installed] of state.devices) {
      if (requested.get(key) !== normalizeNotifyUrl(installed.notify.url)) state.devices.delete(key)
    }
    const accepted = new Map<string, DeviceTarget>()
    const rejected: NotifyRejection[] = []
    const taken = new Map<string, string>()
    for (const device of ordered) {
      const key = normalizeNotifyUrl(device.url)
      if (!key) {
        rejected.push({ id: device.id, reason: 'destination' })
        continue
      }
      if (taken.has(key)) {
        rejected.push({ id: device.id, reason: 'duplicate' })
        continue
      }
      const target = await this.authorize(device)
      if (!this.current(id, ws, state, version, epoch)) return
      if (target) {
        accepted.set(device.id, target)
        taken.set(key, device.id)
      } else {
        rejected.push({ id: device.id, reason: 'destination' })
      }
    }
    if (!this.current(id, ws, state, version, epoch)) return
    // Whatever this prepare did not accept loses its grant now, including one whose new address
    // was refused or moved: until the commit installs the new address, the old one must not post.
    for (const [key, installed] of [...state.devices]) {
      const next = accepted.get(key)
      if (!next || normalizeNotifyUrl(next.notify.url) !== normalizeNotifyUrl(installed.notify.url)) state.devices.delete(key)
    }
    state.prepared = { version, accepted, rejected }
    this.reply(ws, { type: 'notifyStatus', version, phase: 'prepare', accepted: [...accepted.keys()], rejected })
  }

  // A commit installs exactly the prepared destinations it names, and leaves every other installed
  // grant alone: core acknowledges one phone at a time, because a phone must first persist that it
  // has stopped its own notice. A computer that does not know the two-step form sends only a
  // commit; that replaces the whole set, as it always did.
  private async commit(id: string, ws: WebSocket, state: NotifyState, notify: BridgeNotifyDevice[] | null, version: number, epoch: number): Promise<void> {
    const prepared = state.prepared?.version === version ? state.prepared : null
    state.version = version
    const installed: string[] = []
    let rejected: NotifyRejection[] = []
    if (prepared) {
      const declared = new Set((notify ?? []).map((device) => device.id))
      for (const [key, target] of prepared.accepted) {
        if (!declared.has(key)) continue
        state.devices.set(key, target)
        installed.push(key)
      }
      rejected = prepared.rejected
    } else {
      const accepted = new Map<string, DeviceTarget>()
      const taken = new Map<string, string>()
      for (const device of notify ?? []) {
        const key = normalizeNotifyUrl(device.url)
        if (!key || taken.has(key)) {
          rejected.push({ id: device.id, reason: key ? 'duplicate' : 'destination' })
          continue
        }
        const target = await this.authorize(device)
        if (!this.current(id, ws, state, version, epoch)) return
        if (target) {
          accepted.set(device.id, target)
          taken.set(key, device.id)
        } else {
          rejected.push({ id: device.id, reason: 'destination' })
        }
      }
      if (!this.current(id, ws, state, version, epoch)) return
      state.devices = accepted
      installed.push(...accepted.keys())
    }
    // A legacy commit carries the whole set, so nothing is left to acknowledge; a two-step commit
    // keeps what it accepted for the other phones still to acknowledge.
    if (!prepared) state.prepared = null
    this.reply(ws, { type: 'notifyStatus', version, phase: 'commit', accepted: installed, rejected })
    this.finishReconcile(id, ws, state, epoch)
  }

  // The reconnected computer's settings are in: it is online again, so the outage in progress is
  // over. Every commit of this reconnect may bring another phone back, so each one runs the
  // round's recovery; it is idempotent per phone and waits for the offline notices it answers.
  private finishReconcile(id: string, ws: WebSocket, state: NotifyState, epoch: number): void {
    if (!this.running(epoch) || this.computers.get(id) !== ws) return
    if (state.reconcile) {
      clearTimeout(state.reconcile)
      state.reconcile = null
    }
    if (state.outage) {
      state.recovering = state.outage
      state.outage = null
    }
    if (state.recovering) this.recoverRound(id, state, state.recovering, epoch)
  }

  private current(id: string, ws: WebSocket, state: NotifyState, version: number, epoch: number): boolean {
    return this.running(epoch) && state.secure && this.computers.get(id) === ws && state.version === version
  }

  private reply(ws: WebSocket, status: BridgeNotifyStatus): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(status))
  }

  // A computer from before this form may reconnect without saying anything about notices. If the
  // settings it does not repeat arrive in time they handle the recovery themselves; otherwise what
  // the bridge still holds is recovered here, so the next outage is not mistaken for this one.
  private waitForReconcile(id: string, ws: WebSocket, state: NotifyState): void {
    if (state.reconcile) clearTimeout(state.reconcile)
    const epoch = this.epoch
    state.reconcile = setTimeout(() => this.finishReconcile(id, ws, state, epoch), RECONCILE_MS)
    state.reconcile.unref()
  }

  // The outage is over: every phone whose notice this round actually delivered, and that the
  // computer still keeps at that address, gets one recovery (if it asked for one). The round waits
  // for its own posts and remembers what it already recovered, so replayed commits add nothing and
  // a later outage has its own round. A recovery still owed when the control link blinks is kept
  // here, with the attempts it has spent, so the next reconnect resumes this round instead of it
  // being silently forgotten.
  private recoverRound(id: string, state: NotifyState, outage: Outage, epoch: number): void {
    void outage.posting.then(() => {
      // A later outage retires this round: its "recovered" line would now be false. Its late
      // answer must not put the round back among those still waiting to recover either.
      if (!this.running(epoch) || outage.round !== state.round) return
      if (outage.delivered.size === 0) {
        this.forgetRecovering(state, outage)
        return
      }
      // Only a phone still installed at the address that got the offline notice may get a recovery:
      // a topic changed mid-outage never saw it, so it must not receive a "recovered" line.
      const due = [...state.devices.values()].filter((target) => {
        const url = outage.delivered.get(target.notify.id)
        return url !== undefined && normalizeNotifyUrl(url) === normalizeNotifyUrl(target.notify.url) &&
          target.notify.recovery && !outage.recovered.has(target.notify.id)
      })
      for (const group of groupByUrl(due)) {
        const key = normalizeNotifyUrl(group[0]!.notify.url) ?? group[0]!.notify.url
        const known = outage.recovery.get(key)
        // An attempt already on its way gets no second, and a decided address is closed for the round.
        if (known?.posting || known?.settled) continue
        const attempt = known ?? { attempts: 0, posting: false, settled: false }
        attempt.posting = true
        outage.recovery.set(key, attempt)
        void this.recoverOne(id, state, outage, group, attempt, epoch)
      }
      this.forgetRecovering(state, outage)
    })
  }

  // A round keeps no recovery once no phone it still reaches is owed one. Until then it stays with
  // the state, so a reconnect can resume exactly what is left.
  private forgetRecovering(state: NotifyState, outage: Outage): void {
    if (state.recovering !== outage) return
    if ([...outage.recovery.values()].some((attempt) => attempt.posting)) return
    const owed = [...state.devices.values()].some((target) => {
      const url = outage.delivered.get(target.notify.id)
      return url !== undefined && normalizeNotifyUrl(url) === normalizeNotifyUrl(target.notify.url) &&
        target.notify.recovery && !outage.recovered.has(target.notify.id)
    })
    if (!owed) state.recovering = null
  }

  // The control socket is gone: each phone whose computer stays gone past the grace is told once,
  // whatever happens to the phone's own link meanwhile.
  private wentOffline(id: string, state: NotifyState): void {
    if (this.stopped || state.devices.size === 0) return
    if (state.timer) clearTimeout(state.timer)
    const epoch = this.epoch
    // The last moment the computer proved it was online: this outage reports it even if a
    // reconnect or a later round changes the state before the notice is posted.
    const lastOnlineAt = state.lastSeenAt
    state.timer = setTimeout(() => {
      state.timer = null
      if (!this.running(epoch) || this.computers.has(id)) return
      // A new outage begins. Any earlier round still owed a recovery loses its eligibility: the
      // computer is gone again, so its "recovered" line would contradict this outage. A response
      // that arrives later cannot revive it.
      state.recovering = null
      state.outage = null
      const owed = [...state.devices.values()]
      if (owed.length === 0) return
      state.round += 1
      const outage: Outage = {
        round: state.round, lastOnlineAt,
        // The render this round reports is fixed here, with its last-online moment, so a reconnect
        // midway through a retry cannot relabel an outage that already went out.
        frozen: new Map(owed.map((target) => [target.notify.id, {
          name: target.notify.name, utcOffsetMinutes: target.notify.utcOffsetMinutes
        }])),
        delivered: new Map(), posting: Promise.resolve(), recovered: new Set(), recovery: new Map()
      }
      state.outage = outage
      outage.posting = Promise.all(groupByUrl(owed).map((group) => this.pushOffline(state, outage, group, epoch)))
        .then(() => undefined)
    }, this.options.notifyGraceMs ?? NOTIFY_GRACE_MS)
    state.timer.unref()
  }

  // The group as it stands now: each phone still installed and still at the address this outage
  // was grouped under. A commit that moved or withdrew any of them takes it out before the next
  // attempt, so a retry never lands on a withdrawn address.
  private stillInstalled(state: NotifyState, group: readonly DeviceTarget[]): DeviceTarget[] {
    return group.flatMap((each) => {
      const now = state.devices.get(each.notify.id)
      return now !== undefined && normalizeNotifyUrl(now.notify.url) === normalizeNotifyUrl(each.notify.url) ? [now] : []
    })
  }

  private async pushOffline(state: NotifyState, outage: Outage, group: DeviceTarget[], epoch: number): Promise<void> {
    // One post per address, however many phones share the topic; the body is the same for all.
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
      if (!this.running(epoch)) return
      const still = this.stillInstalled(state, group)
      if (still.length === 0) return
      const lead = still[0]!
      const target = await this.authorize(lead.notify)
      // A DNS answer or a stop that lands after the attempt began must not become a POST.
      if (!this.running(epoch)) return
      const current = this.stillInstalled(state, still)
      // The address resolved before a commit moved it: judge again rather than posting the old one.
      if (!target) return
      if (current.length === 0) return
      if (normalizeNotifyUrl(current[0]!.notify.url) !== normalizeNotifyUrl(lead.notify.url)) continue
      // This round's frozen last authenticated moment and render, in the computer's own time zone.
      const rendered = outage.frozen.get(current[0]!.notify.id) ?? current[0]!.notify
      const when = notifyTime(outage.lastOnlineAt, rendered.utcOffsetMinutes)
      try {
        await this.push(target, `电脑 ${rendered.name} 已离线，上次在线 ${when}`, PUSH_TITLE)
        for (const each of current) {
          const now = state.devices.get(each.notify.id)
          // A phone this outage no longer names gets no recovery later.
          if (now && normalizeNotifyUrl(now.notify.url) === normalizeNotifyUrl(each.notify.url)) outage.delivered.set(each.notify.id, now.notify.url)
        }
        return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (attempt >= PUSH_ATTEMPTS || !PUSH_RETRYABLE.test(message)) {
          // The address may carry a topic, so never log it.
          console.error('[antumi-bridge] offline notice failed:', message)
          return
        }
        await delay(PUSH_RETRY_MS)
      }
    }
  }

  private async recoverOne(
    id: string, state: NotifyState, outage: Outage, group: DeviceTarget[], attempt: RecoveryAttempt, epoch: number
  ): Promise<void> {
    // A recovery is only owed while this is still the newest round. A stop, a new disconnect past
    // the grace, or a DNS answer that lands after either must not post. A computer that is merely
    // away for a moment keeps the recovery owed: this returns and the next reconnect resumes it
    // with the attempts already spent, so a blink neither drops the line nor refills the budget.
    const retired = () => !this.running(epoch) || outage.round !== state.round
    try {
      for (;;) {
        if (retired() || !this.computers.has(id)) return
        const still = this.stillInstalled(state, group).filter((each) => each.notify.recovery && !outage.recovered.has(each.notify.id))
        if (still.length === 0) return
        const lead = still[0]!
        const target = await this.authorize(lead.notify)
        if (retired() || !this.computers.has(id)) return
        const current = this.stillInstalled(state, still).filter((each) => each.notify.recovery && !outage.recovered.has(each.notify.id))
        // The address moved while it resolved: judge the current one, never the old.
        if (!target || current.length === 0) return
        if (normalizeNotifyUrl(current[0]!.notify.url) !== normalizeNotifyUrl(lead.notify.url)) continue
        const rendered = outage.frozen.get(current[0]!.notify.id) ?? current[0]!.notify
        attempt.attempts += 1
        try {
          await this.push(target, `电脑 ${rendered.name} 已恢复连接`, PUSH_TITLE)
          for (const each of current) outage.recovered.add(each.notify.id)
          attempt.settled = true
          return
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // A spent budget is final. So is an unknown outcome: the downstream may already have
          // accepted it, and a line already delivered cannot be withdrawn by trying again.
          if (attempt.attempts >= PUSH_ATTEMPTS || !PUSH_RETRYABLE.test(message)) {
            for (const each of current) outage.recovered.add(each.notify.id)
            attempt.settled = true
            console.error('[antumi-bridge] recovery notice failed:', message)
            return
          }
          await delay(PUSH_RETRY_MS)
        }
      }
    } finally {
      attempt.posting = false
      this.forgetRecovering(state, outage)
    }
  }

  private push(target: DeviceTarget, body: string, title: string): Promise<void> {
    const post = this.options.post ?? defaultPost
    return post(target.notify.url, body, title, target.addresses)
  }

  // Only a destination the operator named, resolving to an address they allowed. The resolved
  // address is kept and used for the POST, so a DNS answer cannot change it afterwards. A fresh
  // resolution is checked again at dispatch, so a rotated record is still held to the policy.
  private async authorize(notify: BridgeNotifyDevice): Promise<DeviceTarget | null> {
    const policy = this.options.notify
    if (!policy || policy.hosts.length === 0) return null
    let url: URL
    try {
      url = new URL(notify.url)
    } catch {
      return null
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    // Credentials must not travel over the plain control link or into a log line.
    if (url.username || url.password) return null
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    if (!policy.hosts.some((allowed) => hostAllowed(allowed, url.hostname, port))) return null
    let addresses: ResolvedAddress[]
    try {
      addresses = await (this.options.resolve ?? resolveAll)(url.hostname)
    } catch {
      return null
    }
    if (addresses.length === 0) return null
    if (!policy.allowPrivate && addresses.some((one) => !isPublicAddress(one.address))) return null
    return { notify, addresses }
  }

  private phone(ws: WebSocket, id: string, from: string): void {
    const control = this.computers.get(id)
    if (!control) {
      ws.close(4404, 'computer offline')
      return
    }
    // base64url by hand: servers' Node may predate the encoding.
    const stream = randomBytes(12).toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
    const waiting: Waiting = {
      id,
      phone: ws,
      held: [],
      timer: setTimeout(() => {
        this.waiting.delete(stream)
        ws.close(4408, 'computer did not answer')
      }, this.limits.answerMs)
    }
    this.waiting.set(stream, waiting)
    ws.on('message', (data, binary) => {
      if (!this.waiting.has(stream)) return
      waiting.held.push({ data, binary })
      if (waiting.held.length > this.limits.heldMessages) ws.close(4413, 'too much before the computer answered')
    })
    ws.on('close', () => {
      if (this.waiting.get(stream) !== waiting) return
      clearTimeout(waiting.timer)
      this.waiting.delete(stream)
    })
    ws.on('error', () => ws.terminate())
    control.send(JSON.stringify({ type: 'incoming', stream, from } satisfies BridgeControl))
  }

  private answer(ws: WebSocket, id: string, stream: string): void {
    this.hello(ws, id, () => {
      const waiting = this.waiting.get(stream)
      if (!waiting || waiting.id !== id) {
        ws.close(4404, 'phone gone')
        return
      }
      clearTimeout(waiting.timer)
      this.waiting.delete(stream)
      this.streams.set(id, (this.streams.get(id) ?? 0) + 1)
      const { phone } = waiting
      phone.removeAllListeners('message')
      this.carry(phone, ws)
      this.carry(ws, phone)
      for (const { data, binary } of waiting.held) ws.send(data, { binary })
      let ended = false
      const end = (code: number, reason: Buffer) => {
        if (ended) return
        ended = true
        this.streams.set(id, Math.max(0, (this.streams.get(id) ?? 1) - 1))
        const passed = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000
        phone.close(passed, reason.toString().slice(0, 120))
        ws.close(passed, reason.toString().slice(0, 120))
      }
      phone.on('close', end)
      ws.on('close', end)
    })
    ws.on('error', () => ws.terminate())
  }

  // From one side to the other, pausing the sender while the receiver falls behind.
  private carry(from: WebSocket, to: WebSocket): void {
    from.on('message', (data, binary) => {
      if (to.readyState !== WebSocket.OPEN) return
      to.send(data, { binary })
      if (to.bufferedAmount > this.limits.highWater) {
        from.pause()
        const check = setInterval(() => {
          if (to.readyState !== WebSocket.OPEN || to.bufferedAmount < this.limits.highWater / 4) {
            clearInterval(check)
            from.resume()
          }
        }, 50)
      }
    })
  }

  private ping(): void {
    for (const socket of this.sockets.clients) {
      if (!this.aliveSockets.has(socket)) {
        socket.terminate()
        continue
      }
      this.aliveSockets.delete(socket)
      if (socket.readyState === WebSocket.OPEN) socket.ping()
    }
  }

  private save(): void {
    this.options.persist?.(Object.fromEntries(this.records))
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

// Phones sharing one address receive one post; the address, not the phone, is what publishes.
function groupByUrl(targets: readonly DeviceTarget[]): DeviceTarget[][] {
  const groups = new Map<string, DeviceTarget[]>()
  for (const target of targets) {
    const key = normalizeNotifyUrl(target.notify.url) ?? target.notify.url
    const group = groups.get(key)
    if (group) group.push(target)
    else groups.set(key, [target])
  }
  return [...groups.values()]
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString('utf8')
}

// The computer's own wall clock, from the offset it sent: the server may be elsewhere.
function notifyTime(at: number, utcOffsetMinutes: number): string {
  const date = new Date(at + utcOffsetMinutes * 60_000)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

// An entry in the operator's list: host, or host:port. A bare host allows any port.
function hostAllowed(allowed: string, hostname: string, port: number): boolean {
  const entry = allowed.trim().toLowerCase()
  if (!entry) return false
  const split = /^(.*):(\d{1,5})$/.exec(entry)
  if (split) return split[1] === hostname.toLowerCase() && Number(split[2]) === port
  return entry === hostname.toLowerCase()
}

// An IPv4-mapped IPv6 address (`::ffff:127.0.0.1`, also written in hex) is judged as the IPv4 it
// reaches, so a mapped loopback cannot slip past the public-only rule.
function mappedIPv4(address: string): string | null {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)
  if (dotted) return dotted[1]!
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address)
  if (!hex) return null
  const high = parseInt(hex[1]!, 16)
  const low = parseInt(hex[2]!, 16)
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}

// Only a route to the public internet: loopback, private ranges, link-local and their IPv6 forms
// stay out unless the operator allows them, so a subscribed address cannot be pointed inward.
function isPublicAddress(raw: string): boolean {
  const normalized = raw.toLowerCase().replace(/%.*$/, '')
  const address = mappedIPv4(normalized) ?? normalized
  if (isIPv4(address)) {
    const [a = 0, b = 0] = address.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224)
  }
  if (!isIPv6(address)) return false
  if (address === '::1' || address === '::') return false
  const first = parseInt(address.split(':')[0] || '0', 16)
  // fc00::/7 unique local, fe80::/10 link-local, and multicast.
  return (first & 0xfe00) !== 0xfc00 && (first & 0xffc0) !== 0xfe80 && (first & 0xff00) !== 0xff00
}

function resolveAll(hostname: string): Promise<ResolvedAddress[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) reject(error)
      else resolve(addresses.map(({ address, family }) => ({ address, family })))
    })
  })
}

// An ntfy-style POST, as core's own pushes are; no redirect and a bounded wait and body. Node 14
// has no fetch, and the bridge is bundled for whichever Node the server already has. The pinned
// `addresses` are the ones checked against the operator's policy, so the POST cannot land elsewhere.
function defaultPost(url: string, body: string, title: string, addresses?: readonly ResolvedAddress[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      reject(new Error('invalid push address'))
      return
    }
    const pinned = addresses?.[0]
    let settled = false
    const finish = (error: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        Title: title,
        Tags: 'antumi'
      },
      ...(pinned ? {
        lookup: ((_hostname: string, options: { all?: boolean }, callback: (error: Error | null, address: string | ResolvedAddress[], family?: number) => void) => {
          if (options?.all) callback(null, [...(addresses ?? [])], pinned.family)
          else callback(null, pinned.address, pinned.family)
        }) satisfies LookupFunction
      } : {}),
      timeout: PUSH_TIMEOUT_MS
    }, (response) => {
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > RESPONSE_LIMIT_BYTES) {
          response.destroy()
          finish(new Error('push response too large'))
        }
      })
      response.on('aborted', () => finish(new Error('push response aborted')))
      // A socket that closes before the response is complete is an abort, even without 'aborted'.
      response.on('close', () => { if (!response.complete) finish(new Error('push response aborted')) })
      response.on('error', (error: Error) => finish(error))
      response.on('end', () => {
        const status = response.statusCode ?? 0
        finish(status >= 200 && status < 300 ? null : new Error(`HTTP ${status}`))
      })
    })
    const timer = setTimeout(() => request.destroy(new Error('timeout')), PUSH_TIMEOUT_MS)
    timer.unref()
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', (error: Error) => finish(error))
    request.end(body)
  })
}
