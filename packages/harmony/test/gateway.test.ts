import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { PROTOCOL_VERSION, base64Url, coreUrl, decodePairingCode as protocolDecode, rpcSchemas, type RpcMethod } from '@antumi/protocol'
import { keyPairFromPrivate as protocolKeyPair } from '@antumi/protocol/mobile'
import { connectMobile, computerUrls, MobileConnectError, type MobileConnection } from '../entry/src/main/ets/link/connector'
import { keyPairFromPrivate, type NoiseKeyPair } from '../entry/src/main/ets/link/noise'
import { decodePairingCode } from '../entry/src/main/ets/link/pairing'
import { RpcClient, RpcError } from '../entry/src/main/ets/link/rpc'
import type { SocketFactory } from '../entry/src/main/ets/link/socket'
import { Gateway } from '../../core/src/gateway'
import type { GatewayLauncher } from '../../core/src/mobile-service'
import { MobileService } from '../../core/src/mobile-service'
import { MobileStore } from '../../core/src/mobile-store'
import { Rejection } from '../../core/src/rejection'
import { startRpcServer, type RpcHandlers, type RpcServer } from '../../core/src/rpc-server'
import { TaskStore } from '../../core/src/task-store'
import { until } from '../../core/src/fake-connection'

// The HarmonyOS app's link code (packages/harmony, written for the ArkTS compiler) against the real
// gateway and core, as core's mobile-link.test.ts does for protocol's connector: what works here is what
// the phone will speak, only the socket under it differs.

const BIG = Array.from({ length: 300 }, (_, index) => `/projects/${index}/${'x'.repeat(1000)}`)
const random = (length: number): Uint8Array => Uint8Array.from(randomBytes(length))
const HELLO = { name: 'HarmonyOS phone', platform: 'other', app: 'harmony-test' }

// Node's `ws` behind the socket interface the connector speaks to; on the phone it is
// @ohos.net.webSocket behind the same interface.
const nodeSocket: SocketFactory = (url, handlers) => {
  const socket = new WebSocket(url)
  socket.binaryType = 'nodebuffer'
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    handlers.onClose()
  }
  socket.on('open', () => handlers.onOpen())
  socket.on('message', (data: Buffer, isBinary: boolean) => handlers.onMessage(isBinary ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() : data.toString('utf8')))
  socket.on('close', close)
  socket.on('error', () => socket.terminate())
  return {
    sendText: (text) => socket.send(text),
    sendBinary: (data) => socket.send(data),
    close: () => {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate()
      else socket.close()
    }
  }
}

function handlers(mobile: () => MobileService, calls: string[]): RpcHandlers {
  const implemented: Partial<RpcHandlers> = {
    'system.hello': ({ client }, connection) => {
      if (client?.kind === 'mobile') mobile().authorize(connection, client.deviceId)
      return { protocolVersion: PROTOCOL_VERSION, serverVersion: 'test', features: ['mobile'] }
    },
    'conversations.list': () => [],
    'projects.recent': () => BIG,
    'conversations.interrupt': ({ id }) => {
      calls.push(`interrupt ${id}`)
      return { ok: true }
    }
  }
  const missing = () => {
    throw new Rejection('not-in-test')
  }
  return Object.fromEntries((Object.keys(rpcSchemas) as RpcMethod[]).map((method) => [method, implemented[method] ?? missing])) as RpcHandlers
}

function inProcess(onPort: (port: number) => void): GatewayLauncher {
  return (onMessage, onExit) => {
    let gateway: Gateway | null = null
    return {
      send: (message) => {
        if (message.type === 'start') {
          const { config } = message
          gateway = new Gateway({
            port: 0, host: '127.0.0.1', coreUrl: config.coreUrl, computerName: config.computerName,
            staticKey: protocolKeyPair(base64Url.decode(config.privateKey)),
            onPairing: (pairing) => onMessage({ type: 'paired', ...pairing }),
            onBridge: (state) => onMessage({ type: 'bridge', ...state })
          })
          void gateway.start().then((port) => {
            onPort(port)
            onMessage({ type: 'listening', port })
          })
        } else if (message.type === 'devices') gateway?.setDevices(message.devices)
        else if (message.type === 'hosts') gateway?.setHosts(message.hosts)
        else if (message.type === 'pairing') gateway?.setPairing(message.pairing)
        else if (message.type === 'answer') gateway?.answerPairing(message.pairingId, message.answer)
        else if (message.type === 'bridge') gateway?.setBridge(message.bridge)
        else gateway?.revoke(message.deviceId)
      },
      stop: () => void gateway?.stop().then(onExit)
    }
  }
}

describe('the HarmonyOS app\'s link against the real gateway', () => {
  let dir: string
  let tasks: TaskStore
  let store: MobileStore
  let server: RpcServer
  let mobile: MobileService
  let port = 0
  let calls: string[]
  const open: MobileConnection[] = []

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-harmony-'))
    // The task store migrates the database the mobile store shares.
    tasks = new TaskStore(path.join(dir, 'antumi.db'))
    store = new MobileStore(path.join(dir, 'antumi.db'))
    calls = []
    const token = 'test-token'
    server = await startRpcServer({ port: 0, token, handlers: handlers(() => mobile, calls) })
    mobile = new MobileService(store, {
      dir: path.join(dir, 'mobile'),
      connections: () => server.connections,
      changed: () => {},
      launch: inProcess((value) => (port = value)),
      computerName: 'Studio',
      addresses: async () => ['127.0.0.1']
    })
    await mobile.start(coreUrl({ port: server.port, token }))
    await mobile.setEnabled(true)
    await until(() => (mobile.status().state === 'running' ? true : undefined))
  })

  afterEach(async () => {
    open.splice(0).forEach((connection) => connection.close())
    mobile.stop()
    await server.close()
    await until(() => (server.connections.size === 0 ? true : undefined))
    await new Promise((resolve) => setTimeout(resolve, 20))
    store.close()
    tasks.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function pair(phone: NoiseKeyPair, access: 'view' | 'operate' | null = 'view') {
    const pairing = await mobile.beginPairing()
    // The phone reads the QR code with its own decoder; protocol's reads it the same.
    const code = decodePairingCode(pairing.uri)!
    expect(code).toEqual({ ...protocolDecode(pairing.uri)!, bridges: protocolDecode(pairing.uri)!.bridges ?? [] })
    let shown = ''
    const connecting = connectMobile({
      urls: [`ws://127.0.0.1:${port}/`], mode: 'pair', staticKey: phone, computerKey: base64Url.decode(code.key),
      pairingId: code.pairing, psk: base64Url.decode(code.psk), hello: HELLO, random, socket: nodeSocket,
      onPairingCode: (value) => (shown = value)
    })
    const request = await until(() => mobile.status().pairing?.request ?? undefined)
    // The code both screens show is the same.
    expect(request).toMatchObject({ name: 'HarmonyOS phone', platform: 'other', code: shown })
    mobile.confirmPairing(pairing.id, access)
    const connection = await connecting
    open.push(connection)
    return { connection, computerKey: base64Url.decode(code.key) }
  }

  it('pairs after the user confirms on the computer, and calls core over the link', async () => {
    const { connection } = await pair(keyPairFromPrivate(random(32)))
    expect(connection.welcome).toMatchObject({ access: 'view', computer: 'Studio', serverVersion: 'test' })
    expect(mobile.status().devices).toMatchObject([{ name: 'HarmonyOS phone', platform: 'other', access: 'view', online: true }])
    const rpc = new RpcClient(connection)
    expect(await rpc.call('conversations.list', {})).toEqual([])
    // A frame far over one Noise message comes back in chunks and whole.
    expect(await rpc.call('projects.recent', {})).toEqual(BIG)
  })

  it('is held to its access by core, and gets notifications', async () => {
    const { connection } = await pair(keyPairFromPrivate(random(32)))
    const rpc = new RpcClient(connection)
    await expect(rpc.call('conversations.interrupt', { id: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    await expect(rpc.call('files.read', { roots: ['/'], path: '/etc/hosts' })).rejects.toBeInstanceOf(RpcError)
    expect(calls).toEqual([])
    const seen: string[] = []
    rpc.on('conversations.deleted', (params) => seen.push(JSON.stringify(params)))
    server.broadcast('conversations.deleted', { id: '11111111-1111-4111-8111-111111111111' })
    await until(() => (seen.length > 0 ? true : undefined))
    expect(seen).toEqual(['{"id":"11111111-1111-4111-8111-111111111111"}'])
    mobile.setAccess(connection.welcome.deviceId, 'operate')
    expect(await rpc.call('conversations.interrupt', { id: '00000000-0000-4000-8000-000000000000' })).toEqual({ ok: true })
  })

  it('reconnects as the paired phone, and refuses an unknown phone or a computer with another key', async () => {
    const phone = keyPairFromPrivate(random(32))
    const { connection, computerKey } = await pair(phone)
    connection.close()
    const urls = computerUrls(['127.0.0.1'], port, [])
    const again = await connectMobile({ urls, mode: 'connect', staticKey: phone, computerKey, hello: HELLO, random, socket: nodeSocket })
    open.push(again)
    expect(again.welcome.deviceId).toBe(connection.welcome.deviceId)
    await expect(connectMobile({ urls, mode: 'connect', staticKey: keyPairFromPrivate(random(32)), computerKey, hello: HELLO, random, socket: nodeSocket }))
      .rejects.toMatchObject({ reason: 'rejected' })
    await expect(connectMobile({ urls, mode: 'connect', staticKey: phone, computerKey: keyPairFromPrivate(random(32)).publicKey, hello: HELLO, random, socket: nodeSocket }))
      .rejects.toMatchObject({ reason: 'wrong-computer' })
  })

  it('fails a pairing with the wrong secret, is told when refused, and closes when revoked', async () => {
    const pairing = await mobile.beginPairing()
    const code = decodePairingCode(pairing.uri)!
    await expect(connectMobile({
      urls: [`ws://127.0.0.1:${port}/`], mode: 'pair', staticKey: keyPairFromPrivate(random(32)), computerKey: base64Url.decode(code.key),
      pairingId: code.pairing, psk: random(32), hello: HELLO, random, socket: nodeSocket
    })).rejects.toBeInstanceOf(MobileConnectError)
    await expect(pair(keyPairFromPrivate(random(32)), null)).rejects.toMatchObject({ reason: 'rejected' })
    const { connection } = await pair(keyPairFromPrivate(random(32)))
    mobile.revoke(connection.welcome.deviceId)
    expect(await connection.closed).toBe('revoked')
  })
})
