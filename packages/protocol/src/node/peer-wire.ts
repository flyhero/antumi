import { z } from 'zod'

// The wire of the peer channel (docs/PRD 跨主机智能体团队, FR-01): length-prefixed JSON frames over
// one pair of byte streams, as stdio-tunnel does for TCP but for RPC frames and pairing control.
// Each frame: type (u8), payload length (u32 BE), payload (JSON). Both ends run the same codec.
export const PEER_WIRE_HELLO = 1
export const PEER_WIRE_PAIR_CONFIRM = 2
export const PEER_WIRE_PAIR_REFUSE = 3
export const PEER_WIRE_RPC = 4

// The wire version this build speaks (FR-01): sent in every hello, so a pairing between nodes of
// different generations is refused with a hint instead of failing later on frames neither side
// parses. Absent from peers older than the field — optional keeps those hellos valid, and zod
// strips a field an older peer does not know, so the check is safe in both directions.
export const PEER_WIRE_VERSION = 1

const HEADER_BYTES = 5
// A frame bigger than this is corrupt or an attack; the protocol's own frame ceiling bounds it.
const MAX_FRAME_BYTES = 64 * 1024 * 1024

// The identity a node carries in its hello, and the pairing request that opens the exchange.
export const PeerHello = z.object({
  nodeId: z.string().trim().min(1).max(200),
  publicKeyFingerprint: z.string().trim().min(1).max(500),
  // This node's PEER_WIRE_VERSION. Optional: a peer older than the field sends no version, and
  // this side then judges compatibility by what it can parse, not by a number it never got.
  version: z.number().int().min(1).optional(),
  // Absent when the channel is already paired and only carries work; present when the channel is
  // opening a pairing, naming the request this node holds for it.
  pairing: z.object({
    requestId: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(80),
    target: z.string().trim().min(1).max(500),
    autoAccept: z.boolean(),
    // The initiator's own reachable SSH target and display name, so the far node can dial back
    // and label the inbound request. Optional for older callers; without them the far node needs
    // its own peer record for the initiator to complete pairing.
    callbackTarget: z.string().trim().min(1).max(500).optional(),
    callbackName: z.string().trim().min(1).max(80).optional()
  }).optional()
})
export type PeerHello = z.infer<typeof PeerHello>

// The other node's answer to a pairing request: its identity, once it confirms.
export const PeerPairConfirm = z.object({
  requestId: z.string().trim().min(1).max(200),
  nodeId: z.string().trim().min(1).max(200),
  publicKeyFingerprint: z.string().trim().min(1).max(500)
})
export type PeerPairConfirm = z.infer<typeof PeerPairConfirm>

// The other node's refusal: the request it will not answer. `revoked` says the far node no longer
// trusts this pairing, so the caller revokes its own record and drops that node's synced copies.
// `version` says the far node speaks an older wire than the hello declared: upgrade the far node
// before pairing (FR-01).
export const PeerPairRefuse = z.object({
  requestId: z.string().trim().min(1).max(200),
  reason: z.enum(['refused', 'revoked', 'version']).optional()
})
export type PeerPairRefuse = z.infer<typeof PeerPairRefuse>

export type PeerWireFrame = { type: number; payload: unknown }

export function encodeFrame(frame: PeerWireFrame): Buffer {
  const payload = Buffer.from(JSON.stringify(frame.payload), 'utf8')
  const header = Buffer.alloc(HEADER_BYTES)
  header.writeUInt8(frame.type, 0)
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, payload])
}

// Splits as many whole frames as `buffer` holds; `rest` is the partial frame, if any. A frame past
// the ceiling is a corrupt stream: the caller drops the channel rather than parse on.
export function decodeFrames(buffer: Buffer): { frames: PeerWireFrame[]; rest: Buffer } {
  const frames: PeerWireFrame[] = []
  let at = 0
  while (buffer.length - at >= HEADER_BYTES) {
    const length = buffer.readUInt32BE(at + 1)
    if (length > MAX_FRAME_BYTES) throw new Error(`peer-wire: frame of ${length} bytes`)
    if (buffer.length - at < HEADER_BYTES + length) break
    const type = buffer.readUInt8(at)
    const payload = buffer.subarray(at + HEADER_BYTES, at + HEADER_BYTES + length)
    frames.push({ type, payload: JSON.parse(payload.toString('utf8')) })
    at += HEADER_BYTES + length
  }
  return { frames, rest: buffer.subarray(at) }
}