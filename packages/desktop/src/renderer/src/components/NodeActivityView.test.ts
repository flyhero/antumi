import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, type Peer, type RemoteWork, type RemoteWorkSettings, type RemoteWorkWait, type RpcConnection } from '@antumi/protocol'
import { coreOf, hostKeys, registerHost, removeHost } from '../hosts'
import { HostScope } from '../host-scope'
import type { HostKey } from '../../../shared/backend-location'
const TEST: HostKey = 'local'
const scoped = (el: React.ReactElement) => createElement(HostScope, { host: TEST }, el)
import { useWindow } from '../window-store'
import { setLocale } from '../i18n'
import { NodeActivityView } from './NodeActivityView'

// The page reads its nodes and teams through an effect and re-renders on state changes, neither of
// which happens in a static render. This mirrors PeerSettings.test.ts: a hand-rolled hook store
// whose effects run after each render, so a render shows what the core answered and a state change
// shows on the next render.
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
// The result card's markdown is not what this page is about; the component pulls in the whole chat
// markdown chain, which a static render cannot walk.
vi.mock('./ChatMarkdown', () => ({ ChatMarkdown: ({ text }: { text: string }) => createElement('div', null, text) }))

// A fake core: peers.list, squads.list and remoteWorks.list answer with what the test set, and the
// node-activity methods are recorded so a test can see what the page called.
const fake = vi.hoisted(() => ({
  peers: [] as Peer[],
  squads: [] as Array<{ id: string; name: string }>,
  runs: [] as unknown[],
  works: [] as RemoteWork[],
  waits: [] as RemoteWorkWait[],
  settings: { waitMode: 'wait', approvalWaitTimeoutMs: 1_800_000, queueTimeoutMs: 300_000, unreachableToleranceMs: 86_400_000 } as RemoteWorkSettings,
  calls: [] as Array<{ method: string; params: unknown }>
}))

function connection(): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string; params: Record<string, unknown> }
    fake.calls.push({ method: request.method, params: request.params })
    if (request.method === 'peers.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.peers }))
    else if (request.method === 'squads.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.squads.map((squad) => ({
      id: squad.id, name: squad.name, description: '', instructions: '', archivedAt: null, createdAt: 0, updatedAt: 0,
      leaderId: '11111111-1111-4111-8111-111111111111',
      members: [
        { id: '11111111-1111-4111-8111-111111111111', name: '队长', agent: 'claude', capability: 'readOnly' },
        { id: '44444444-4444-4444-8444-444444444444', name: '构建成员', agent: 'claude', capability: 'develop' }
      ]
    })) }))
    else if (request.method === 'squads.activeRuns') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.squads.map((squad) => ({
      id: squad.id, taskId: 'task-1', state: 'running', leaderConversationId: null, permissionMode: 'ask', allowBypass: false,
      summary: null, works: [], createdAt: 0, updatedAt: 0,
      squad: {
        id: squad.id, name: squad.name, description: '', instructions: '', archivedAt: null, createdAt: 0, updatedAt: 0,
        leaderId: '11111111-1111-4111-8111-111111111111',
        members: [
          { id: '11111111-1111-4111-8111-111111111111', name: '队长', agent: 'claude', capability: 'readOnly' },
          { id: '44444444-4444-4444-8444-444444444444', name: '构建成员', agent: 'claude', capability: 'develop' }
        ]
      }
    })) }))
    else if (request.method === 'squads.runs') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.runs }))
    else if (request.method === 'remoteWorks.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.works }))
    else if (request.method === 'remoteWaits.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.waits }))
    else if (request.method === 'remoteWaits.seen') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.waits[0] ?? null }))
    else if (request.method === 'remoteSettings.get') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.settings }))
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
  status: 'paired',
  createdAt: 0,
  revokedAt: null,
  lastContactAt: null,
  bridgePath: null,
  ...overrides
})

const work = (overrides: Partial<RemoteWork> = {}): RemoteWork => ({
  id: '22222222-2222-4222-8222-222222222222',
  squadRunId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
  peerId: '11111111-1111-4111-8111-111111111111',
  ref: 'squad:run:member:1',
  state: 'running',
  instruction: 'Fix the login flow',
  capability: 'develop',
  retryOf: null,
  attempts: 1,
  result: null,
  error: null,
  git: null,
  delivered: false,
  createdAt: 0,
  updatedAt: 0,
  ...overrides
})

// Render, run the effects the render scheduled, let the load's promise settle, then render again so
// the state the effect set shows.
async function renderSettled(): Promise<string> {
  hooks.cursor = 0
  renderToStaticMarkup(scoped(createElement(NodeActivityView)))
  for (const effect of hooks.pending.splice(0)) effect()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  hooks.cursor = 0
  const html = renderToStaticMarkup(scoped(createElement(NodeActivityView)))
  // Cards rendered from the loaded waits schedule their own effects (marking the card seen).
  for (const effect of hooks.pending.splice(0)) effect()
  await new Promise((resolve) => setImmediate(resolve))
  return html
}

beforeEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.()
  hooks.effects.clear()
  hooks.values.clear()
  hooks.pending.length = 0
  hooks.cursor = 0
  fake.peers = [peer()]
  fake.squads = [{ id: '33333333-3333-4333-8333-333333333333', name: '交付团队' }]
  fake.runs = []
  fake.works = []
  fake.waits = []
  fake.calls = []
  registerHost(TEST)
  useWindow.setState({ nodeActivityOpen: true })
afterEach(() => {
  for (const host of hostKeys()) removeHost(host)
})
  coreOf(TEST).setState({
    ...coreOf(TEST).getInitialState(),
    connection: 'connected',
    rpc: connection(),
    nodeActivityWorks: [],
    nodeActivityAudit: [],
    nodeActivityPeerId: null,
    nodeActivityKind: null
  }, true)
  setLocale('zh-CN')
})

describe('the node-activity page', () => {
  it('says there is no cross-host work yet and offers the filters', async () => {
    const html = await renderSettled()
    expect(html).toContain('节点活动')
    expect(html).toContain('还没有跨机工作')
    expect(html).toContain('全部节点')
    expect(html).toContain('全部类别')
  })

  it('lists a running work with the executor\'s refuse and stop buttons', async () => {
    coreOf(TEST).setState({ nodeActivityWorks: [work()] })
    const html = await renderSettled()
    expect(html).toContain('开发机')
    expect(html).toContain('拒绝本次派活')
    expect(html).toContain('停止本机会话')
    // The work's state shows, not its buttons: the leader's panel owns cancel and retry.
    expect(html).toContain('运行中')
  })

  it('shows a settled work\'s result card read-only, with the git facts (FR-11)', async () => {
    coreOf(TEST).setState({ nodeActivityWorks: [work({
      state: 'completed',
      result: 'The login flow is fixed.',
      git: { branch: 'antumi/fix-login', head: 'abc123', commits: 2, changes: 0, error: null },
      updatedAt: Date.now()
    })] })
    const html = await renderSettled()
    expect(html).toContain('其他电脑回传的结果')
    expect(html).toContain('已完成')
    // The result text and git facts ride; no accept or send-back button ever appears (FR-11).
    expect(html).toContain('The login flow is fixed.')
    expect(html).toContain('antumi/fix-login')
    // The result card names the originating team and member from the run snapshot (FR-11).
    expect(useWindow.getState().error).toBeNull()
    expect(html).toContain('交付团队')
    expect(html).toContain('构建成员')
    expect(html).not.toContain('打回')
    expect(html).not.toContain('验收')
  })

  it('names the originating team of a historical result whose run is no longer active (FR-11)', async () => {
    const historicalRunId = '66666666-6666-4666-8666-666666666666'
    fake.runs = [{
      id: historicalRunId, taskId: 'task-1', state: 'cancelled', leaderConversationId: null,
      permissionMode: 'ask', allowBypass: false, summary: null, works: [], createdAt: 0, updatedAt: 0,
      squad: {
        id: '33333333-3333-4333-8333-333333333333', name: '历史交付团队', description: '', instructions: '',
        archivedAt: null, createdAt: 0, updatedAt: 0,
        leaderId: '11111111-1111-4111-8111-111111111111',
        members: [
          { id: '11111111-1111-4111-8111-111111111111', name: '队长', agent: 'claude', capability: 'readOnly' },
          { id: '44444444-4444-4444-8444-444444444444', name: '构建成员', agent: 'claude', capability: 'develop' }
        ]
      }
    }]
    coreOf(TEST).setState({ nodeActivityWorks: [work({ squadRunId: historicalRunId, state: 'completed', result: 'Done', updatedAt: Date.now() })] })
    const html = await renderSettled()
    expect(useWindow.getState().error).toBeNull()
    expect(html).toContain('历史交付团队')
    expect(html).toContain('构建成员')
    expect(html).not.toContain('未知团队')
  })

  it('hides result cards from a peer whose trust was revoked (FR-11)', async () => {
    fake.peers = [peer({ status: 'revoked', revokedAt: Date.now() })]
    coreOf(TEST).setState({ nodeActivityWorks: [work({ state: 'completed', result: 'Done', updatedAt: Date.now() })] })
    const html = await renderSettled()
    expect(html).not.toContain('其他电脑回传的结果')
    expect(html).not.toContain('Done')
  })

  it('lists the trail with the connection\'s alarms marked (FR-10)', async () => {
    coreOf(TEST).setState({ nodeActivityAudit: [
      { id: '55555555-5555-4555-8555-555555555555', at: Date.now(), kind: 'peer_pair_created', peerId: '11111111-1111-4111-8111-111111111111', data: {} },
      { id: '66666666-6666-4666-8666-666666666666', at: Date.now(), kind: 'rate_limited', peerId: '11111111-1111-4111-8111-111111111111', data: {} }
    ] })
    const html = await renderSettled()
    expect(html).toContain('留痕')
    expect(html).toContain('配对创建')
    expect(html).toContain('触发限流')
    expect(html).toContain('data-alert')
  })

  it('narrows the works and the trail by the node filter', async () => {
    coreOf(TEST).setState({
      nodeActivityPeerId: '77777777-7777-4777-8777-777777777777',
      nodeActivityWorks: [work()],
      nodeActivityAudit: [{ id: '55555555-5555-4555-8555-555555555555', at: Date.now(), kind: 'peer_pair_created', peerId: '11111111-1111-4111-8111-111111111111', data: {} }]
    })
    const html = await renderSettled()
    // Neither the work (to another node) nor the trail (to this node) shows. The kind filter's own
    // options still list every kind, so the trail's own entry is checked by its row, not its label.
    expect(html).not.toContain('拒绝本次派活')
    expect(html).not.toContain('node-activity-trail-event')
  })

  it('lets the remote owner approve an approval, but never forward it (FR-04)', async () => {
    coreOf(TEST).setState({ nodeActivityWorks: [work({ state: 'awaiting' })] })
    fake.waits = [{
      id: '77777777-7777-4777-8777-777777777777', workId: work().id, kind: 'approval', mode: 'wait',
      state: 'waiting', side: 'executor', startedAt: 0, requestedAt: 0, seenAt: null, endedAt: null, autoConfirmedAt: null,
      requestId: 'ask-1', title: 'Run npm test', detail: 'npm test'
    }]
    const html = await renderSettled()
    expect(html).toContain('审批与提问')
    expect(html).toContain('Run npm test')
    expect(html).toContain('批准')
    expect(html).toContain('拒绝')
    expect(html).not.toContain('转交发起方')
    expect(fake.calls.map((call) => call.method)).toContain('remoteWaits.seen')
    expect(useWindow.getState().error).toBeNull()
  })

  it('lets the remote owner answer or forward a question (FR-04)', async () => {
    coreOf(TEST).setState({ nodeActivityWorks: [work({ state: 'awaiting' })] })
    fake.waits = [{
      id: '77777777-7777-4777-8777-777777777777', workId: work().id, kind: 'question', mode: 'wait',
      state: 'waiting', side: 'executor', startedAt: 0, requestedAt: 0, seenAt: 1, endedAt: null, autoConfirmedAt: null,
      requestId: 'ask-2', title: 'Which branch?', detail: 'Which branch should I base this on?'
    }]
    const html = await renderSettled()
    expect(html).toContain('Which branch should I base this on?')
    expect(html).toContain('转交发起方')
  })

  it('shows a question forwarded to the initiator with an answer box and no approval button (FR-04)', async () => {
    coreOf(TEST).setState({ nodeActivityWorks: [work({ state: 'awaiting' })] })
    fake.waits = [{
      id: '77777777-7777-4777-8777-777777777777', workId: work().id, kind: 'question', mode: 'wait',
      state: 'waiting', side: 'initiator', startedAt: 0, requestedAt: 0, seenAt: 1, endedAt: null, autoConfirmedAt: null,
      requestId: 'ask-2', title: 'Which branch?', detail: 'Which branch should I base this on?', forwardedAt: 2
    }]
    const forwarded = await renderSettled()
    expect(forwarded).toContain('已转交发起方，等待回答')
    expect(forwarded).toContain('回答')
    expect(forwarded).not.toContain('批准')
    expect(forwarded).not.toContain('>转交发起方</button>')
  })

  it('offers stop-waiting on an unreachable work and the configurable wait settings (FR-06)', async () => {
    coreOf(TEST).setState({ nodeActivityWorks: [work({ state: 'unreachable' })] })
    const html = await renderSettled()
    expect(html).toContain('停止等待')
    expect(html).not.toContain('拒绝本次派活')
    expect(html).toContain('等待与超时')
    expect(html).toContain('必须等待')
    expect(html).toContain('极限超时自动确认')
    expect(html).toContain('离线排队超时（分钟）')
  })
})