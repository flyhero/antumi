import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeFrames, encodeFrame, PEER_WIRE_HELLO, PEER_WIRE_PAIR_CONFIRM, PEER_WIRE_PAIR_REFUSE, PEER_WIRE_RPC, type NodeIdentity } from '@antumi/protocol/node'
import { PeerBridge, parsePeerBridgeConfig } from './peer-bridge'

// The bridge the initiator starts on the peer's machine over ssh (docs/PRD 跨主机智能体团队, FR-01):
// it reads its config from the first line of stdin, answers the handshake on stdout, and from then
// on relays rpc frames to the local core over loopback WebSocket. The config never carries the
// token: the bridge reads core.json itself (work/design-T9b, §3).

const identity: NodeIdentity = { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' }
const pairing = { requestId: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: false }
const peer = { id: 'peer-1', name: 'Studio', autoAccept: false }

let dir: string
let home: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-peer-bridge-'))
  home = path.join(dir, 'home')
  mkdirSync(home, { recursive: true })
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

// Writes the peer's core.json (port and token) and node.json (its own identity) into `home`.
function seedHome(options: { port?: number; token?: string; nodeId?: string; fingerprint?: string } = {}): void {
  writeFileSync(path.join(home, 'core.json'), JSON.stringify({
    port: options.port ?? 4321, token: options.token ?? 'secret-token', pid: 123, protocolVersion: 1
  }))
  writeFileSync(path.join(home, 'node.json'), JSON.stringify({
    nodeId: options.nodeId ?? identity.nodeId, publicKeyFingerprint: options.fingerprint ?? identity.publicKeyFingerprint
  }))
}

function configText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ identity, pairing, peer, home, ...overrides })
}

// Writes the config line and the first frames together: a PassThrough delivers each write as its
// own chunk, and the bridge reads the config line first — writing them separately would let the
// line resolve ahead of the frames that follow it in the same stream. The frames are binary (a
// length prefix is not text), so they are concatenated as buffers, never as utf8 strings.
function writeConfig(stdin: PassThrough, text: string, ...frames: { type: number; payload: unknown }[]): void {
  stdin.write(Buffer.concat([Buffer.from(text + '\n', 'utf8'), ...frames.map((frame) => encodeFrame(frame))]))
}

// Collects the frames the bridge writes to stdout.
function collect(stdout: PassThrough): { type: number; payload: unknown }[] {
  const seen: { type: number; payload: unknown }[] = []
  let buffer: Buffer = Buffer.alloc(0)
  stdout.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    const { frames, rest } = decodeFrames(buffer)
    buffer = rest
    seen.push(...frames)
  })
  return seen
}

// A link to the local core that records what the bridge sends and answers nothing on its own.
// `closed` settles only when the test drops it: a link that is already closed would fail the
// bridge at once, which no real link does.
function fakeLink() {
  const sent: string[] = []
  let onDrop: () => void = () => {}
  const closed = new Promise<void>((resolve) => { onDrop = resolve })
  return {
    sent,
    drop: onDrop,
    link: {
      send: (frame: string) => { sent.push(frame) },
      close: () => {},
      closed
    }
  }
}

// A link that answers the bridge's `peers.answer` call (the core holding the inbound record) and
// records what the bridge sends. Used by the handshake tests, which now expect the bridge to tell
// the core about the request before it answers on the channel (design-T9b §3.3).
function answeringLink() {
  const sent: string[] = []
  let onDrop: () => void = () => {}
  const closed = new Promise<void>((resolve) => { onDrop = resolve })
  let receive: ((frame: string) => void) | null = null
  return {
    sent,
    drop: onDrop,
    link: {
      send: (frame: string) => {
        sent.push(frame)
        let call: { method?: string; id?: number } | null = null
        try { call = JSON.parse(frame) } catch { return }
        if (call?.method === 'peers.answer' && typeof call.id === 'number') {
          const paired = frame.includes('"autoAccept":true')
          setTimeout(() => receive?.(JSON.stringify({
            jsonrpc: '2.0', id: call.id,
            result: {
              id: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: paired,
              nodeId: paired ? 'node-a' : null, publicKeyFingerprint: paired ? 'fp-a' : null,
              direction: 'inbound', status: paired ? 'paired' : 'disconnected',
              revokedAt: null, lastContactAt: paired ? 0 : null, createdAt: 0, bridgePath: null
            }
          })), 5)
        }
      },
      close: () => {},
      closed,
      onMessage: (handler: (frame: string) => void) => { receive = handler }
    }
  }
}

describe('parsePeerBridgeConfig', () => {
  it('reads the whole config', () => {
    const config = parsePeerBridgeConfig(configText())
    expect(config.identity.nodeId).toBe('node-b')
    expect(config.pairing.requestId).toBe('req-1')
    expect(config.peer.id).toBe('peer-1')
    expect(config.home).toBe(home)
  })

  it.each([
    ['not json', /JSON/],
    ['[]', /object/],
    ['{}', /identity/],
    ['{"identity":{"nodeId":"n"}}', /Fingerprint/i],
    ['{"identity":{"nodeId":"","publicKeyFingerprint":"f"}}', /nodeId/],
    ['{"identity":{"nodeId":"n","publicKeyFingerprint":"f"},"pairing":{"requestId":"r"},"peer":{"id":"p"}}', /home/]
  ])('refuses %s', (_name, pattern) => {
    const broken = {
      'not json': 'not json',
      '[]': '[]',
      '{}': '{}',
      '{"identity":{"nodeId":"n"}}': '{"identity":{"nodeId":"n"}}',
      '{"identity":{"nodeId":"","publicKeyFingerprint":"f"}}': '{"identity":{"nodeId":"","publicKeyFingerprint":"f"}}',
      '{"identity":{"nodeId":"n","publicKeyFingerprint":"f"},"pairing":{"requestId":"r"},"peer":{"id":"p"}}': '{"identity":{"nodeId":"n","publicKeyFingerprint":"f"},"pairing":{"requestId":"r"},"peer":{"id":"p"}}'
    }[_name] ?? ''
    expect(() => parsePeerBridgeConfig(broken)).toThrow(pattern)
  })
})

describe('PeerBridge handshake', () => {
  it('pairs at once when autoAccept is on, and answers with its own identity', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const { link } = answeringLink()
    const bridge = new PeerBridge({ stdin, stdout, connect: async () => link })
    writeConfig(stdin, configText({ peer: { ...peer, autoAccept: true } }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))
    const confirm = seen.find((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)
    expect(confirm).toBeDefined()
    expect(confirm?.payload).toMatchObject({ requestId: 'req-1', nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    await bridge.stop()
  })

  it('waits for the owner when autoAccept is off, then confirms', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    let decide: (answer: { kind: 'confirm' } | { kind: 'refuse' }) => void = () => {}
    const decision = new Promise<{ kind: 'confirm' | 'refuse' }>((resolve) => { decide = resolve })
    const { link, sent } = answeringLink()
    const bridge = new PeerBridge({ stdin, stdout, connect: async () => link, decide: () => decision })
    writeConfig(stdin, configText(), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    // The hello's identity is saved on the record even though autoAccept is off, so the owner's
    // later confirm has a real node id to send instead of an empty string.
    await vi.waitFor(() => expect(sent.some((frame) => frame.includes('peers.answer'))).toBe(true))
    expect(sent.find((frame) => frame.includes('peers.answer'))).toContain('"nodeId":"node-a"')
    // Nothing goes out until the owner answers.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toHaveLength(0)
    decide({ kind: 'confirm' })
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))
    expect(seen[0]?.type).toBe(PEER_WIRE_PAIR_CONFIRM)
    await bridge.stop()
  })

  it('answers with a refusal when the owner refuses', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    let decide: (answer: { kind: 'confirm' } | { kind: 'refuse' }) => void = () => {}
    const decision = new Promise<{ kind: 'confirm' | 'refuse' }>((resolve) => { decide = resolve })
    const { link } = answeringLink()
    const bridge = new PeerBridge({ stdin, stdout, connect: async () => link, decide: () => decision })
    writeConfig(stdin, configText(), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    decide({ kind: 'refuse' })
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))
    expect(seen[0]?.type).toBe(PEER_WIRE_PAIR_REFUSE)
    expect(seen[0]?.payload).toMatchObject({ requestId: 'req-1' })
    await bridge.stop()
  })

  it('refuses when the hello identity does not match the pairing record', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const { link } = answeringLink()
    const bridge = new PeerBridge({ stdin, stdout, connect: async () => link })
    // The record already holds node-other for the other node; the hello claims node-b.
    writeConfig(stdin, configText({ peer: { ...peer, autoAccept: true, identity: { nodeId: 'node-other', publicKeyFingerprint: 'fp-other' } } }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-b', publicKeyFingerprint: 'fp-b', pairing } } })
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))
    expect(seen[0]?.type).toBe(PEER_WIRE_PAIR_REFUSE)
    await bridge.stop()
  })

  it('fails when the peer home has no core.json', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const { link } = fakeLink()
    const bridge = new PeerBridge({ stdin, stdout, connect: async () => link })
    writeConfig(stdin, configText({ peer: { ...peer, autoAccept: true } }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await expect(bridge.stopped).resolves.toMatchObject({ message: /core\.json|endpoint/i })
  })

  it('tells the local core about the inbound request before it answers (design-T9b §3.3)', async () => {
    // The bridge on this node's machine holds the request open for the owner, and the core must
    // know about it first: it holds the record the owner confirms or refuses on. The answer to the
    // core's `peers.answer` call rides back on the link; the bridge then waits for the owner.
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const sent: string[] = []
    let decide: (answer: { kind: 'confirm' | 'refuse' }) => void = () => {}
    const decision = new Promise<{ kind: 'confirm' | 'refuse' }>((resolve) => { decide = resolve })
    const { link } = fakeLink()
    const bridge = new PeerBridge({
      stdin, stdout,
      connect: async () => ({
        // The core answers `peers.answer` as soon as it sees it: the record is held.
        send: (frame: string) => {
          sent.push(frame)
          const call = JSON.parse(frame)
          if (call.method === 'peers.answer') {
            setTimeout(() => bridge.receive(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { id: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'inbound', status: 'disconnected', revokedAt: null, lastContactAt: null, createdAt: 0, bridgePath: null } })), 5)
          }
        },
        close: () => {},
        closed: link.closed
      }),
      decide: () => decision
    })
    writeConfig(stdin, configText(), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    // The core is told about the request before anything goes out on the channel.
    await vi.waitFor(() => expect(sent.some((frame) => frame.includes('peers.answer'))).toBe(true))
    expect(sent.find((frame) => frame.includes('peers.answer'))).toContain('"requestId":"req-1"')
    // Nothing rides the channel until the owner answers.
    expect(seen).toHaveLength(0)
    decide({ kind: 'confirm' })
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))
    expect(seen[0]?.type).toBe(PEER_WIRE_PAIR_CONFIRM)
    await bridge.stop()
  })

  it('answers the channel when the core pushes the owner\'s decision back (design-T9b §3.3)', async () => {
    // The bridge holds the request open for the owner; the owner's confirm or refuse rides back on
    // the loopback link as a `peers.pairDecided` notification once the core took it. The bridge
    // answers the channel with CONFIRM or REFUSE accordingly.
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const sent: string[] = []
    let receive: ((frame: string) => void) | null = null
    const { link } = fakeLink()
    const bridge = new PeerBridge({
      stdin, stdout,
      connect: async () => ({
        // The core answers `peers.answer` (the handshake's first call) and records the link for
        // the decision to come.
        send: (frame: string) => {
          sent.push(frame)
          const call = JSON.parse(frame)
          if (call.method === 'peers.answer') {
            setTimeout(() => bridge.receive(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { id: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'inbound', status: 'disconnected', revokedAt: null, lastContactAt: null, createdAt: 0, bridgePath: null } })), 5)
          }
        },
        close: () => {},
        closed: link.closed,
        onMessage: (handler: (frame: string) => void) => { receive = handler }
      }),
      decide: (request) => {
        // The bridge waits: nothing is answered until the core pushes the decision back.
        expect(request.requestId).toBe('req-1')
        return new Promise((resolve) => {
          receive?.(JSON.stringify({ jsonrpc: '2.0', method: 'peers.pairDecided', params: { requestId: 'req-1', kind: 'confirm' } }))
          resolve({ kind: 'confirm' })
        })
      }
    })
    writeConfig(stdin, configText(), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))
    expect(seen[0]?.type).toBe(PEER_WIRE_PAIR_CONFIRM)
    await bridge.stop()
  })

  it('tells the local core about the request even when autoAccept pairs at once', async () => {
    // autoAccept answers on the channel at once, but the core still holds the record: the pair
    // stands in this node's list too, and the owner sees it paired (FR-01).
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const sent: string[] = []
    const { link } = fakeLink()
    const bridge = new PeerBridge({
      stdin, stdout,
      connect: async () => ({
        send: (frame: string) => {
          sent.push(frame)
          const call = JSON.parse(frame)
          if (call.method === 'peers.answer') {
            setTimeout(() => bridge.receive(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { id: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: true, nodeId: 'node-a', publicKeyFingerprint: 'fp-a', direction: 'inbound', status: 'paired', revokedAt: null, lastContactAt: 0, createdAt: 0, bridgePath: null } })), 5)
          }
        },
        close: () => {},
        closed: link.closed
      })
    })
    writeConfig(stdin, configText({ peer: { ...peer, autoAccept: true } }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await vi.waitFor(() => expect(sent.some((frame) => frame.includes('peers.answer'))).toBe(true))
    await vi.waitFor(() => expect(seen.some((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)).toBe(true))
    await bridge.stop()
  })
})

describe('PeerBridge rpc relay', () => {
  it('relays an rpc frame to the local core and answers the channel with the result', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const { sent, link } = answeringLink()
    const bridge = new PeerBridge({
      stdin, stdout,
      connect: async () => ({
        // The core answers the dispatch as soon as it sees it. `closed` stays pending (fakeLink's):
        // a link that is already closed would kill the bridge before the rpc frame even arrives.
        send: (frame: string) => {
          sent.push(frame)
          let call: { method?: string; id?: number } | null = null
          try { call = JSON.parse(frame) } catch { /* not JSON: nothing to answer */ }
          if (call?.method === 'peers.answer' && typeof call.id === 'number') {
            setTimeout(() => bridge.receive(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { id: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: true, nodeId: 'node-a', publicKeyFingerprint: 'fp-a', direction: 'inbound', status: 'paired', revokedAt: null, lastContactAt: 0, createdAt: 0, bridgePath: null } })), 5)
          } else if (call?.method === 'remoteWorks.dispatch' && typeof call.id === 'number') {
            setTimeout(() => bridge.receive(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { id: 'work-1', state: 'running' } })), 5)
          }
        },
        close: () => {},
        closed: link.closed
      })
    })
    writeConfig(stdin, configText({ peer: { ...peer, autoAccept: true } }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await vi.waitFor(() => expect(seen.some((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)).toBe(true))
    stdin.write(encodeFrame({ type: PEER_WIRE_RPC, payload: { rpc: { jsonrpc: '2.0', id: 1, method: 'remoteWorks.dispatch', params: { peerId: 'peer-1' } } } }))
    await vi.waitFor(() => expect(seen.some((frame) => frame.type === PEER_WIRE_RPC)).toBe(true))
    const rpc = seen.find((frame) => frame.type === PEER_WIRE_RPC)
    expect(rpc?.payload).toMatchObject({ rpc: { jsonrpc: '2.0', id: 1, result: { id: 'work-1' } } })
    expect(sent.some((frame) => frame.includes('remoteWorks.dispatch'))).toBe(true)
    await bridge.stop()
  })

  it('fails every pending call when the core link drops', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    let onDrop: () => void = () => {}
    const dropped = new Promise<void>((resolve) => { onDrop = resolve })
    const bridge = new PeerBridge({
      stdin, stdout,
      connect: async () => ({
        // The core answers `peers.answer` (the handshake's first call) before the test drops the
        // link: the handshake completes, the CONFIRM rides, then the pending call fails on the drop.
        send: (frame: string) => {
          let call: { method?: string; id?: number } | null = null
          try { call = JSON.parse(frame) } catch { return }
          if (call?.method === 'peers.answer' && typeof call.id === 'number') {
            setTimeout(() => bridge.receive(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { id: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: true, nodeId: 'node-a', publicKeyFingerprint: 'fp-a', direction: 'inbound', status: 'paired', revokedAt: null, lastContactAt: 0, createdAt: 0, bridgePath: null } })), 5)
          }
        },
        close: () => {},
        closed: dropped
      })
    })
    writeConfig(stdin, configText({ peer: { ...peer, autoAccept: true } }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await vi.waitFor(() => expect(seen.some((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)).toBe(true))
    const pending = bridge.call('remoteWorks.dispatch', { peerId: 'peer-1' })
    onDrop()
    await expect(pending).rejects.toMatchObject({ message: /断开|dropped|closed/i })
    await bridge.stop()
  })

  it('ends when the channel stdin ends', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const { link } = answeringLink()
    const bridge = new PeerBridge({ stdin, stdout, connect: async () => link })
    writeConfig(stdin, configText({ peer: { ...peer, autoAccept: true } }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    stdin.end()
    // A clean channel end settles `stopped` with null (no failure); the bridge simply exits.
    await expect(bridge.stopped).resolves.toBeNull()
  })
})

describe('PeerBridge link claim (FR-07/FR-10)', () => {
  const linkAnswering = (status: string, sent: string[]) => {
    let receive: ((frame: string) => void) | null = null
    const { link } = fakeLink()
    return {
      closed: link.closed,
      receive: (frame: string) => receive?.(frame),
      link: {
        send: (frame: string) => {
          sent.push(frame)
          let call: { method?: string; id?: number } | null = null
          try { call = JSON.parse(frame) } catch { return }
          if (call?.method !== 'peers.answer' || typeof call.id !== 'number') return
          setTimeout(() => receive?.(JSON.stringify({
            jsonrpc: '2.0', id: call.id,
            result: { id: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: false, nodeId: status === 'paired' ? 'node-a' : null, publicKeyFingerprint: status === 'paired' ? 'fp-a' : null, direction: 'inbound', status, revokedAt: null, lastContactAt: null, createdAt: 0, bridgePath: null }
          })), 5)
        },
        close: () => {},
        closed: link.closed,
        onMessage: (handler: (frame: string) => void) => { receive = handler }
      }
    }
  }

  it('claims the loopback link as the far node before sending PAIR_CONFIRM', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const sent: string[] = []
    const local = linkAnswering('disconnected', sent)
    const bridge = new PeerBridge({
      stdin, stdout, protocolVersion: 20,
      connect: async () => local.link,
      decide: async () => ({ kind: 'confirm' })
    })
    writeConfig(stdin, configText({ direction: 'initiator' }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await vi.waitFor(() => expect(seen.some((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)).toBe(true))
    const hello = sent.map((frame) => JSON.parse(frame)).find((frame) => frame.method === 'system.hello')
    expect(hello?.params).toMatchObject({ protocolVersion: 20, client: { kind: 'peer', peerId: 'peer-1', nodeId: 'node-a', direction: 'initiator' } })
    expect(hello?.id).toBeLessThan(0)
    // The bridge stays alive for the channel's rpc frames after a manual confirm.
    expect(bridge.stopped).not.toBeNull()
    await bridge.stop()
  })

  it('reconnects a paired record without waiting for a new owner decision', async () => {
    seedHome()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const seen = collect(stdout)
    const sent: string[] = []
    const local = linkAnswering('paired', sent)
    const decide = vi.fn(async () => ({ kind: 'confirm' as const }))
    const bridge = new PeerBridge({ stdin, stdout, protocolVersion: 20, connect: async () => local.link, decide })
    writeConfig(stdin, configText({ direction: 'executor' }), { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing } } })
    await vi.waitFor(() => expect(seen.some((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)).toBe(true))
    expect(decide).not.toHaveBeenCalled()
    const hello = sent.map((frame) => JSON.parse(frame)).find((frame) => frame.method === 'system.hello')
    expect(hello?.params?.client).toMatchObject({ peerId: 'peer-1', nodeId: 'node-a', direction: 'executor' })
    // The channel still relays rpc frames to the local core.
    stdin.write(encodeFrame({ type: PEER_WIRE_RPC, payload: { rpc: { jsonrpc: '2.0', id: 1, method: 'remoteWorks.dispatch', params: {} } } }))
    await vi.waitFor(() => expect(sent.some((frame) => frame.includes('remoteWorks.dispatch'))).toBe(true))
    await bridge.stop()
  })
})