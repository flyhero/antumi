import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { MAX_REMOTE_WORK_RETRIES, Peer, RemoteWork, Squad, SquadRun, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { coreOf, hostKeys, registerHost, removeHost } from '../hosts'
import { HostScope } from '../host-scope'
import type { HostKey } from '../../../shared/backend-location'
import { setLocale } from '../i18n'
import { SquadWorkPanel } from './SquadWorkPanel'
const TEST: HostKey = 'local'
const scoped = (el: React.ReactElement) => createElement(HostScope, { host: TEST }, el)

// The panel reads its remote works through an effect and re-renders on state changes, neither of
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
vi.mock('./ChatMarkdown', () => ({ ChatMarkdown: ({ text }: { text: string }) => createElement('p', null, text) }))

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
const squad = Squad.parse({ id: id(5), name: 'Delivery', leaderId: id(1), archivedAt: null, createdAt: 0, updatedAt: 0, members: [
  { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly' }, { id: id(2), name: 'Build', agent: 'codex', capability: 'develop', role: 'implement and test' }
] })
const run = SquadRun.parse({ id: id(6), taskId: 'task', squad, leaderConversationId: id(7), state: 'running', permissionMode: 'ask', allowBypass: false, summary: null, createdAt: 0, updatedAt: 0, works: [
  { id: id(8), memberId: id(2), conversationId: id(9), instruction: 'Implement export', capability: 'develop', state: 'awaiting', result: null, error: null, delivered: false, createdAt: 0, updatedAt: 0 }
] })
const peer = Peer.parse({ id: id(20), name: 'Builder node', target: 'build@builder', autoAccept: false, nodeId: 'node-builder', publicKeyFingerprint: 'fp-builder', direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })
const remoteWork = (overrides: Partial<RemoteWork> = {}): RemoteWork => RemoteWork.parse({
  id: id(30), squadRunId: run.id, memberId: id(2), peerId: peer.id, ref: 'run-6/work-30', state: 'running',
  instruction: 'Implement export on the other computer', capability: 'develop', retryOf: null, attempts: 1,
  result: null, error: null, git: null, delivered: false, createdAt: 0, updatedAt: 0, ...overrides
})

// A fake core: remoteWorks.list answers with what the test set, peers.list with the paired node,
// remoteWorks.* calls are recorded, and a test can push a remoteWorks.changed notification in.
const fake = vi.hoisted(() => ({ works: [] as RemoteWork[], peers: [] as Peer[], calls: [] as Array<{ method: string; params: unknown }>, notify: null as ((work: RemoteWork) => void) | null }))

function connection(features: readonly string[] = ['squads', 'federated-squads']): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string; params: Record<string, unknown> }
    fake.calls.push({ method: request.method, params: request.params })
    if (request.method === 'remoteWorks.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.works }))
    else if (request.method === 'peers.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.peers }))
    else if (request.method === 'remoteWorks.retry') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ...fake.works[0], state: 'queued', attempts: 2, error: null } }))
    else if (request.method === 'remoteWorks.cancel') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ...fake.works[0], state: 'cancelled', delivered: true } }))
    else if (request.method === 'remoteWorks.sendBack') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ...fake.works[0], state: 'running', error: null } }))
    else client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `unknown method ${request.method}` } }))
  })
  fake.notify = (work) => { client.receive(JSON.stringify({ jsonrpc: '2.0', method: 'remoteWorks.changed', params: { work } })) }
  return { ...client, features, close() {}, closed: new Promise(() => {}) }
}

// Render, run the effects the render scheduled, let the load's promise settle, then render again so
// the state the effect set shows.
async function renderSettled(runs: readonly SquadRun[] = [run]): Promise<string> {
  hooks.cursor = 0
  renderToStaticMarkup(scoped(createElement(SquadWorkPanel, { runs, onConversation: () => {} })))
  for (const effect of hooks.pending.splice(0)) effect()
  await new Promise((resolve) => setImmediate(resolve))
  hooks.cursor = 0
  return renderToStaticMarkup(createElement(SquadWorkPanel, { runs, onConversation: () => {} }))
}

beforeEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.()
  hooks.effects.clear()
  hooks.values.clear()
  hooks.pending.length = 0
  hooks.cursor = 0
  fake.works = []
  fake.peers = []
  fake.calls = []
  fake.notify = null
  registerHost(TEST)
  coreOf(TEST).setState({ ...coreOf(TEST).getInitialState(), rpc: connection() }, true)
  setLocale('zh-CN')
})
afterAll(() => setLocale('en'))
afterEach(() => {
  for (const host of hostKeys()) removeHost(host)
})

describe('the run panel on other computers', () => {
  it('lists the works a run dispatched to other computers', async () => {
    fake.works = [remoteWork(), remoteWork({ id: id(31), state: 'delivered', attempts: 2, git: { branch: 'main', head: 'abc1234', commits: 2, changes: 1, error: null } })]
    fake.peers = [peer]
    const html = await renderSettled()
    expect(html).toContain('其他电脑上的工作')
    expect(html).toContain('运行中')
    expect(html).toContain('Implement export on the other computer')
    expect(html).toContain('第 1 / 4 次尝试')
    expect(html).toContain('>停止</button>')
    expect(html).toContain('已交付')
    expect(html).toContain('main 上 2 次提交 · 1 个未提交改动')
    // A delivered work is settled and has not spent its retries, so it offers retry (FR-06).
    expect(html).toContain('>重试</button>')
    const list = fake.calls.filter((call) => call.method === 'remoteWorks.list')
    expect(list).toHaveLength(1)
    expect(list[0]?.params).toMatchObject({ squadRunId: run.id })
  })

  it('shows nothing for a run with no remote works', async () => {
    const html = await renderSettled()
    expect(html).not.toContain('其他电脑上的工作')
  })

  it('hides the remote works on a core without the feature', async () => {
    coreOf(TEST).setState({ rpc: connection(['squads']) })
    fake.works = [remoteWork()]
    const html = await renderSettled()
    expect(html).not.toContain('其他电脑上的工作')
    expect(html).not.toContain('Implement export on the other computer')
  })

  it('offers stop while the work runs, retry once it failed, and send back only for a delivered work', async () => {
    fake.works = [
      remoteWork({ state: 'failed', error: { reason: 'refused', detail: '对方拒绝了这项任务' } }),
      remoteWork({ id: id(31), state: 'failed', attempts: MAX_REMOTE_WORK_RETRIES + 1, error: { reason: 'offline', detail: '节点失联' } }),
      remoteWork({ id: id(32), state: 'delivered', attempts: MAX_REMOTE_WORK_RETRIES + 1, result: '导出完成' })
    ]
    const html = await renderSettled()
    expect(html).toContain('已失败')
    expect(html).toContain('对方拒绝了这项任务')
    expect(html).toContain('>重试</button>')
    // Only the delivered work (result handed to the leader) shows the send-back box (FR-05/HC-03).
    expect(html.match(/说说要改什么，对方会话会带着它继续…/g)).toHaveLength(1)
    expect(html).toContain('已交付')
    expect(html).toContain('重试次数已用尽')
    expect(html).not.toContain('>停止</button>')
    // The settled row offers send back; the exhausted ones do not offer retry.
    expect(html.match(/>重试<\/button>/g)).toHaveLength(1)
  })

  it('names the member and the node the work ran for', async () => {
    fake.works = [remoteWork()]
    fake.peers = [peer]
    const html = await renderSettled()
    expect(html).toContain('Build')
    expect(html).toContain('Builder node')
  })

  it('replaces the work in place when core reports a change', async () => {
    fake.works = [remoteWork()]
    await renderSettled()
    expect(await renderSettled()).toContain('运行中')
    // A later frame from core carries the settled work; the next read shows it.
    fake.notify?.(remoteWork({ state: 'completed', result: '导出完成' }))
    await new Promise((resolve) => setImmediate(resolve))
    const html = await renderSettled()
    expect(html).toContain('已完成')
    expect(html).not.toContain('运行中')
  })

  it('names what git could not read', async () => {
    fake.works = [remoteWork({ state: 'failed', git: { branch: 'main', head: 'abc1234', commits: 0, changes: 0, error: '不是 git 仓库' } })]
    const html = await renderSettled()
    expect(html).toContain('Git 信息读取失败：不是 git 仓库')
  })
})