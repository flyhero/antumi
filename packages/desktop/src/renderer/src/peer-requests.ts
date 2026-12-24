import type { Peer } from '@antumi/protocol'

// An inbound pairing request still waiting for this machine's owner: it has never been contacted,
// so a paired-then-offline record is a pairing, not a request (the same rule the nodes settings
// page groups by). Revoked records never count.
export function pendingPeerRequests(peers: readonly Peer[] | null | undefined): Peer[] {
  return (peers ?? []).filter((peer) => peer.direction === 'inbound' && peer.status === 'disconnected' && peer.lastContactAt === null)
}
