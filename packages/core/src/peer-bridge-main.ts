import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { WebSocket } from 'ws'
import { z } from 'zod'
import { PROTOCOL_VERSION } from '@antumi/protocol'
import { bridgeHome, PeerBridge, type PeerBridgeLink } from './peer-bridge'
import { Rejection } from './rejection'

// The peer bridge as a program: `node peer-bridge.mjs` on the peer's machine, started by the
// initiator over ssh (docs/PRD 跨主机智能体团队, design-T9b §3). It reads its config as the first
// line of stdin, answers the pairing handshake on stdout, and relays rpc frames to the local core
// over loopback WebSocket. stdout carries frames only, so anything said goes to stderr.

function fail(error: unknown): never {
  process.stderr.write(`[antumi-peer-bridge] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}

// The link to the local core: a loopback WebSocket carrying the token from core.json (never over
// the wire to the other machine). The bridge feeds the core's answers back through onMessage.
function connectLocalCore(port: number, token: string): Promise<PeerBridgeLink> {
  const url = `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
  const socket = new WebSocket(url)
  let messageHandler: ((frame: string) => void) | null = null
  socket.on('message', (data: Buffer) => { messageHandler?.(data.toString('utf8')) })
  const closed = new Promise<void>((resolve) => {
    socket.on('close', () => resolve())
    socket.on('error', () => resolve())
  })
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve({
      send: (frame: string) => { if (socket.readyState === socket.OPEN) socket.send(frame) },
      close: () => socket.close(),
      closed,
      onMessage: (handler) => { messageHandler = handler }
    }))
    socket.on('error', (error: Error) => reject(error))
  })
}

// The owner's decision on an open pairing request (design-T9b §3.3): the bridge holds the request
// open for the owner, and the answer follows their decision. The owner's confirm or refuse rides on
// the local RPC (peers.confirm / peers.refuse); core then pushes `peers.pairDecided` back over the
// loopback link — this dials a second loopback connection just to hear it, and settles when it
// arrives. The connection closes with the promise; nothing lingers.
function waitForOwnerDecision(
  requestId: string,
  port: number,
  token: string,
  stop: Promise<unknown>
): Promise<{ kind: 'confirm' | 'refuse' }> {
  return new Promise((resolve) => {
    let settled = false
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`)
    const settle = (kind: 'confirm' | 'refuse') => {
      if (settled) return
      settled = true
      socket.close()
      resolve({ kind })
    }
    socket.on('message', (data: Buffer) => {
      let frame: unknown
      try { frame = JSON.parse(data.toString('utf8')) } catch { return }
      const notification = frame as { jsonrpc?: string; method?: string; params?: { requestId?: string; kind?: string } }
      if (notification.method !== 'peers.pairDecided') return
      if (notification.params?.requestId !== requestId) return
      settle(notification.params.kind === 'refuse' ? 'refuse' : 'confirm')
    })
    // The link dropped before the decision: the handshake times out on the other side, so this
    // bridge exits rather than hold the channel open forever (design-T9b §3.3).
    socket.on('close', () => settle('refuse'))
    socket.on('error', () => settle('refuse'))
    // The SSH channel closed (handshake timeout or stdin end) while the owner had not decided:
    // close this loopback socket too so the bridge process can exit.
    void stop.then(() => settle('refuse'))
  })
}

// The local core's endpoint, read from this node's home: the bridge dials a second loopback
// connection for the owner's decision while the handshake's own link stays for the rpc relay.
function readLocalEndpoint(home: string): Promise<{ port: number; token: string }> {
  return readFile(path.join(home, 'core.json'), 'utf8').then((raw) => {
    const parsed = z.object({ port: z.number().int(), token: z.string().min(1) }).safeParse(JSON.parse(raw))
    if (!parsed.success) throw new Rejection('no-core-endpoint', '对端 core.json 不完整')
    return parsed.data
  })
}

const bridge = new PeerBridge({
  stdin: process.stdin,
  stdout: process.stdout,
  protocolVersion: PROTOCOL_VERSION,
  connect: (endpoint) => connectLocalCore(endpoint.port, endpoint.token),
  // The owner's decision on an open request: hold it open until core pushes `peers.pairDecided`
  // back (design-T9b §3.3). The endpoint is read from this node's own home, never from the
  // initiator's config (their home paths differ).
  decide: async (request) => {
    const endpoint = await readLocalEndpoint(bridgeHome())
    return waitForOwnerDecision(request.requestId, endpoint.port, endpoint.token, request.stop)
  }
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void bridge.stop())
}
const reason = await bridge.stopped
if (reason) process.stderr.write(`[antumi-peer-bridge] ${reason.message}\n`)
process.exit(0)