import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, type Peer, type RpcConnection } from '@antumi/protocol'
import { coreOf, hostKeys, registerHost, removeHost } from '../hosts'
import { HostScope } from '../host-scope'
import type { HostKey } from '../../../shared/backend-location'
const TEST: HostKey = 'local'
const scoped = (el: React.ReactElement) => createElement(HostScope, { host: TEST }, el)
import { setLocale } from '../i18n'
import { pendingPeerRequests } from '../peer-requests'
import { PeerRequestToast } from './PeerRequestToast'

vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
vi.mock('zustand', async (load) => {
  const zustand = await load<typeof import('zustand')>()
  return { ...zustand,
    create: <T>() => (initializer: StateCreator<T>) => {
      const store = zustand.create(initializer)
      return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
    } }
})

function connection(): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string; params: Record<string, unknown> }
    client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }))
  })
  return { ...client, features: ['federated-squads'], close() {}, closed: new Promise(() => {}) }
}

const record = (overrides: Partial<Peer> = {}): Peer => ({
  id: '11111111-1111-4111-8111-111111111111',
  name: '笔记本',
  target: 'bso@192.168.3.118',
  autoAccept: false,
  nodeId: 'node-b',
  publicKeyFingerprint: 'sha256:abc',
  direction: 'inbound',
  status: 'disconnected',
  createdAt: 0,
  revokedAt: null,
  lastContactAt: null,
  bridgePath: null,
  ...overrides
})

beforeEach(() => {
  registerHost(TEST)
  coreOf(TEST).setState({ ...coreOf(TEST).getInitialState(), connection: 'connected', rpc: connection(), peers: [] }, true)
  setLocale('zh-CN')
})
afterEach(() => {
  for (const host of hostKeys()) removeHost(host)
})

describe('pendingPeerRequests', () => {
  it('counts an inbound request that has never been contacted', () => {
    expect(pendingPeerRequests([record()])).toHaveLength(1)
  })

  it('ignores a paired-then-offline record: that is a pairing, not a request', () => {
    expect(pendingPeerRequests([record({ lastContactAt: Date.now() })])).toHaveLength(0)
  })

  it('ignores outbound records, revocations and a missing listing', () => {
    expect(pendingPeerRequests([record({ direction: 'outbound' }), record({ status: 'revoked', revokedAt: 1 })])).toHaveLength(0)
    expect(pendingPeerRequests(null)).toHaveLength(0)
  })
})

describe('PeerRequestToast', () => {
  it('shows nothing while no request waits', () => {
    expect(renderToStaticMarkup(scoped(createElement(PeerRequestToast)))).toBe('')
  })

  it('offers to answer a waiting request in place, or open the nodes settings', () => {
    coreOf(TEST).setState({ peers: [record({ name: '工作室' })] })
    const html = renderToStaticMarkup(scoped(createElement(PeerRequestToast)))
    expect(html).toContain('「工作室」想与这台电脑配对')
    expect(html).toContain('接受')
    expect(html).toContain('拒绝')
    expect(html).toContain('去设置')
  })

  it('keeps each unanswered request to its own card', () => {
    coreOf(TEST).setState({ peers: [record(), record({ id: '22222222-2222-4222-8222-222222222222', name: '台式机' })] })
    const html = renderToStaticMarkup(scoped(createElement(PeerRequestToast)))
    expect(html).toContain('「笔记本」想与这台电脑配对')
    expect(html).toContain('「台式机」想与这台电脑配对')
  })

  it('does not show on a core without cross-host nodes', () => {
    coreOf(TEST).setState({ rpc: { ...connection(), features: [] } })
    coreOf(TEST).setState({ peers: [record()] })
    expect(renderToStaticMarkup(scoped(createElement(PeerRequestToast)))).toBe('')
  })
})
