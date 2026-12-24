import os from 'node:os'
import type { Readable, Writable } from 'node:stream'
import { PeerTransport } from './peer-transport'
import { nodePeerSshHost, spawnPeerBridge, type PeerSshHost } from './peer-ssh'
import { resolveBridgeCommand } from './peer-bridge-path'
import { nodePeerKeyHost, peerIdentityKey, type PeerIdentityKey } from './peer-key-install'
import type { PeerService } from './peer-service'
import type { NodeIdentity } from '@antumi/protocol/node'
import { Rejection } from './rejection'

// Whether a channel failure means the far node is out of reach right now rather than a refusal or
// a setup problem the user has to fix. Only these leave a work queued for the node's return
// (FR-06): `peer-bridge-missing`, `ssh-not-found`, `ssh-host-key` and `ssh-auth-failed` are
// reported as they are (FR-01) instead of being parked until the queue sweep times out.
const TRANSIENT_REASONS = new Set(['offline', 'channel-lost', 'channel-timeout', 'ssh-unreachable'])
export function peerChannelTransient(error: unknown): boolean {
  return error instanceof Rejection ? TRANSIENT_REASONS.has(error.reason) : true
}

// The hub of outbound peer channels (design-T9b §5/§7): one PeerTransport per paired peer, each
// started over ssh with the bridge path resolved for that target. The bridge path is probed once
// per peer and cached (design-T9b §5.2); a probe that fails is not cached, so a later connect
// probes again. The token never rides along: the bridge reads core.json on the target itself.

export type PeerChannelHubOptions = {
  peers: PeerService
  identity: () => NodeIdentity
  // The operator's manual bridge path for a target, when the probe found none (design-T9b §5.2).
  manualBridgePath?: (target: string) => string | null
  // The handshake wait for the owner's pairing decision (PRD FR-01/MC-03); undefined falls back to
  // the transport's configured default (60 seconds).
  handshakeTimeoutMs?: number
  // Called when a channel comes up or drops (FR-06).
  onConnected?: (peerId: string) => void
  onDisconnected?: (peerId: string) => void
  // Called when the far node refused a handshake saying the pairing is revoked (FR-09/MC-04).
  onRevoked?: (peerId: string) => void
  host?: PeerSshHost
  // This machine's SSH identity for the channel; the default resolves Antumi's own key (or the
  // user's password-less one). Injectable so tests never touch the real ~/.ssh.
  identityKey?: () => Promise<PeerIdentityKey>
}

export class PeerChannelHub {
  private readonly transports = new Map<string, PeerTransport>()
  // Channels being opened right now: concurrent callers share one transport instead of each
  // spawning a bridge and overwriting the map entry (a leaked second connection).
  private readonly opening = new Map<string, Promise<PeerTransport>>()
  // The bridge command per target, once probed; a failed probe leaves no entry, so a retry probes.
  private readonly bridgeCommands = new Map<string, string[]>()
  private readonly host: PeerSshHost
  private readonly resolveIdentity: () => Promise<PeerIdentityKey>

  constructor(private readonly options: PeerChannelHubOptions) {
    this.host = options.host ?? nodePeerSshHost()
    this.resolveIdentity = options.identityKey ?? (() => peerIdentityKey(nodePeerKeyHost()))
  }

  // The transport for a peer, dialing it when it is not up. The bridge path is resolved before a
  // transport is built: a target without a backend archive fails with `peer-bridge-missing`.
  async channel(peerId: string): Promise<PeerTransport> {
    const held = this.transports.get(peerId)
    if (held) return held
    const pending = this.opening.get(peerId)
    if (pending) return pending
    const opening = this.open(peerId).finally(() => {
      if (this.opening.get(peerId) === opening) this.opening.delete(peerId)
    })
    this.opening.set(peerId, opening)
    return opening
  }

  private async open(peerId: string): Promise<PeerTransport> {
    const peer = this.options.peers.get(peerId)
    // One identity resolution per open: Antumi's own key rides as -i; the user's password-less key
    // needs none. `dedicated` false keeps the pre-identity behavior of the default key search.
    const identityKey = await this.resolveIdentity()
    const identityFile = identityKey.dedicated ? identityKey.file : null
    const command = await this.bridgeCommand(peer.target, identityFile)
    const hostname = os.hostname().trim().slice(0, 80)
    // Only this node's facts go in the config: the bridge resolves its own home, its own pairing
    // record and its own autoAccept on the far machine. `callbackTarget` is this node's own SSH
    // target as the far node can dial back to it, never `peer.target` (which points at the far
    // node). `name` in `pairing` is the label this node gave the far node; `callbackName` is how
    // the far node should label this node (its hostname, shortened to the protocol's limit).
    const config = JSON.stringify({
      identity: this.options.identity(),
      pairing: {
        requestId: peer.id, name: peer.name, target: peer.target, autoAccept: peer.autoAccept,
        ...(peer.callbackTarget ? { callbackTarget: peer.callbackTarget } : {}),
        ...(hostname ? { callbackName: hostname } : {})
      },
      // This node's record direction derives the caller's side: inbound means the far node
      // initiated the pairing and is the initiator of this channel; outbound means it is the executor.
      direction: peer.direction === 'inbound' ? 'initiator' : 'executor'
    })
    const transport = new PeerTransport(this.options.peers, {
      identity: this.options.identity,
      // The owner's pairing decision can take a while (PRD FR-01/MC-03): the handshake waits the
      // configured 60 seconds by default, not the 15 the channel originally used.
      handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      onConnected: this.options.onConnected,
      onDisconnected: this.options.onDisconnected,
      onRevoked: this.options.onRevoked,
      spawn: (target) => {
        const child = spawnPeerBridge(this.host, target, command, config, identityFile)
        return { stdin: child.stdin as Writable, stdout: child.stdout as Readable, stderr: child.stderr as Readable | null }
      }
    })
    this.transports.set(peerId, transport)
    return transport
  }

  // The bridge command for a target: the cached one, or a fresh probe. `manual` wins when set.
  private async bridgeCommand(target: string, identity?: string | null): Promise<string[]> {
    const cached = this.bridgeCommands.get(target)
    if (cached) return cached
    const command = await resolveBridgeCommand(target, this.options.manualBridgePath?.(target) ?? null, this.host, identity)
    this.bridgeCommands.set(target, command)
    return command
  }

  // Drops the cached bridge command for a target and closes any transport whose peer has that
  // target, so the next connect resolves the path fresh (design-T9b §5.2). Called when the
  // operator sets or clears a manual bridge path.
  async invalidate(target: string): Promise<void> {
    this.bridgeCommands.delete(target)
    const toClose: string[] = []
    for (const [peerId] of this.transports) {
      try {
        const peer = this.options.peers.get(peerId)
        if (peer.target === target) toClose.push(peerId)
      } catch { /* peer gone: nothing to close */ }
    }
    await Promise.all(toClose.map((id) => this.close(id)))
  }

  // Tears one peer's channel down, or every channel when no id is given.
  async close(peerId?: string): Promise<void> {
    if (peerId !== undefined) {
      // A channel still being opened closes right after it lands, so no transport outlives the call.
      const pending = this.opening.get(peerId)
      this.opening.delete(peerId)
      if (pending) await pending.catch(() => {})
      const held = this.transports.get(peerId)
      this.transports.delete(peerId)
      await held?.close()
      return
    }
    const all = [...this.transports.values()]
    this.transports.clear()
    await Promise.all(all.map((transport) => transport.close()))
  }
}