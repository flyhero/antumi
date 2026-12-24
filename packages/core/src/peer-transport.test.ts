import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeFrames, encodeFrame, PEER_WIRE_HELLO, PEER_WIRE_PAIR_CONFIRM, PEER_WIRE_PAIR_REFUSE, PEER_WIRE_RPC, PEER_WIRE_VERSION } from '@antumi/protocol/node'
import { PeerAuditStore } from './peer-audit-store'
import { PeerService } from './peer-service'
import { PeerStore } from './peer-store'
import { PeerTransport } from './peer-transport'
import { TaskStore } from './task-store'

// The cross-host channel (docs/PRD 跨主机智能体团队, FR-01): this node reaches a paired target over
// SSH, exchanges identities in a handshake, and pairs when the other side confirms. The tests stand
// in the ssh process with two byte streams and play the other node's half of the handshake.
//
// The wire: frames of `type(u8) | len(u32 BE) | payload(JSON)` over one pair of byte streams, as
// stdio-tunnel does for TCP but for RPC frames and pairing control. This test covers the pairing
// handshake only; forwarding rpc frames is T9b.
//
// The API: connect(peerId) dials the target, sends its hello with the pairing request, and resolves
// once the other side confirms (the pair is written) or refuses (the request is dropped). The
// channel stays up after that; when it drops, a paired peer goes disconnected, and a later connect
// brings it back.
describe('PeerTransport', () => {
  let dir: string
  let file: string
  let now: number
  let store: PeerStore
  let audit: PeerAuditStore
  let service: PeerService

  // The two ends of one channel: what the transport writes and what the fake node reads, and back.
  // Both are PassThrough: the transport reads `fromNode` and writes `toNode`; the fake node does the
  // reverse, so each end must be both readable and writable.
  let toNode: PassThrough
  let fromNode: PassThrough
  let spawnCalls: { target: string }[]

  // The fake node's half: reads frames off `toNode`, answers the handshake as told, and keeps the
  // frames it saw. `endAfter` closes the channel once the answer has gone out, to test a drop.
  const node = (answer: { type: number; payload: unknown } | null, endAfter = false) => {
    const seen: unknown[] = []
    let buffer: Buffer = Buffer.alloc(0)
    let answered = false
    toNode.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const { frames, rest } = decodeFrames(buffer)
      buffer = rest
      seen.push(...frames)
      if (answer && !answered) {
        answered = true
        fromNode.write(encodeFrame(answer))
        if (endAfter) setTimeout(() => { toNode.end(); fromNode.end() }, 5)
      }
    })
    return seen
  }

  const transport = (options: Partial<ConstructorParameters<typeof PeerTransport>[1]> = {}) => new PeerTransport(
    service,
    {
      identity: () => ({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }),
      spawn: (target) => {
        spawnCalls.push({ target })
        return { stdin: toNode, stdout: fromNode, stderr: new PassThrough() }
      },
      now: () => now,
      ...options
    }
  )

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-peerx-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    store = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    service = new PeerService(store, audit, () => now, () => 'node-a')
    spawnCalls = []
    toNode = new PassThrough()
    fromNode = new PassThrough()
  })

  afterEach(() => {
    store.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('pairs an outbound peer when the other node confirms (FR-01)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport()
    const seen = node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })
    await t.connect(peer.id)
    expect(spawnCalls.map((call) => call.target)).toEqual(['dev@my-box'])
    // The handshake opens with this node's identity and the pairing request.
    const hello = seen.find((frame) => (frame as { type?: number })?.type === PEER_WIRE_HELLO)
    expect(hello).toMatchObject({ payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', version: PEER_WIRE_VERSION, pairing: { requestId: peer.id, name: 'Studio', target: 'dev@my-box' } } } })
    // The pair is written on confirmation.
    expect(store.get(peer.id).status).toBe('paired')
    expect(store.get(peer.id).nodeId).toBe('node-b')
    expect(audit.list({ kind: 'peer_pair_created', peerId: peer.id })).toHaveLength(1)
    await t.close()
  })

  it('revokes the local pairing and drops copies when the far node answers refused-revoked (FR-09/MC-04)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const revoked: string[] = []
    const t = transport({ onRevoked: (peerId) => revoked.push(peerId) })
    node({ type: PEER_WIRE_PAIR_REFUSE, payload: { requestId: peer.id, reason: 'revoked' } })
    await expect(t.connect(peer.id)).rejects.toMatchObject({ reason: 'peer-revoked' })
    expect(store.get(peer.id).status).toBe('revoked')
    expect(revoked).toEqual([peer.id])
    await t.close()
  })

  it('reports an outdated far node when it refuses the handshake with reason version (FR-01)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport()
    node({ type: PEER_WIRE_PAIR_REFUSE, payload: { requestId: peer.id, reason: 'version' } })
    await expect(t.connect(peer.id)).rejects.toMatchObject({ reason: 'peer-version', message: expect.stringContaining('升级') })
    // The open request is dropped here too, as a plain refusal does: no half-held request lingers.
    expect(service.list().find((item) => item.id === peer.id)).toBeUndefined()
    await t.close()
  })

  it('reports an ssh authentication failure at once with a hint instead of waiting for the timeout (FR-01)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const stderr = new PassThrough()
    const t = new PeerTransport(service, {
      identity: () => ({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }),
      spawn: () => ({ stdin: toNode, stdout: fromNode, stderr }),
      now: () => now,
      handshakeTimeoutMs: 5_000
    })
    const connecting = t.connect(peer.id)
    stderr.write('Permission denied (publickey).\n')
    await expect(connecting).rejects.toMatchObject({ reason: 'ssh-auth-failed', message: expect.stringContaining('ssh') })
    await t.close()
  })

  it('reports the far core\'s refusal the bridge carried on stderr instead of a bare channel drop', async () => {
    // The far core refused with a business reason; peer-bridge-main writes it to stderr and exits.
    // The transport must pass it through, or the operator sees 「节点通道已断开」 with no hint.
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const stderr = new PassThrough()
    const t = new PeerTransport(service, {
      identity: () => ({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }),
      spawn: () => ({ stdin: toNode, stdout: fromNode, stderr }),
      now: () => now,
      handshakeTimeoutMs: 5_000
    })
    const connecting = t.connect(peer.id)
    stderr.write('[antumi-peer-bridge] {"code":-32000,"message":"缺少本节点回拨对方的 SSH 目标，请填写回拨目标或先添加该节点","data":{"reason":"callback-target-missing"}}\n')
    await expect(connecting).rejects.toMatchObject({ reason: 'callback-target-missing', message: expect.stringContaining('回拨') })
    await t.close()
  })

  it('carries a plain bridge failure line as its message', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const stderr = new PassThrough()
    const t = new PeerTransport(service, {
      identity: () => ({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }),
      spawn: () => ({ stdin: toNode, stdout: fromNode, stderr }),
      now: () => now,
      handshakeTimeoutMs: 5_000
    })
    const connecting = t.connect(peer.id)
    stderr.write('[antumi-peer-bridge] 对端 core.json 不完整\n')
    await expect(connecting).rejects.toMatchObject({ reason: 'peer-bridge-error', message: expect.stringContaining('core.json') })
    await t.close()
  })

  it('waits the configured handshake timeout for the owner, not the old 15 seconds (FR-01/MC-03)', async () => {
    // The owner may take a while to confirm (PRD FR-01/MC-03): the handshake waits the configured
    // timeout before dropping the channel, and a short override is honoured.
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport({ handshakeTimeoutMs: 30 })
    node(null)
    await expect(t.connect(peer.id)).rejects.toMatchObject({ reason: 'channel-timeout' })
    // The request stays held open for the owner (autoAccept=false answers nothing on the channel);
    // the timeout drops the channel, the record itself is left to the owner's decision.
    expect(store.get(peer.id).status).toBe('disconnected')
    await t.close()
  })

  it('drops the request when the other node refuses', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const connected = vi.fn()
    const t = transport({ onConnected: connected })
    node({ type: PEER_WIRE_PAIR_REFUSE, payload: { requestId: peer.id } })
    await t.connect(peer.id)
    expect(store.find(peer.id)).toBeNull()
    expect(audit.list({ kind: 'peer_pair_refused', peerId: peer.id })).toHaveLength(1)
    // A refused pairing is no channel: no hub notice, and a call finds no stream to write.
    expect(connected).not.toHaveBeenCalled()
    await expect(t.call('remoteWorks.query', {})).rejects.toMatchObject({ reason: 'channel-lost' })
    await t.close()
  })

  it('leaves no half-open channel behind when the handshake fails (FR-01)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const t = transport()
    // A confirm whose identity mismatches the record fails the handshake; the transport must not
    // keep the streams, so a later connect dials again instead of reusing a dead one.
    node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-x', publicKeyFingerprint: 'fp-x' } })
    await expect(t.connect(peer.id)).rejects.toMatchObject({ reason: 'node-id-mismatch' })
    await expect(t.call('remoteWorks.query', {})).rejects.toMatchObject({ reason: 'channel-lost' })
    const dialCount = spawnCalls.length
    fromNode.write(encodeFrame({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } }))
    await t.connect(peer.id)
    expect(spawnCalls.length).toBe(dialCount + 1)
    expect(store.get(peer.id).status).toBe('paired')
    await t.close()
  })

  it('fails a call that waits past its timeout as channel-timeout (design-T9b §4)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const t = transport()
    node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })
    await t.connect(peer.id)
    // The peer never answers: the call converges on its own instead of hanging the caller.
    await expect(t.call('remoteWorks.query', {}, 20)).rejects.toMatchObject({ reason: 'channel-timeout' })
    await t.close()
  })

  it('marks a paired peer disconnected when the channel drops, and paired again when it comes back', async () => {
    // Paired without a channel yet: the far node's confirmation writes the pair.
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    expect(store.get(peer.id).status).toBe('paired')
    const t = transport()
    // First connect: the fake node confirms, then the channel drops.
    node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } }, true)
    await t.connect(peer.id)
    expect(store.get(peer.id).status).toBe('paired')
    await t.closed
    expect(store.get(peer.id).status).toBe('disconnected')
    // A second connect comes back up and marks it paired again.
    toNode = new PassThrough()
    fromNode = new PassThrough()
    node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })
    await t.connect(peer.id)
    expect(store.get(peer.id).status).toBe('paired')
    await t.close()
  })

  it('refuses to pair a node whose id another pairing already holds', async () => {
    const first = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: first.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const second = service.add({ name: 'Lab', target: 'dev@lab-box', autoAccept: false })
    const t = transport()
    node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: second.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-c' } })
    await expect(t.connect(second.id)).rejects.toThrow(/peer-node-taken|节点身份/)
    expect(store.get(second.id).status).toBe('disconnected')
    await t.close()
  })

  it('notifies the hub when a channel comes up and when it drops (FR-06)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const connected = vi.fn()
    const disconnected = vi.fn()
    node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })
    const t = transport({ onConnected: connected, onDisconnected: disconnected })
    await t.connect(peer.id)
    expect(connected).toHaveBeenCalledWith(peer.id)
    expect(disconnected).not.toHaveBeenCalled()
    fromNode.end()
    await t.closed
    expect(disconnected).toHaveBeenCalledWith(peer.id)
  })

  it('does not dial a peer that is revoked', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    service.remove(peer.id)
    const t = transport()
    await expect(t.connect(peer.id)).rejects.toThrow(/撤销|revoked/)
    expect(spawnCalls).toHaveLength(0)
    await t.close()
  })

  it('reuses a live channel instead of redialing on every connect (FR-06)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    node({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } })
    const t = transport()
    await t.connect(peer.id)
    await t.connect(peer.id)
    expect(spawnCalls).toHaveLength(1)
    await t.close()
  })
})

// Forwarding rpc frames over an established channel (design-T9b §4): once the handshake is done,
// `call(method, params)` writes a PEER_WIRE_RPC frame and resolves with the peer's answer; the
// channel dropping fails every pending call rather than leaving them hanging.
describe('PeerTransport rpc forwarding (T9b-4)', () => {
  let dir: string
  let file: string
  let now: number
  let store: PeerStore
  let audit: PeerAuditStore
  let service: PeerService
  let toNode: PassThrough
  let fromNode: PassThrough
  let spawnCalls: { target: string }[]

  const transport = (options: Partial<ConstructorParameters<typeof PeerTransport>[1]> = {}) => new PeerTransport(
    service,
    {
      identity: () => ({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }),
      spawn: (target) => {
        spawnCalls.push({ target })
        return { stdin: toNode, stdout: fromNode, stderr: new PassThrough() }
      },
      now: () => now,
      ...options
    }
  )

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-peerx-rpc-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    store = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    service = new PeerService(store, audit, () => now, () => 'node-a')
    spawnCalls = []
    toNode = new PassThrough()
    fromNode = new PassThrough()
  })

  afterEach(() => {
    store.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  // Confirms the handshake, then answers every rpc frame the transport sends with the given result.
  // With `endAfter`, the channel drops instead of answering: pending calls must fail, not resolve.
  // Returns the frames the fake node saw, so a test can assert what went over the wire.
  const answeringNode = (result: unknown, options: { endAfter?: boolean; error?: unknown } = {}) => {
    const seen: unknown[] = []
    let buffer: Buffer = Buffer.alloc(0)
    toNode.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const { frames, rest } = decodeFrames(buffer)
      buffer = rest
      seen.push(...frames)
      for (const frame of frames) {
        if (frame.type === PEER_WIRE_HELLO) {
          fromNode.write(encodeFrame({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: service.list()[0]?.id ?? 'r', nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } }))
          if (options.endAfter) setTimeout(() => { toNode.end(); fromNode.end() }, 5)
          continue
        }
        if (frame.type === PEER_WIRE_RPC && !options.endAfter) {
          const rpc = (frame.payload as { rpc?: { id?: number } }).rpc
          fromNode.write(encodeFrame({ type: PEER_WIRE_RPC, payload: { rpc: { jsonrpc: '2.0', id: rpc?.id ?? 0, ...(options.error !== undefined ? { error: options.error } : { result }) } } }))
        }
      }
    })
    return seen
  }

  it('unpacks the peer\'s rejection reason and payload instead of a generic peer-error (FR-07/FR-09)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport()
    answeringNode(undefined, {
      error: {
        code: -32000,
        message: '团队配置版本已变化',
        data: { reason: 'config-conflict', payload: { currentVersion: 7 } }
      }
    })
    await t.connect(peer.id)
    await expect(t.call('teamSync.push', {})).rejects.toMatchObject({
      reason: 'config-conflict',
      message: '团队配置版本已变化',
      payload: { currentVersion: 7 }
    })
    await t.close()
  })

  it('keeps an older peer\'s error without a reason as peer-error', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport()
    answeringNode(undefined, { error: { code: -32601, message: 'method not found' } })
    await t.connect(peer.id)
    await expect(t.call('remoteWorks.query', {})).rejects.toMatchObject({ reason: 'peer-error', message: 'method not found' })
    await t.close()
  })

  it('forwards a call over the channel and resolves with the peer\'s result', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport()
    const seen = answeringNode({ id: 'work-1', state: 'running' })
    await t.connect(peer.id)
    const call = t.call('remoteWorks.dispatch', { squadRunId: 'run-1', ref: 'x-1' })
    const next = t.call('remoteWorks.query', { workId: 'work-1' })
    await expect(call).resolves.toEqual({ id: 'work-1', state: 'running' })
    await expect(next).resolves.toEqual({ id: 'work-1', state: 'running' })
    // The dispatch rode over the wire as an rpc frame, with a monotonic replay sequence (FR-10).
    const rpcs = seen.filter((frame) => (frame as { type?: number })?.type === PEER_WIRE_RPC)
    expect(rpcs[0]).toMatchObject({ payload: { rpc: { jsonrpc: '2.0', method: 'remoteWorks.dispatch', params: { squadRunId: 'run-1', ref: 'x-1', epoch: expect.any(String), seq: 1, sentAt: expect.any(Number) } } } })
    expect(rpcs[1]).toMatchObject({ payload: { rpc: { jsonrpc: '2.0', method: 'remoteWorks.query', params: { workId: 'work-1', epoch: expect.any(String), seq: 2, sentAt: expect.any(Number) } } } })
    await t.close()
  })

  it('uses a fresh epoch on a re-dialed channel so its sequence starts at 1 again safely (FR-10)', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const frames: unknown[] = []
    const channel = () => {
      const to = new PassThrough()
      const from = new PassThrough()
      let buffer: Buffer = Buffer.alloc(0)
      let confirmed = false
      to.on('data', (chunk: Buffer) => {
        const decoded = decodeFrames(buffer = Buffer.concat([buffer, chunk]))
        buffer = decoded.rest
        frames.push(...decoded.frames)
        if (!confirmed) {
          confirmed = true
          from.write(encodeFrame({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } }))
        }
      })
      return new PeerTransport(service, {
        identity: () => ({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }),
        spawn: () => ({ stdin: to, stdout: from, stderr: new PassThrough() }),
        now: () => now
      })
    }
    const first = channel()
    await first.connect(peer.id)
    void first.call('remoteWorks.query', {}).catch(() => {})
    await first.close()
    const second = channel()
    await second.connect(peer.id)
    void second.call('remoteWorks.query', {}).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 10))
    const rpcs = frames.filter((frame) => (frame as { type?: number })?.type === PEER_WIRE_RPC) as { payload: { rpc: { params: { epoch: string; seq: number } } } }[]
    expect(rpcs).toHaveLength(2)
    expect(rpcs.map((frame) => frame.payload.rpc.params.seq)).toEqual([1, 1])
    expect(rpcs[0]!.payload.rpc.params.epoch).not.toBe(rpcs[1]!.payload.rpc.params.epoch)
    await second.close()
  })

  it('fails every pending call when the channel drops', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport()
    // Confirm the handshake, then drop the channel before any answer comes.
    answeringNode(null, { endAfter: true })
    await t.connect(peer.id)
    const first = t.call('remoteWorks.dispatch', { squadRunId: 'run-1', ref: 'x-1' })
    const second = t.call('remoteWorks.query', { workId: 'work-1' })
    await t.closed
    await expect(first).rejects.toMatchObject({ message: /断开|dropped|closed|lost/i })
    await expect(second).rejects.toMatchObject({ message: /断开|dropped|closed|lost/i })
    await t.close()
  })

  it('ignores a pair-refuse that arrives after the handshake is done', async () => {
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const t = transport()
    // Confirm first, then a stray refuse (a late answer from a previous exchange).
    let buffer: Buffer = Buffer.alloc(0)
    toNode.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const { frames, rest } = decodeFrames(buffer)
      buffer = rest
      for (const frame of frames) {
        if (frame.type === PEER_WIRE_HELLO) {
          fromNode.write(encodeFrame({ type: PEER_WIRE_PAIR_CONFIRM, payload: { requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' } }))
          setTimeout(() => fromNode.write(encodeFrame({ type: PEER_WIRE_PAIR_REFUSE, payload: { requestId: peer.id } })), 5)
        }
      }
    })
    await t.connect(peer.id)
    // The pair stands: the stray refuse changed nothing.
    expect(store.get(peer.id).status).toBe('paired')
    await t.close()
  })
})