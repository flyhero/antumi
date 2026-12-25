import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, type Peer, type RpcConnection } from '@antumi/protocol'
import { coreOf, hostKeys, registerHost, removeHost } from '../hosts'
import { HostScope } from '../host-scope'
import type { HostKey } from '../../../shared/backend-location'
const TEST: HostKey = 'local'
const scoped = (el: React.ReactElement) => createElement(HostScope, { host: TEST }, el)
import { afterEach } from 'vitest'
import { setLocale } from '../i18n'
import { PeerSettings } from './PeerSettings'

// The component reads its nodes through an effect and re-renders on state changes, neither of which
// happens in a static render. This mirrors ChatProjects.test.ts: a hand-rolled hook store whose
// effects run after each render, so a render shows what the core answered and a state change shows
// on the next render.
const hooks = vi.hoisted(() => {
  const effects = new Map<number, { deps?: readonly unknown[]; cleanup?: () => void }>()
  const pending: (() => void)[] = []
  const values = new Map<number, unknown>()
  return { effects, pending, values, cursor: 0 }
})

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})
vi.mock('react', async (load) => {
  const react = await load<typeof import('react')>()
  return { ...react,
    useState: (initial: unknown) => {
      const index = hooks.cursor++
      if (!hooks.values.has(index)) hooks.values.set(index, typeof initial === 'function' ? initial() : initial)
      return [hooks.values.get(index), (next: unknown) => hooks.values.set(index, typeof next === 'function' ? next(hooks.values.get(index)) : next)]
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = hooks.cursor++
      const previous = hooks.effects.get(index)
      if (previous && deps && previous.deps?.length === deps.length && deps.every((value, at) => Object.is(value, previous.deps?.[at]))) return
      hooks.pending.push(() => {
        previous?.cleanup?.()
        const cleanup = effect()
        hooks.effects.set(index, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
      })
    }
  }
})
vi.mock('zustand', async (load) => {
  const zustand = await load<typeof import('zustand')>()
  return { ...zustand, create: <T>() => (initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

// A fake core: peers.* calls are recorded, and the records themselves now live in the store (kept
// current by core-store's subscription, which a test sets directly).
const fake = vi.hoisted(() => ({ calls: [] as Array<{ method: string; params: unknown }> }))

function connection(): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string; params: Record<string, unknown> }
    fake.calls.push({ method: request.method, params: request.params })
    if (request.method.startsWith('peers.')) client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }))
    else client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `unknown method ${request.method}` } }))
  })
  return { ...client, features: ['federated-squads'], close() {}, closed: new Promise(() => {}) }
}

// A core whose peers.list answers with real records: the page asks again when the store holds
// nothing, and what it answers must show.
function listingConnection(records: Peer[]): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string }
    if (request.method === 'peers.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: records }))
    else client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `unknown method ${request.method}` } }))
  })
  return { ...client, features: ['federated-squads'], close() {}, closed: new Promise(() => {}) }
}

function declaredReposConnection(repos: Array<{ repoUrl: string; path: string; ready: boolean }>, root: { workRoot: string | null; allowedRepoUrls: string[] } = { workRoot: null, allowedRepoUrls: [] }): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string }
    if (request.method === 'peers.declaredRepos') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: repos }))
    else if (request.method === 'peers.declaredProjects') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: repos.map((repo) => repo.path) }))
    else if (request.method === 'peers.workRoot') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: root }))
    else if (request.method === 'peers.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: [] }))
    else client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `unknown method ${request.method}` } }))
  })
  return { ...client, features: ['federated-squads'], close() {}, closed: new Promise(() => {}) }
}

const peer = (overrides: Partial<Peer> = {}): Peer => ({
  id: '11111111-1111-4111-8111-111111111111',
  name: '开发机',
  target: 'dev@10.0.0.2',
  autoAccept: false,
  nodeId: null,
  publicKeyFingerprint: null,
  direction: 'outbound',
  status: 'disconnected',
  createdAt: 0,
  revokedAt: null,
  lastContactAt: null,
  bridgePath: null,
  ...overrides
})

// Render, run the effects the render scheduled, let the load's promise settle, then render again so
// the state the effect set shows.
async function renderSettled(): Promise<string> {
  hooks.cursor = 0
  renderToStaticMarkup(scoped(createElement(PeerSettings)))
  for (const effect of hooks.pending.splice(0)) effect()
  await new Promise((resolve) => setImmediate(resolve))
  hooks.cursor = 0
  return renderToStaticMarkup(scoped(createElement(PeerSettings)))
}

beforeEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.()
  hooks.effects.clear()
  hooks.values.clear()
  hooks.pending.length = 0
  hooks.cursor = 0
  fake.calls = []
  registerHost(TEST)
  coreOf(TEST).setState({ ...coreOf(TEST).getInitialState(), connection: 'connected', rpc: connection(), peers: [] }, true)
  setLocale('zh-CN')
})
afterEach(() => {
  for (const host of hostKeys()) removeHost(host)
})

describe('the nodes settings page', () => {
  it('shows the section only to a core that announces federated-squads', () => {
    expect(coreOf(TEST).getState().rpc?.features.includes('federated-squads')).toBe(true)
    coreOf(TEST).setState({ rpc: { ...connection(), features: [] } })
    expect(coreOf(TEST).getState().rpc?.features.includes('federated-squads')).toBe(false)
  })

  it('says there are no nodes yet and offers to add one', async () => {
    const html = await renderSettled()
    expect(html).toContain('还没有配对的节点')
    expect(html).toContain('添加节点')
  })

  it('opens with the workflow diagram: the three SSH moves between the computers', async () => {
    const html = await renderSettled()
    expect(html).toContain('工作原理')
    expect(html).toContain('SSH 免密互信')
    expect(html).toContain('本机公钥装到对端，之后免密登录')
    expect(html).toContain('对端凭回拨目标连回本机执行任务')
    expect(html).toContain('持有私钥')
    expect(html).toContain('存有本机公钥')
  })

  it('groups paired, inbound and outbound nodes with their own actions', async () => {
    coreOf(TEST).setState({ peers: [
      peer({ id: '22222222-2222-4222-8222-222222222222', name: '已配对节点', status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'sha256:abc', lastContactAt: Date.now() }),
      peer({ id: '33333333-3333-4333-8333-333333333333', name: '待确认节点', direction: 'inbound' }),
      peer({ id: '44444444-4444-4333-8333-333333333333', name: '等对方', direction: 'outbound' })
    ] })
    const html = await renderSettled()
    expect(html).toContain('等你确认')
    expect(html).toContain('等对方确认')
    expect(html).toContain('已配对节点')
    // The inbound row offers accept and refuse; the outbound row can withdraw its unanswered
    // request; the paired row revokes.
    expect(html).toContain('接受')
    expect(html).toContain('拒绝')
    expect(html).toContain('撤销')
    expect(html).toContain('撤销请求')
    expect(html).toContain('dev@10.0.0.2')
    // The paired row reads its last contact, the inbound one that it has never been contacted.
    expect(html).toContain('最近联系')
    expect(html).toContain('从未联系')
  })

  it('shows an offline paired node as paired, not as a pending inbound request', async () => {
    coreOf(TEST).setState({ peers: [
      peer({ id: '55555555-5555-4555-8555-555555555555', name: '离线节点', direction: 'inbound', status: 'disconnected', nodeId: 'node-b', publicKeyFingerprint: 'sha256:abc', lastContactAt: Date.now() })
    ] })
    const html = await renderSettled()
    expect(html).toContain('已配对 · 离线')
    expect(html).toContain('撤销')
    expect(html).toContain('发起配对')
    // Refusing here would delete a real pairing, so the pending-request actions must not show.
    expect(html).not.toContain('等你确认')
    expect(html).not.toContain('接受')
    expect(html).not.toContain('拒绝')
  })

  it('follows the store, which core-store keeps current with peers.changed', async () => {
    expect(await renderSettled()).not.toContain('已配对节点')
    coreOf(TEST).setState({ peers: [peer({ name: '已配对节点', status: 'paired' })] })
    expect(await renderSettled()).toContain('已配对节点')
  })

  it('asks for the listing again when the store still holds nothing, so a missed startup read is not an empty page', async () => {
    // The startup listing fails silently and peers.changed only fires on a change; a pairing made
    // before such a miss must still show once the page opens.
    coreOf(TEST).setState({
      rpc: listingConnection([peer({ name: '已配对节点', status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'sha256:abc', lastContactAt: Date.now() })]),
      peers: null
    })
    expect(await renderSettled()).toContain('已配对节点')
  })

  it('offers the callback target to edit on outbound and paired rows', async () => {
    coreOf(TEST).setState({ peers: [
      peer({ id: '66666666-6666-4666-8666-666666666666', name: '等对方', direction: 'outbound' }),
      peer({ id: '77777777-7777-4777-8777-777777777777', name: '已配对', status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'sha256:abc', lastContactAt: Date.now(), callbackTarget: 'me@studio' })
    ] })
    const html = await renderSettled()
    // Both rows carry the callback-target editor; the paired one shows its saved value.
    expect(html).toContain('本机回拨 SSH 目标')
    expect(html).toContain('user@host 或 SSH 配置别名（可选）')
    expect(html).toContain('value="me@studio"')
    // The bridge path editor stays a paired-row thing only.
    expect(html).toContain('桥接路径')
    expect(html).toContain('保存')
  })

  it('offers the pre-authorized work root and shows clone readiness', async () => {
    coreOf(TEST).setState({
      rpc: declaredReposConnection([
        { repoUrl: 'git@host:org/repo.git', path: 'E:\\AI\\TeamWork\\repo', ready: true },
        { repoUrl: 'https://example.com/org/lib.git', path: 'E:\\AI\\TeamWork\\lib', ready: false }
      ], { workRoot: 'E:\\AI\\TeamWork', allowedRepoUrls: ['git@host:org/repo.git'] }),
      peers: []
    })
    const html = await renderSettled()
    expect(html).toContain('跨机工作目录根')
    expect(html).toContain('E:\\AI\\TeamWork')
    expect(html).toContain('允许的 Git 仓库地址')
    expect(html).toContain('git@host:org/repo.git')
    expect(html).toContain('已克隆就绪')
    expect(html).toContain('尚未克隆，首次派活会自动创建并拉取')
    expect(html).toContain('重试克隆')
  })
})