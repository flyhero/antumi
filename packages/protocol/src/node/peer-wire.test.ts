import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { encodeFrame, decodeFrames, PeerHello, PeerPairConfirm, PeerPairRefuse, PEER_WIRE_HELLO, PEER_WIRE_PAIR_CONFIRM, PEER_WIRE_PAIR_REFUSE, PEER_WIRE_RPC } from './peer-wire'

// The wire of the peer channel (docs/PRD 跨主机智能体团队, FR-01): length-prefixed JSON frames over
// one pair of byte streams, as stdio-tunnel does for TCP but for RPC frames and pairing control.
describe('peer wire', () => {
  it('round-trips a frame through encode and decode', () => {
    const frame = { type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', fingerprint: 'fp-a' } } }
    const bytes = encodeFrame(frame)
    const { frames, rest } = decodeFrames(bytes)
    expect(frames).toHaveLength(1)
    expect(frames[0]).toEqual(frame)
    expect(rest.length).toBe(0)
  })

  it('splits a stream that holds several frames and a partial one', () => {
    const a = encodeFrame({ type: PEER_WIRE_HELLO, payload: { hello: { nodeId: 'node-a', fingerprint: 'fp-a' } } })
    const b = encodeFrame({ type: PEER_WIRE_RPC, payload: { rpc: { jsonrpc: '2.0', id: 1, method: 'peers.confirm', params: {} } } })
    const { frames, rest } = decodeFrames(Buffer.concat([a, b, a.subarray(0, 3)]))
    expect(frames).toHaveLength(2)
    expect(rest.length).toBe(3)
  })

  it('carries the rpc frame type through the codec', () => {
    const payload = { rpc: { jsonrpc: '2.0', id: 2, method: 'remoteWorks.dispatch', params: { squadRunId: 'x' } } }
    const { frames } = decodeFrames(encodeFrame({ type: PEER_WIRE_RPC, payload }))
    expect(frames[0]).toMatchObject({ type: PEER_WIRE_RPC })
    expect((frames[0]?.payload as { rpc: { method: string } }).rpc.method).toBe('remoteWorks.dispatch')
  })

  it('parses a pair-confirm with identity and answer fields', () => {
    const parsed = PeerPairConfirm.safeParse({ requestId: '11111111-1111-4111-8111-111111111111', nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.requestId).toBe('11111111-1111-4111-8111-111111111111')
  })

  it('parses a pair-refuse with just the request id', () => {
    const parsed = PeerPairRefuse.safeParse({ requestId: '11111111-1111-4111-8111-111111111111' })
    expect(parsed.success).toBe(true)
  })

  it('parses a hello carrying the initiator identity', () => {
    const parsed = PeerHello.safeParse({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a', pairing: { requestId: 'r-1', name: 'Studio', target: 'dev@box', autoAccept: false } })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.pairing?.name).toBe('Studio')
  })

  it('parses a hello with the wire version, and one without it (a peer older than the field)', () => {
    const withVersion = PeerHello.safeParse({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a', version: 1 })
    expect(withVersion.success).toBe(true)
    expect(withVersion.data?.version).toBe(1)
    expect(PeerHello.safeParse({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }).success).toBe(true)
    expect(PeerHello.safeParse({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a', version: 0 }).success).toBe(false)
  })

  it('parses a pair-refuse that names an outdated wire version', () => {
    const parsed = PeerPairRefuse.safeParse({ requestId: 'r-1', reason: 'version' })
    expect(parsed.success).toBe(true)
    expect(PeerPairRefuse.safeParse({ requestId: 'r-1', reason: 'something-else' }).success).toBe(false)
  })

  it('refuses a hello without a node id', () => {
    expect(PeerHello.safeParse({ publicKeyFingerprint: 'fp' }).success).toBe(false)
  })

  it('decodes frames out of chunked stream input', () => {
    const frame = encodeFrame({ type: PEER_WIRE_PAIR_REFUSE, payload: { requestId: 'r-1' } })
    const stream = new PassThrough()
    const decoded: unknown[] = []
    // A frame may arrive split across chunks; the decoder needs the bytes it has not seen yet.
    let buffered: Buffer = Buffer.alloc(0)
    stream.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const { frames, rest } = decodeFrames(buffered)
      buffered = rest
      decoded.push(...frames)
    })
    stream.write(frame.subarray(0, 4))
    stream.write(frame.subarray(4))
    stream.end()
    expect(decoded).toHaveLength(1)
    expect(decoded[0]).toMatchObject({ type: PEER_WIRE_PAIR_REFUSE })
  })
})