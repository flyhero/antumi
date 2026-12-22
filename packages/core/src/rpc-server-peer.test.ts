import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, connectRpc, coreUrl } from '@antumi/protocol'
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