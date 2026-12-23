import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, connectRpc, coreUrl } from '@antumi/protocol'
import { TaskStore } from './task-store'
import { PeerStore } from './peer-store'
import { PeerAuditStore } from './peer-audit-store'
import { PeerService } from './peer-service'
import { PeerConnectionGuard } from './peer-connection-guard'
import { Rejection } from './rejection'
import { startRpcServer, type Connection, type RpcHandlers, type RpcServer } from './rpc-server'
import { rpcSchemas, isRpcMethod } from '@antumi/protocol'

function stubHandlers(implemented: Partial<RpcHandlers>): RpcHandlers {
  const missing = () => { throw new Rejection('not-in-test') }
  return Object.fromEntries(
    Object.keys(rpcSchemas).filter(isRpcMethod).map((method) => [method, implemented[method] ?? missing])
  ) as RpcHandlers
}

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('startRpcServer peer connections', () => {
  let server: RpcServer
  let url: string
  let onHello: ((connection: Connection) => void) | null

  beforeEach(async () => {
    onHello = null
    server = await startRpcServer({
      port: 0,
      token: 'test-token',
      handlers: stubHandlers({
        'system.hello': (_params, connection) => {
          onHello?.(connection)
          return { protocolVersion: PROTOCOL_VERSION, serverVersion: 'test', features: [] }
        },
        'remoteWorks.dispatch': () => ({ id: id(1), squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'x-1', state: 'running', instruction: 'go', capability: 'develop', retryOf: null, attempts: 1, result: null, error: null, git: null, delivered: false, createdAt: 0, updatedAt: 0 }),
        'remoteWorks.deliverResult': () => ({ id: id(1), squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'x-1', state: 'completed', instruction: 'go', capability: 'develop', retryOf: null, attempts: 1, result: 'done', error: null, git: null, delivered: false, createdAt: 0, updatedAt: 0 }),
        'tasks.list': () => []
      })
    })
    url = coreUrl({ port: server.port, token: 'test-token' })
  })

  afterEach(async () => {
    await server.close()
  })

  const heldAs = async (setup: (connection: Connection) => void) => {
    onHello = setup
    const client = await connectRpc(url)
    try {
      await client.call('system.hello', { protocolVersion: PROTOCOL_VERSION })
    } catch {
      // The hello may be refused once the connection is held; the hold is what matters.
    }
    return client
  }

  it('lets a paired peer call a method its side may (FR-07)', async () => {
    const client = await heldAs((connection) => { connection.peer = { peerId: id(4), direction: 'initiator', nodeId: 'node-b' } })
    try {
      await expect(client.call('remoteWorks.dispatch', { squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'x-1', instruction: 'go', capability: 'develop' })).resolves.toMatchObject({ id: id(1) })
    } finally {
      client.close()
      await client.closed
    }
  })

  it('refuses a method outside the whitelist on a peer connection (FR-07)', async () => {
    const client = await heldAs((connection) => { connection.peer = { peerId: id(4), direction: 'initiator', nodeId: 'node-b' } })
    try {
      await expect(client.call('tasks.list', {})).rejects.toMatchObject({ reason: 'peer-not-allowed' })
    } finally {
      client.close()
      await client.closed
    }
  })

  it('refuses a method the caller\'s side may not (FR-07)', async () => {
    // The executor may only call back with a result; it may not push work in.
    const client = await heldAs((connection) => { connection.peer = { peerId: id(4), direction: 'executor', nodeId: 'node-b' } })
    try {
      await expect(client.call('remoteWorks.dispatch', { squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'x-1', instruction: 'go', capability: 'develop' })).rejects.toMatchObject({ reason: 'peer-not-allowed' })
    } finally {
      client.close()
      await client.closed
    }
  })

  it('lets the executor deliver a result back (FR-05)', async () => {
    const client = await heldAs((connection) => { connection.peer = { peerId: id(4), direction: 'executor', nodeId: 'node-b' } })
    try {
      await expect(client.call('remoteWorks.deliverResult', { workId: id(1), state: 'completed', result: 'done', error: null, git: null })).resolves.toMatchObject({ id: id(1) })
    } finally {
      client.close()
      await client.closed
    }
  })

  it('takes nothing from a revoked peer connection (FR-01)', async () => {
    const client = await heldAs((connection) => { connection.peer = { peerId: id(4), direction: 'initiator', nodeId: 'node-b', revoked: true } })
    try {
      await expect(client.call('remoteWorks.dispatch', { squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'x-1', instruction: 'go', capability: 'develop' })).rejects.toMatchObject({ reason: 'peer-revoked' })
    } finally {
      client.close()
      await client.closed
    }
  })
})

describe('replay gate on peer connections (FR-10)', () => {
  let dir: string
  let peers: PeerStore
  let audit: PeerAuditStore
  let server: RpcServer
  let peerId: string
  let onHello: ((connection: Connection) => void) | null

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-replay-'))
    const file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    const now = Date.now()
    peers = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    const service = new PeerService(peers, audit, () => now)
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    peerId = peer.id
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const guard = new PeerConnectionGuard(peers, audit, { now: () => now })
    onHello = null
    server = await startRpcServer({
      port: 0,
      token: 'test-token',
      peerGuard: guard,
      handlers: stubHandlers({
        'system.hello': (_params, connection) => {
          onHello?.(connection)
          return { protocolVersion: PROTOCOL_VERSION, serverVersion: 'test', features: [] }
        },
        'remoteWorks.dispatch': () => ({ id: id(1), squadRunId: id(2), memberId: id(3), peerId, ref: 'x-1', state: 'running', instruction: 'go', capability: 'develop', retryOf: null, attempts: 1, result: null, error: null, git: null, delivered: false, createdAt: 0, updatedAt: 0 })
      })
    })
  })

  afterEach(async () => {
    await server.close()
    peers.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('refuses a replayed or stale sequence before the handler runs', async () => {
    const client = await connectRpc(coreUrl({ port: server.port, token: 'test-token' }))
    onHello = (connection) => { connection.peer = { peerId, direction: 'initiator', nodeId: 'node-b' } }
    try {
      await client.call('system.hello', { protocolVersion: PROTOCOL_VERSION })
      const fields = { squadRunId: id(2), memberId: id(3), peerId, ref: 'x-1', instruction: 'go', capability: 'develop' as const }
      const at = Date.now()
      await expect(client.call('remoteWorks.dispatch', { ...fields, epoch: 'boot-a', seq: 1, sentAt: at })).resolves.toMatchObject({ id: id(1) })
      await expect(client.call('remoteWorks.dispatch', { ...fields, epoch: 'boot-a', seq: 1, sentAt: at + 10 })).rejects.toMatchObject({ reason: 'stale-sequence' })
      await expect(client.call('remoteWorks.dispatch', { ...fields, epoch: 'boot-a', seq: 2, sentAt: at - 6 * 60_000 })).rejects.toMatchObject({ reason: 'stale-sequence' })
      expect(audit.list({ kind: 'replay_refused', peerId })).toHaveLength(2)
    } finally {
      client.close()
      await client.closed
    }
  })

  it('advances the peer sequence for a call its side may not make, so a later allowed call is not a gap', async () => {
    const client = await connectRpc(coreUrl({ port: server.port, token: 'test-token' }))
    onHello = (connection) => { connection.peer = { peerId, direction: 'initiator', nodeId: 'node-b' } }
    try {
      await client.call('system.hello', { protocolVersion: PROTOCOL_VERSION })
      const fields = { squadRunId: id(2), memberId: id(3), peerId, ref: 'x-1', instruction: 'go', capability: 'develop' as const }
      const at = Date.now()
      await expect(client.call('remoteWorks.dispatch', { ...fields, epoch: 'boot-a', seq: 1, sentAt: at })).resolves.toMatchObject({ id: id(1) })
      // Refused methods still consumed the sender's sequence: 100 of them must not open a gap the
      // replay gate later reads as a stale sequence (FR-10).
      for (let seq = 2; seq <= 101; seq++) {
        await expect(client.call('tasks.list', { epoch: 'boot-a', seq, sentAt: at + seq } as never)).rejects.toMatchObject({ reason: 'peer-not-allowed' })
      }
      await expect(client.call('remoteWorks.dispatch', { ...fields, epoch: 'boot-a', seq: 102, sentAt: at + 102 })).resolves.toMatchObject({ id: id(1) })
    } finally {
      client.close()
      await client.closed
    }
  })
})