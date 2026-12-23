import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, connectRpc, coreUrl, isRpcMethod, rpcSchemas, type RpcMethod } from '@antumi/protocol'
import { PeerAuditStore } from './peer-audit-store'
import { PeerService } from './peer-service'
import { PeerStore } from './peer-store'
import { Rejection } from './rejection'
import { startRpcServer, type Connection, type RpcHandlers, type RpcServer } from './rpc-server'
import { TaskStore } from './task-store'

// The end-to-end claim of a peer connection (design-T9b §6.2, T9b-7): the bridge on the other
// machine opens a loopback WebSocket and says system.hello with a peer client; core checks the
// pairing record and holds the connection to PEER_METHODS for that side. The whitelist and the
// direction rule are core's (FR-07); this test drives them through the real server.
function stubHandlers(implemented: Partial<RpcHandlers>): RpcHandlers {
  const missing = () => { throw new Rejection('not-in-test') }
  return Object.fromEntries(
    Object.keys(rpcSchemas).filter(isRpcMethod).map((method) => [method, implemented[method] ?? missing])
  ) as RpcHandlers
}

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('a peer connection claimed by system.hello (T9b-7)', () => {
  let dir: string
  let file: string
  let now: number
  let store: PeerStore
  let audit: PeerAuditStore
  let service: PeerService
  let server: RpcServer
  let url: string

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-peer-claim-e2e-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    store = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    service = new PeerService(store, audit, () => now, () => 'node-a')
    server = await startRpcServer({
      port: 0,
      token: 'test-token',
      handlers: stubHandlers({
        'system.hello': ({ client }, connection) => {
          if (client?.kind === 'peer') service.claim(connection, client)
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
    store.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  // A paired inbound record: the other node dialed in, so its connection is the initiator's.
  const pairedInbound = (nodeId = 'node-b') => {
    service.add({ name: 'My laptop', target: 'me@laptop', autoAccept: true })
    return service.answerRequest({
      requestId: id(4), name: 'Studio', target: 'dev@my-box', autoAccept: false,
      callbackTarget: 'me@laptop', callbackName: 'Laptop',
      identity: { nodeId, publicKeyFingerprint: 'fp-b' }
    })
  }

  it('holds a claimed inbound connection to the initiator side (FR-07)', async () => {
    pairedInbound()
    const client = await connectRpc(url)
    try {
      await client.call('system.hello', { protocolVersion: PROTOCOL_VERSION, client: { kind: 'peer', peerId: id(4), nodeId: 'node-b', direction: 'initiator' } })
      // The initiator may push work in.
      await expect(client.call('remoteWorks.dispatch', { squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'x-1', instruction: 'go', capability: 'develop' })).resolves.toMatchObject({ id: id(1) })
      // …but may not call back with a result: that is the executor's method.
      await expect(client.call('remoteWorks.deliverResult', { workId: id(1), state: 'completed', result: 'done', error: null, git: null })).rejects.toMatchObject({ reason: 'peer-not-allowed' })
    } finally {
      client.close()
      await client.closed
    }
  })

  it('holds a claimed outbound connection to the executor side (FR-07)', async () => {
    // An outbound record: this node dialed out, so the other side is the executor.
    const peer = service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    service.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const client = await connectRpc(url)
    try {
      await client.call('system.hello', { protocolVersion: PROTOCOL_VERSION, client: { kind: 'peer', peerId: peer.id, nodeId: 'node-b', direction: 'initiator' } })
      // The executor may only call back with a result; it may not push work in.
      await expect(client.call('remoteWorks.deliverResult', { workId: id(1), state: 'completed', result: 'done', error: null, git: null })).resolves.toMatchObject({ id: id(1) })
      await expect(client.call('remoteWorks.dispatch', { squadRunId: id(2), memberId: id(3), peerId: peer.id, ref: 'x-1', instruction: 'go', capability: 'develop' })).rejects.toMatchObject({ reason: 'peer-not-allowed' })
    } finally {
      client.close()
      await client.closed
    }
  })

  it('takes nothing outside the whitelist on a claimed connection', async () => {
    pairedInbound()
    const client = await connectRpc(url)
    try {
      await client.call('system.hello', { protocolVersion: PROTOCOL_VERSION, client: { kind: 'peer', peerId: id(4), nodeId: 'node-b', direction: 'initiator' } })
      await expect(client.call('tasks.list', {})).rejects.toMatchObject({ reason: 'peer-not-allowed' })
    } finally {
      client.close()
      await client.closed
    }
  })

  it('refuses a claim whose node id does not match the record (FR-10)', async () => {
    pairedInbound('node-b')
    const client = await connectRpc(url)
    try {
      await expect(client.call('system.hello', { protocolVersion: PROTOCOL_VERSION, client: { kind: 'peer', peerId: id(4), nodeId: 'node-other', direction: 'initiator' } })).rejects.toMatchObject({ reason: 'node-id-mismatch' })
      expect(audit.list({ kind: 'node_id_mismatch', peerId: id(4) })).toHaveLength(1)
    } finally {
      client.close()
      await client.closed
    }
  })

  it('refuses a claim for a record that is not paired', async () => {
    // An open outbound request: no identity yet, so a claim must be refused.
    service.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    const client = await connectRpc(url)
    try {
      await expect(client.call('system.hello', { protocolVersion: PROTOCOL_VERSION, client: { kind: 'peer', peerId: store.list()[0]?.id ?? id(4), nodeId: 'node-b', direction: 'initiator' } })).rejects.toMatchObject({ reason: 'not-paired' })
    } finally {
      client.close()
      await client.closed
    }
  })
})