import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
// Relative, not '@antumi/protocol/node': the bridge is bundled alone, and the package index would
// bring zod and every schema with it (same reason as backend-tunnel.ts).
import { readFirstLine } from '../../protocol/src/node/stdio-tunnel'
import { type NodeIdentity } from '../../protocol/src/node/node-identity'
import {
  decodeFrames, encodeFrame, PeerPairConfirm, PeerPairRefuse,
  PEER_WIRE_HELLO, PEER_WIRE_PAIR_CONFIRM, PEER_WIRE_PAIR_REFUSE, PEER_WIRE_RPC
} from '../../protocol/src/node/peer-wire'
import { Rejection } from './rejection'

// The peer bridge the initiator starts on the peer's machine over ssh (docs/PRD 跨主机智能体团队,
// FR-01; work/design-T9b §3). It reads its config as the first line of stdin, answers the pairing
// handshake on stdout, and from then on relays rpc frames to the local core over loopback
// WebSocket. The config never carries the token: the bridge reads core.json itself, and the token
// stays on this machine (PRD §安全).

export type PeerBridgeConfig = {
  // The initiator's identity, echoed back in the pairing confirmation.
  identity: NodeIdentity
  // The pairing request the initiator holds for this node.
  pairing: { requestId: string; name: string; target: string; autoAccept: boolean }
  // This node's own pairing record for the initiator. `identity` is what the record holds for
  // the other node once it is paired (a reconnect); absent on a first pairing.
  peer: { id: string; name: string; autoAccept: boolean; identity?: NodeIdentity }
  // This node's home folder, where core.json and node.json live.
  home: string
  // Which side of the pairing the caller (the node that started the ssh channel) is, as this
  // node's own record sees it. Core derives the side from its record on claim, so this is only
  // echoed back to keep the hello honest.
  direction?: 'initiator' | 'executor'
}

export const PeerBridgeConfigSchema = z.object({
  identity: z.object({ nodeId: z.string().trim().min(1).max(200), publicKeyFingerprint: z.string().trim().min(1).max(500) }),
  pairing: z.object({ requestId: z.string().trim().min(1).max(200), name: z.string().trim().min(1).max(80), target: z.string().trim().min(1).max(500), autoAccept: z.boolean() }),
  // The pairing record this node holds for the initiator. `identity` is what the record holds for
  // the other node once it is paired (a reconnect); absent on a first pairing, when there is
  // nothing to check the hello against yet.
  peer: z.object({
    id: z.string().trim().min(1).max(200), name: z.string().trim().min(1).max(80), autoAccept: z.boolean(),
    identity: z.object({ nodeId: z.string().trim().min(1).max(200), publicKeyFingerprint: z.string().trim().min(1).max(500) }).optional()
  }),
  home: z.string().trim().min(1),
  direction: z.enum(['initiator', 'executor']).optional()
})

export function parsePeerBridgeConfig(text: string): PeerBridgeConfig {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('peer-bridge: config is not JSON')
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('peer-bridge: config is not an object')
  const parsed = PeerBridgeConfigSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`peer-bridge: config is incomplete: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`)
  return parsed.data
}

// The local core's endpoint, read from this node's home (mode 0600, owner-only; PRD §安全).
async function readEndpoint(home: string): Promise<{ port: number; token: string }> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path.join(home, 'core.json'), 'utf8'))
  } catch {
    throw new Rejection('no-core-endpoint', '对端 core 未运行：找不到 core.json')
  }
  const parsed = z.object({ port: z.number().int(), token: z.string().min(1) }).safeParse(raw)
  if (!parsed.success) throw new Rejection('no-core-endpoint', '对端 core.json 不完整')
  return parsed.data
}

// This node's own identity, read from its home (node.json, written once by core).
async function readOwnIdentity(home: string): Promise<NodeIdentity> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path.join(home, 'node.json'), 'utf8'))
  } catch {
    throw new Rejection('no-node-identity', '对端节点身份缺失：找不到 node.json')
  }
  const parsed = z.object({ nodeId: z.string().trim().min(1).max(200), publicKeyFingerprint: z.string().trim().min(1).max(500) }).safeParse(raw)
  if (!parsed.success) throw new Rejection('no-node-identity', '对端 node.json 不完整')
  return parsed.data
}

// What the bridge needs of the local core's link: send frames, and a promise that settles when it
// drops. Tests stand theirs in; the real one is a loopback WebSocket client.
export type PeerBridgeLink = {
  send: (frame: string) => void
  close: () => void
  closed: Promise<void>
  // Frames the local core sends back, fed to the bridge as they arrive (the rpc answers, the
  // owner's decision on an open pairing request).
  onMessage?: (handler: (frame: string) => void) => void
}

// The owner's answer to an open pairing request, pushed by the local core over the link once its
// owner has confirmed or refused (FR-01). Absent when autoAccept answers at once. The request
// names the record the decision is about (design-T9b §3.3): the core holds it for this node's
// owner, and the bridge waits on this promise until the decision rides back.
export type PeerBridgeDecision = Promise<{ kind: 'confirm' | 'refuse' }>

export type PeerBridgeOptions = {
  stdin: Readable
  stdout: Writable
  // Opens the link to the local core (loopback WebSocket, token from core.json). The endpoint is
  // what the bridge read from the peer's home; the token never crosses the wire to the other side.
  connect: (endpoint: { port: number; token: string }) => Promise<PeerBridgeLink>
  // The owner's decision on an open request; called once the request is held open, naming the
  // record the decision is about. `home` is this node's home folder, where core.json lives — the
  // program's decide callback reads the endpoint from it (peer-bridge-main.ts).
  decide?: (request: { requestId: string; home: string }) => PeerBridgeDecision
  // How long the handshake waits for the owner's answer before giving up. The bridge itself holds
  // the request open until the owner decides; the wait is enforced by the initiator's transport
  // (peer-transport.ts, 60 seconds by default per PRD FR-01/MC-03), which drops the channel when
  // it expires — this option is kept for a bridge-side override if one is ever needed.
  handshakeTimeoutMs?: number
  // Protocol version the local core expects in system.hello. Supplied by the bridge program;
  // when absent (unit tests with stub links), the bridge does not claim the loopback link.
  protocolVersion?: number
}

export class PeerBridge {
  private buffer: Buffer = Buffer.alloc(0)
  private link: PeerBridgeLink | null = null
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  // Ids of calls the channel made: their answers go back on the channel, not into `pending`.
  private channelIds = new Set<number>()
  // Frames the channel sent before the link to the local core was open.
  private waiting: string[] = []
  private nextId = 1
  private stoppedNow: (reason: Error | null) => void = () => {}
  stopped = new Promise<Error | null>((resolve) => { this.stoppedNow = resolve })
  private stopReason: Error | null = null
  private finished = false

  constructor(private readonly options: PeerBridgeOptions) {
    void this.run()
  }

  private async run(): Promise<void> {
    try {
      const { line, rest } = await readFirstLine(this.options.stdin, { maxBytes: 64 * 1024 })
      const config = parsePeerBridgeConfig(line)
      this.held = config
      this.buffer = rest
      // readFirstLine pauses the stream before it resolves: resume it here, so the frames that
      // follow the config line — arriving while the endpoint is read or the link is opened — are
      // delivered to the listeners below and never sit in a paused pipe.
      this.options.stdin.resume()
      this.options.stdin.on('data', (chunk: Buffer) => this.onData(chunk))
      this.options.stdin.on('end', () => this.finish(null))
      this.options.stdin.on('error', () => this.finish(null))
      this.options.stdin.on('close', () => this.finish(null))
      // The local core must be up before the bridge answers anything: it reads the endpoint from
      // the peer's home, and a home without one means the peer's core is not running (FR-01).
      const endpoint = await readEndpoint(config.home)
      this.link = await this.options.connect(endpoint)
      void this.link.closed.then(() => this.fail(new Rejection('link-closed', '与本地 core 的连接已断开')))
      // The core's answers ride back on the link: feed them to the bridge as they arrive.
      this.link.onMessage?.((frame) => this.receive(frame))
      // Frames the channel sent before the link was open: replay them now, registering each id as
      // the channel's so the core's answer rides back on the channel.
      for (const frame of this.waiting.splice(0)) {
        let parsed: unknown
        try { parsed = JSON.parse(frame) } catch { continue }
        const rpc = z.object({ jsonrpc: z.literal('2.0'), id: z.number(), method: z.string(), params: z.unknown().optional() }).safeParse(parsed)
        if (rpc.success) {
          this.channelIds.add(rpc.data.id)
          this.link.send(frame)
        }
      }
      if (this.buffer.length) this.onData(Buffer.alloc(0))
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    let decoded: ReturnType<typeof decodeFrames>
    try {
      decoded = decodeFrames(this.buffer)
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
      return
    }
    this.buffer = decoded.rest
    for (const frame of decoded.frames) void this.handle(frame).catch((error: unknown) => this.fail(error instanceof Error ? error : new Error(String(error))))
  }

  private async handle(frame: { type: number; payload: unknown }): Promise<void> {
    if (frame.type === PEER_WIRE_HELLO) {
      await this.handshake(frame.payload)
      return
    }
    if (frame.type === PEER_WIRE_RPC) {
      this.relay(frame.payload)
    }
  }

  // The pairing handshake (design §3.3): autoAccept answers at once with this node's identity;
  // otherwise the request is held open for the owner, and the answer follows their decision. The
  // hello rides in a `hello` key, as PeerTransport writes it (T9a).
  private async handshake(payload: unknown): Promise<void> {
    const hello = z.object({
      hello: z.object({
        nodeId: z.string().trim().min(1).max(200),
        publicKeyFingerprint: z.string().trim().min(1).max(500),
        pairing: z.object({ requestId: z.string().trim().min(1).max(200), name: z.string().trim().min(1).max(80), target: z.string().trim().min(1).max(500), autoAccept: z.boolean() }).optional()
      })
    }).safeParse(payload)
    if (!hello.success) {
      this.fail(new Rejection('invalid-hello', '对端握手信息不完整'))
      return
    }
    const said = hello.data.hello
    const config = this.config()
    if (!config) return
    // FR-10 节点 ID 校验: when this node's record already holds an identity for the other node (a
    // reconnect), the hello must match it; a first pairing has nothing to check against yet.
    const held = config.peer.identity
    if (held && (held.nodeId !== said.nodeId || held.publicKeyFingerprint !== said.publicKeyFingerprint)) {
      this.write(encodeFrame({ type: PEER_WIRE_PAIR_REFUSE, payload: { requestId: config.peer.id } satisfies PeerPairRefuse }))
      this.finish(null)
      return
    }
    // The confirmation carries this node's own identity, read from its home, and answers the
    // initiator's request by the id it opened the exchange with.
    let own: NodeIdentity
    try {
      own = await readOwnIdentity(config.home)
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const confirm = { requestId: config.pairing.requestId, nodeId: own.nodeId, publicKeyFingerprint: own.publicKeyFingerprint } satisfies PeerPairConfirm
    // The core holds the record for this node's owner, whether autoAccept answers at once or the
    // request is held open: the pair stands in this node's list too, and the owner sees it. The
    // bridge tells the core first (design-T9b §3.3), then answers on the channel. The hello's
    // identity goes along even when the owner decides manually — confirm reads it from the record.
    const answer = config.pairing
    let answerResult: { status?: string } | null = null
    try {
      answerResult = await this.call('peers.answer', {
        requestId: answer.requestId, name: answer.name, target: answer.target, autoAccept: answer.autoAccept,
        identity: { nodeId: said.nodeId, publicKeyFingerprint: said.publicKeyFingerprint }
      }) as { status?: string } | null
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
      return
    }
    // A reconnect on an already-paired record needs no second decision: `peers.answer` finds the
    // held record and returns it paired. Holding it open again would wait for a pairDecided push
    // that never comes (FR-10 node-id check still ran above the hello).
    if (config.peer.autoAccept || answerResult?.status === 'paired') {
      this.claimLink(config, said.nodeId)
      this.write(encodeFrame({ type: PEER_WIRE_PAIR_CONFIRM, payload: confirm }))
      return
    }
    // Hold the request open for the owner; the answer follows their decision.
    if (!this.options.decide) return
    const decision = await this.options.decide({ requestId: config.pairing.requestId, home: config.home })
    if (decision.kind === 'confirm') {
      // The owner's peers.confirm has paired the record by now: claim this loopback link as the
      // paired node's before the channel can carry any rpc, so core's whitelist, direction check,
      // rate limit and replay guard all bite (FR-07/FR-10).
      this.claimLink(config, said.nodeId)
      this.write(encodeFrame({ type: PEER_WIRE_PAIR_CONFIRM, payload: confirm }))
      // Keep the bridge alive: the channel now carries the work's rpc frames.
      return
    }
    this.write(encodeFrame({ type: PEER_WIRE_PAIR_REFUSE, payload: { requestId: config.pairing.requestId } satisfies PeerPairRefuse }))
    this.finish(null)
  }

  // Claims this loopback WebSocket as the far node's paired connection (design-T9b §6.2): core
  // checks the peer id and node id against the pairing record and holds every later frame to
  // PEER_METHODS for that side. Sent before CONFIRM so the link is claimed before the initiator
  // sends its first rpc; ordered ahead of relayed frames on the same socket.
  private claimLink(config: PeerBridgeConfig, nodeId: string): void {
    if (this.options.protocolVersion === undefined) return
    void this.call('system.hello', {
      protocolVersion: this.options.protocolVersion,
      client: { kind: 'peer', peerId: config.peer.id, nodeId, direction: config.direction ?? 'initiator' }
    }).catch((error: unknown) => this.fail(error instanceof Error ? error : new Error(String(error))))
  }

  // An rpc frame from the channel: forward it to the local core, and answer the channel with what
  // the core says (design §3.4). The core holds the whitelist and the audit; the bridge relays.
  // The id is remembered as the channel's, so the core's answer goes back on the channel rather
  // than into a pending call. A frame that arrives before the link is open waits for it.
  private relay(payload: unknown): void {
    const rpc = z.object({ rpc: z.object({ jsonrpc: z.literal('2.0'), id: z.number(), method: z.string(), params: z.unknown().optional() }) }).safeParse(payload)
    if (!rpc.success) return
    if (!this.link) {
      this.waiting.push(JSON.stringify(rpc.data.rpc))
      return
    }
    this.channelIds.add(rpc.data.rpc.id)
    this.link.send(JSON.stringify(rpc.data.rpc))
  }

  // A frame the local core sent back: an answer to a call the bridge made, the channel's answer
  // to relay back, or a notification.
  receive(frame: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(frame)
    } catch {
      return
    }
    const answer = z.object({ jsonrpc: z.literal('2.0'), id: z.number().nullable(), result: z.unknown().optional(), error: z.unknown().optional() }).safeParse(parsed)
    if (!answer.success || answer.data.id === null) return
    // The channel's own call: its answer rides back on the channel, never into a pending call.
    if (this.channelIds.delete(answer.data.id)) {
      this.write(encodeFrame({ type: PEER_WIRE_RPC, payload: { rpc: { jsonrpc: '2.0', id: answer.data.id, result: answer.data.result, error: answer.data.error } } }))
      return
    }
    const pending = this.pending.get(answer.data.id)
    if (!pending) return
    this.pending.delete(answer.data.id)
    if (answer.data.error !== undefined) pending.reject(new Error(JSON.stringify(answer.data.error)))
    else pending.resolve(answer.data.result)
  }

  // A call the bridge makes to the local core on the channel's behalf (the owner's decision, for
  // instance): send it, and settle when the core answers or the link drops. Bridge-local calls use
  // negative ids so they can never collide with the channel's own positive rpc ids on one socket.
  call(method: string, params: unknown): Promise<unknown> {
    if (!this.link) return Promise.reject(new Rejection('no-link', '与本地 core 的连接未建立'))
    const id = -this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.link?.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }

  private write(frame: Buffer): void {
    this.options.stdout.write(frame)
  }

  private config(): PeerBridgeConfig | null {
    // The config is read once at start; the handshake runs after it.
    return this.held
  }
  private held: PeerBridgeConfig | null = null

  private fail(error: Error): void {
    this.stopReason = error
    this.finish(error)
  }

  private finish(reason: Error | null): void {
    if (this.finished) return
    this.finished = true
    this.link?.close()
    this.pending.forEach((pending) => pending.reject(reason ?? new Rejection('channel-closed', '节点通道已关闭')))
    this.pending.clear()
    this.stoppedNow(reason)
  }

  async stop(): Promise<void> {
    this.finish(null)
    await this.stopped
  }
}