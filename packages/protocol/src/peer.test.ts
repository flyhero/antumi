import { describe, expect, it } from 'vitest'
import {
  PeerStatus, PeerAddFields, Peer, Peers, peerPairAccepted, checkRemoteLeader, isPeerMethod,
  PEER_METHODS, peerMayCall, peerRateLimited, PEER_RATE_LIMIT,
  peerSequenceCheck, PEER_REPLAY_MAX_GAP, PEER_REPLAY_MAX_AGE_MS
} from './peer'
import { MOBILE_NOTIFICATIONS } from './mobile-access'
import { rpcNotificationSchemas, rpcSchemas } from './rpc'
import { SyncedTeam } from './team-sync'

describe('the peer allowlist (FR-07)', () => {
  it('names only methods that exist', () => {
    for (const method of Object.keys(PEER_METHODS)) expect(isPeerMethod(method), method).toBe(true)
  })

  it('keeps the minimal set: dispatch, cancel, query, send back, sync, deliver results, environment', () => {
    expect([...PEER_METHODS].sort()).toEqual([
      'projects.list',
      'remoteWorks.answerQuestion',
      'remoteWorks.cancel',
      'remoteWorks.deliverResult',
      'remoteWorks.dispatch',
      'remoteWorks.prepareRepo',
      'remoteWorks.query',
      'remoteWorks.sendBack',
      'remoteWorks.waiting',
      'system.environment',
      'teamSync.ownerRoleSync',
      'teamSync.push',
      'teamSync.remove'
    ])
  })

  it('refuses everything outside the list, whatever the pairing', () => {
    // Pairing answers stay with the owner on this computer: the channel's frames carry the
    // handshake, never an rpc from the other node (FR-01).
    for (const method of ['conversations.send', 'tasks.start', 'mobile.revoke', 'agentProfiles.save', 'squads.start', 'remoteWorks.retry', 'projects.recent', 'peers.confirm', 'peers.refuse'] as const) {
      expect(peerMayCall(method), method).toBe(false)
    }
  })

  it('lets both sides of the pairing call the whole list (FR-07)', () => {
    // Either node may lead a team whose members run on the other, so the direction split is gone:
    // push, callback and inventory methods all pass from both sides.
    for (const method of ['remoteWorks.dispatch', 'remoteWorks.prepareRepo', 'remoteWorks.cancel', 'remoteWorks.query', 'remoteWorks.sendBack', 'remoteWorks.answerQuestion', 'remoteWorks.deliverResult', 'remoteWorks.waiting', 'teamSync.push', 'teamSync.remove', 'teamSync.ownerRoleSync', 'projects.list', 'system.environment'] as const) {
      expect(peerMayCall(method), method).toBe(true)
    }
  })
})

describe('the rate limit (FR-10)', () => {
  it('defaults to 60 per minute and refuses the 61st within it', () => {
    expect(PEER_RATE_LIMIT).toBe(60)
    const limit = peerRateLimited(() => 0)
    for (let i = 0; i < PEER_RATE_LIMIT; i++) expect(limit(), `call ${i}`).toBe(false)
    expect(limit()).toBe(true)
  })

  it('counts again after a minute passes', () => {
    let now = 0
    const limit = peerRateLimited(() => now)
    for (let i = 0; i < PEER_RATE_LIMIT; i++) expect(limit()).toBe(false)
    expect(limit()).toBe(true)
    now = 60_000
    expect(limit()).toBe(false)
  })

  it('takes a configurable limit', () => {
    const limit = peerRateLimited(() => 0, 3)
    expect(limit()).toBe(false)
    expect(limit()).toBe(false)
    expect(limit()).toBe(false)
    expect(limit()).toBe(true)
  })
})

describe('the replay sequence window (FR-10/LP-04)', () => {
  it('strips the replay envelope from the params a handler sees (FR-10)', () => {
    // The transport injects epoch/seq/sentAt into the params object; a teamSync.push's params IS
    // the team, whose handler rejects any field outside the sync whitelist. The envelope is
    // transport metadata: the parsed params a handler receives must not carry it.
    const team = {
      id: '9fc3834d-7cd1-463c-ba3f-b78db910d003', name: 'test', description: '', instructions: '',
      members: [
        { id: '4d524a79-e10d-4701-a03d-bbebbcf2b1c7', name: '队长', agent: 'claude', capability: 'readOnly' },
        { id: 'ad5f2832-e10d-4701-a03d-bbebbcf2b1c7', name: '开发', agent: 'claude', capability: 'develop', nodeId: 'a815288b-ea52-4539-a888-aec11dfce363' }
      ],
      leaderId: '4d524a79-e10d-4701-a03d-bbebbcf2b1c7',
      originPeerId: 'b1e95ab4-0ff7-4b65-b64b-598cc389a99c',
      version: 1, syncedAt: 1
    }
    const wire = { ...team, epoch: 'boot-a', seq: 1, sentAt: 1 }
    const parsed = rpcSchemas['teamSync.push'].params.safeParse(wire)
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    expect('epoch' in parsed.data).toBe(false)
    expect('seq' in parsed.data).toBe(false)
    expect('sentAt' in parsed.data).toBe(false)
    expect(SyncedTeam.safeParse(parsed.data).success).toBe(true)
  })

  it('accepts increasing sequences and rejects replays within one epoch', () => {
    const first = peerSequenceCheck(null, 'boot-a', 1, 1_000, 1_000)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const second = peerSequenceCheck(first.state, 'boot-a', 2, 1_100, 1_100)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    // Even with a newer timestamp, the same sequence is a replay.
    expect(peerSequenceCheck(second.state, 'boot-a', 2, 1_200, 1_200)).toEqual({ ok: false, reason: 'stale-sequence' })
    expect(peerSequenceCheck(second.state, 'boot-a', 1, 1_200, 1_200)).toEqual({ ok: false, reason: 'stale-sequence' })
  })

  it('rejects a gap over 100 or a timestamp outside the age window', () => {
    const state = { epoch: 'boot-a', seq: 10, sentAt: 1_000 }
    expect(peerSequenceCheck(state, 'boot-a', 10 + PEER_REPLAY_MAX_GAP, 1_100, 1_100).ok).toBe(true)
    expect(peerSequenceCheck(state, 'boot-a', 10 + PEER_REPLAY_MAX_GAP + 1, 1_100, 1_100)).toEqual({ ok: false, reason: 'stale-sequence' })
    expect(peerSequenceCheck(state, 'boot-a', 11, 1_000 - PEER_REPLAY_MAX_AGE_MS - 1, 1_000)).toEqual({ ok: false, reason: 'stale-sequence' })
    expect(peerSequenceCheck(state, 'boot-a', 11, 1_000 + PEER_REPLAY_MAX_AGE_MS + 1, 1_000)).toEqual({ ok: false, reason: 'stale-sequence' })
  })

  it('judges frames by sequence, never by comparing the two machines wall clocks', () => {
    // Home machines drift and step: a frame whose timestamp sits minutes behind the receiver's
    // clock, or whose sender's clock was stepped backwards mid-channel, is judged by its sequence
    // alone — otherwise a poisoned high-water mark would wedge the channel until real time caught up.
    const now = 2 * 86_400_000
    const state = { epoch: 'boot-a', seq: 10, sentAt: now - 60_000 }
    expect(peerSequenceCheck(state, 'boot-a', 11, now - 11 * 60_000, now).ok).toBe(true)
    const stepped = peerSequenceCheck(state, 'boot-a', 11, now - 5 * 60_000, now)
    expect(stepped.ok).toBe(true)
    if (!stepped.ok) return
    expect(peerSequenceCheck(stepped.state, 'boot-a', 12, now - 4 * 60_000, now).ok).toBe(true)
  })

  it('lets a restart count from 0 again under a new epoch; only the age window bounds old frames', () => {
    const now = 2 * 86_400_000
    const state = { epoch: 'boot-a', seq: 50, sentAt: now - 60_000 }
    // A re-dialed channel or restarted sender counts from 1, whatever the recorded timestamp says:
    // the clocks of two home machines cannot be compared, the window decides.
    expect(peerSequenceCheck(state, 'boot-b', 1, now - 5 * 60_000, now).ok).toBe(true)
    // A frame older than the window is refused whatever its epoch claims.
    expect(peerSequenceCheck(state, 'boot-b', 1, now - PEER_REPLAY_MAX_AGE_MS - 1, now)).toEqual({ ok: false, reason: 'stale-sequence' })
    expect(peerSequenceCheck(state, 'boot-b', 1, now + 60_000, now).ok).toBe(true)
  })
})

describe('the peer record (FR-01)', () => {
  const add = { name: ' Studio ', target: ' dev@my-box ', autoAccept: true }

  it('trims its name and ssh target, and takes the target as given', () => {
    expect(PeerAddFields.parse(add)).toEqual({ name: 'Studio', target: 'dev@my-box', autoAccept: true })
  })

  it('refuses an empty name, a name that is only spaces, or an empty target', () => {
    expect(PeerAddFields.safeParse({ ...add, name: '   ' }).success).toBe(false)
    expect(PeerAddFields.safeParse({ ...add, target: '  ' }).success).toBe(false)
  })

  it('takes a target as user@host, host, or a config alias, and nothing else', () => {
    for (const target of ['dev@my-box', 'my-box', 'studio-alias', '10.0.0.2', 'user@10.0.0.2']) {
      expect(PeerAddFields.safeParse({ ...add, target }).success, target).toBe(true)
    }
    for (const target of ['ssh://dev@my-box', 'dev@my-box/path', '-bad', 'dev @box', 'user@10.0.0.2:2222', '']) {
      expect(PeerAddFields.safeParse({ ...add, target }).success, target).toBe(false)
    }
  })

  it('refuses more than 40 peers', () => {
    const many = Array.from({ length: 41 }, (_, i) => Peer.parse({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `n${i}`, target: 'h', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null }))
    expect(Peers.safeParse(many).success).toBe(false)
  })

  it('parses a stored peer with its fingerprint and direction', () => {
    const peer = Peer.parse({ id: '00000000-0000-4000-8000-000000000001', name: 'Studio', target: 'dev@my-box', autoAccept: false, nodeId: 'node-1', publicKeyFingerprint: 'SHA256:abc', direction: 'inbound', status: 'paired', createdAt: 5, revokedAt: null, lastContactAt: 7 })
    expect(peer.nodeId).toBe('node-1')
    expect(peer.direction).toBe('inbound')
    expect(peer.status).toBe('paired')
  })

  it('defaults bridgePath to null when the field is absent', () => {
    const peer = Peer.parse({ id: '00000000-0000-4000-8000-000000000002', name: 'Studio', target: 'dev@my-box', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })
    expect(peer.bridgePath).toBeNull()
  })

  it('round-trips a stored bridgePath', () => {
    const peer = Peer.parse({ id: '00000000-0000-4000-8000-000000000003', name: 'Studio', target: 'dev@my-box', autoAccept: false, nodeId: 'node-1', publicKeyFingerprint: 'fp', direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null, bridgePath: '/opt/antumi/peer-bridge.mjs' })
    expect(peer.bridgePath).toBe('/opt/antumi/peer-bridge.mjs')
  })

  it('accepts a pairing with the exchanged identity', () => {
    expect(peerPairAccepted({ nodeId: 'node-2', publicKeyFingerprint: 'SHA256:xyz' })).toEqual({ nodeId: 'node-2', publicKeyFingerprint: 'SHA256:xyz' })
    expect(peerPairAccepted({ nodeId: ' ', publicKeyFingerprint: 'x' })).toBeNull()
  })

  it('refuses an unknown status', () => {
    expect(PeerStatus.safeParse('broken').success).toBe(false)
    expect(PeerStatus.options).toEqual(['paired', 'disconnected', 'revoked'])
  })
})

describe('the federated squad rules (FR-02)', () => {
  it('refuses a remote member as the leader', () => {
    expect(checkRemoteLeader({ leaderId: 'm1', members: [{ id: 'm1', nodeId: 'peer-1' }, { id: 'm2' }] })).toBe('squad-leader-remote')
    expect(checkRemoteLeader({ leaderId: 'm1', members: [{ id: 'm1' }, { id: 'm2', nodeId: 'peer-1' }] })).toBeNull()
    expect(checkRemoteLeader({ leaderId: 'm9', members: [{ id: 'm1' }] })).toBe('squad-leader-remote')
  })
})

describe('the peers rpc (FR-01)', () => {
  it('saves a peer from the add fields', () => {
    const params = rpcSchemas['peers.add'].params
    expect(params.parse({ name: 'Studio', target: 'dev@my-box' })).toEqual({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    expect(params.parse({ name: 'Studio', target: 'dev@my-box', autoAccept: true }).autoAccept).toBe(true)
    expect(params.safeParse({ name: 'x' }).success).toBe(false)
  })

  it('takes one destination and one password for the key install, nothing else', () => {
    const params = rpcSchemas['peers.installKey'].params
    expect(params.parse({ destination: 'dev@10.0.0.2', password: 'secret' })).toEqual({ destination: 'dev@10.0.0.2', password: 'secret' })
    expect(params.safeParse({ destination: 'dev@10.0.0.2', password: '' }).success).toBe(false)
    expect(params.safeParse({ destination: 'not a target', password: 'secret' }).success).toBe(false)
  })

  it('confirms a pairing request with its identity, or refuses it', () => {
    const params = rpcSchemas['peers.confirm'].params
    expect(params.parse({ requestId: 'r1', nodeId: 'node-2', publicKeyFingerprint: 'SHA256:xyz' })).toEqual({ requestId: 'r1', nodeId: 'node-2', publicKeyFingerprint: 'SHA256:xyz' })
    expect(params.safeParse({ requestId: 'r1', nodeId: ' ', publicKeyFingerprint: 'x' }).success).toBe(false)
  })

  it('sets the manual bridge path for a peer', () => {
    const params = rpcSchemas['peers.setBridgePath'].params
    expect(params.parse({ id: '00000000-0000-4000-8000-000000000001', path: '/opt/antumi/peer-bridge.mjs' })).toEqual({ id: '00000000-0000-4000-8000-000000000001', path: '/opt/antumi/peer-bridge.mjs' })
    expect(params.parse({ id: '00000000-0000-4000-8000-000000000001', path: null }).path).toBeNull()
    // trims the path
    expect(params.parse({ id: '00000000-0000-4000-8000-000000000001', path: '  /opt/x.mjs  ' }).path).toBe('/opt/x.mjs')
    // refuses empty path (non-null)
    expect(params.safeParse({ id: '00000000-0000-4000-8000-000000000001', path: '   ' }).success).toBe(false)
    // refuses bad uuid
    expect(params.safeParse({ id: 'not-a-uuid', path: '/opt/x.mjs' }).success).toBe(false)
  })

  it('sets the callback target for a peer, null clearing it', () => {
    const params = rpcSchemas['peers.setCallbackTarget'].params
    expect(params.parse({ id: '00000000-0000-4000-8000-000000000001', target: 'me@studio' })).toEqual({ id: '00000000-0000-4000-8000-000000000001', target: 'me@studio' })
    expect(params.parse({ id: '00000000-0000-4000-8000-000000000001', target: null }).target).toBeNull()
    // trims the target
    expect(params.parse({ id: '00000000-0000-4000-8000-000000000001', target: '  me@studio  ' }).target).toBe('me@studio')
    // refuses a bad target shape and a bad uuid
    expect(params.safeParse({ id: '00000000-0000-4000-8000-000000000001', target: 'has space' }).success).toBe(false)
    expect(params.safeParse({ id: 'not-a-uuid', target: 'me@studio' }).success).toBe(false)
  })

  it('takes the bridge on this node\'s machine telling core about an inbound request (design-T9b §3.3)', () => {
    // Local-only: the bridge reaches peers.answer over loopback, never added to PEER_METHODS.
    const params = rpcSchemas['peers.answer'].params
    expect(params.parse({ requestId: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: false })).toEqual({ requestId: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: false })
    // autoAccept carries the other node's identity, the pair stands at once.
    expect(params.parse({ requestId: 'req-1', name: 'Studio', target: 'dev@my-box', autoAccept: true, identity: { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' } }).identity).toEqual({ nodeId: 'node-a', publicKeyFingerprint: 'fp-a' })
    expect(params.safeParse({ requestId: 'req-1' }).success).toBe(false)
    expect(Object.keys(PEER_METHODS)).not.toContain('peers.answer')
  })

  it('tells the bridge on this node\'s machine the owner\'s decision on an open request (design-T9b §3.3)', () => {
    // Core pushes this to the bridge that dialed in, over the loopback link, once the owner has
    // confirmed or refused: the bridge holds the request open until then.
    expect(rpcNotificationSchemas['peers.pairDecided'].parse({ requestId: 'req-1', kind: 'confirm' })).toEqual({ requestId: 'req-1', kind: 'confirm' })
    expect(rpcNotificationSchemas['peers.pairDecided'].parse({ requestId: 'req-1', kind: 'refuse' })).toEqual({ requestId: 'req-1', kind: 'refuse' })
    expect(rpcNotificationSchemas['peers.pairDecided'].safeParse({ requestId: 'req-1' }).success).toBe(false)
    // A phone never sees this: it is the bridge's signal, not a client's.
    expect(MOBILE_NOTIFICATIONS.has('peers.pairDecided')).toBe(false)
  })
})

// The bridge claims this node's connection as a peer's with a system.hello that names the pairing
// record and the node behind it (design-T9b §6.1). Core then holds the connection to PEER_METHODS.
describe('the peer client of system.hello (FR-01/FR-07)', () => {
  const params = rpcSchemas['system.hello'].params

  it('parses a peer client naming the record, the node and its side', () => {
    const parsed = params.safeParse({ protocolVersion: 1, client: { kind: 'peer', peerId: '11111111-1111-4111-8111-111111111111', nodeId: 'node-b', direction: 'initiator' } })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.client).toMatchObject({ kind: 'peer', peerId: '11111111-1111-4111-8111-111111111111', nodeId: 'node-b', direction: 'initiator' })
  })

  it('parses the executor side too', () => {
    const parsed = params.safeParse({ protocolVersion: 1, client: { kind: 'peer', peerId: '22222222-2222-4222-8222-222222222222', nodeId: 'node-b', direction: 'executor' } })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.client).toMatchObject({ kind: 'peer', direction: 'executor' })
  })

  it('refuses a peer client without a record id, node id, or a known direction', () => {
    const base = { protocolVersion: 1 }
    expect(params.safeParse({ ...base, client: { kind: 'peer', nodeId: 'node-b', direction: 'initiator' } }).success).toBe(false)
    expect(params.safeParse({ ...base, client: { kind: 'peer', peerId: 'p1', direction: 'initiator' } }).success).toBe(false)
    expect(params.safeParse({ ...base, client: { kind: 'peer', peerId: 'p1', nodeId: 'node-b', direction: 'observer' } }).success).toBe(false)
  })

  it('keeps the other clients it already carries', () => {
    expect(params.safeParse({ protocolVersion: 1, client: { kind: 'mobile', deviceId: 'd1' } }).success).toBe(true)
    expect(params.safeParse({ protocolVersion: 1 }).success).toBe(true)
  })
})