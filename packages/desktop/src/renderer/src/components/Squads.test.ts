import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { SyncedTeam, SyncedTeamCopy, Squad, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { useCore } from '../core-store'
import { setLocale } from '../i18n'
import { SquadCard } from './Squads'

// The card reads its synced team copies through an effect and re-renders on state changes, neither
// of which happens in a static render. This mirrors SquadWorkPanel.test.ts: a hand-rolled hook
// store whose effects run after each render, so a render shows what the core answered and a state
// change shows on the next render.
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

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
const squad = Squad.parse({ id: id(1), name: 'Delivery', leaderId: id(2), archivedAt: null, createdAt: 0, updatedAt: 0, members: [
  { id: id(2), name: 'Lead', agent: 'claude', capability: 'readOnly' },
  { id: id(3), name: 'Build', agent: 'codex', capability: 'develop', role: 'implement and test' }
] })
const copy = (overrides: Partial<SyncedTeamCopy> = {}): SyncedTeamCopy => SyncedTeamCopy.parse({
  team: SyncedTeam.parse({ id: squad.id, name: squad.name, description: '', instructions: '', members: [
    { id: id(2), name: 'Lead', agent: 'claude', model: null, effort: null, role: '', capability: 'readOnly', nodeId: null },
    { id: id(3), name: 'Build', agent: 'codex', model: null, effort: null, role: '', capability: 'develop', nodeId: id(4) }
  ], leaderId: id(2), originPeerId: id(5), version: 2, syncedAt: 0 }),
  acceptedVersion: 2,
  receivedAt: 0,
  ...overrides
})

// A fake core: teamSync.list answers with what the test set, teamSync.list calls are recorded, and a
// test can push a teamSync.changed notification in.
const fake = vi.hoisted(() => ({ copies: [] as SyncedTeamCopy[], calls: [] as Array<{ method: string; params: unknown }>, notify: null as ((change: { copy: SyncedTeamCopy } | { removed: string }) => void) | null }))

function connection(features: readonly string[] = ['squads', 'federated-squads']): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string; params: Record<string, unknown> }
    fake.calls.push({ method: request.method, params: request.params })
    if (request.method === 'teamSync.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.copies }))
    else client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `unknown method ${request.method}` } }))
  })
  fake.notify = (change) => { client.receive(JSON.stringify({ jsonrpc: '2.0', method: 'teamSync.changed', params: change })) }
  return { ...client, features, close() {}, closed: new Promise(() => {}) }
}

// Render, run the effects the render scheduled, let the load's promise settle, then render again so
// the state the effect set shows.
async function renderSettled(team: Squad = squad): Promise<string> {
  hooks.cursor = 0
  renderToStaticMarkup(createElement(SquadCard, { squad: team }))
  for (const effect of hooks.pending.splice(0)) effect()
  await new Promise((resolve) => setImmediate(resolve))
  hooks.cursor = 0
  return renderToStaticMarkup(createElement(SquadCard, { squad: team }))
}

beforeEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.()
  hooks.effects.clear()
  hooks.values.clear()
  hooks.pending.length = 0
  hooks.cursor = 0
  fake.copies = []
  fake.calls = []
  fake.notify = null
  useCore.setState({ ...useCore.getInitialState(), rpc: connection() }, true)
  setLocale('zh-CN')
})

describe('the team card on other computers (FR-09)', () => {
  it('marks a team this node holds a synced copy of', async () => {
    fake.copies = [copy()]
    const html = await renderSettled()
    expect(html).toContain('跨机团队')
    expect(html).toContain('第 2 版')
  })

  it('marks a team that keeps a member on another computer even without a copy of its own', async () => {
    const team = Squad.parse({ ...squad, members: squad.members.map((member) => member.id === id(3) ? { ...member, nodeId: id(4) } : member) })
    const html = await renderSettled(team)
    expect(html).toContain('跨机团队')
    expect(html).not.toContain('第 2 版')
  })

  it('leaves an ordinary team unmarked', async () => {
    const html = await renderSettled()
    expect(html).not.toContain('跨机团队')
  })

  it('marks nothing on a core without the federated-squads feature', async () => {
    useCore.setState({ rpc: connection(['squads']) })
    fake.copies = [copy()]
    const html = await renderSettled()
    expect(html).not.toContain('跨机团队')
    expect(fake.calls.filter((call) => call.method === 'teamSync.list')).toHaveLength(0)
  })

  it('replaces the card when core reports a newer copy', async () => {
    fake.copies = [copy()]
    await renderSettled()
    expect(await renderSettled()).toContain('第 2 版')
    // A later frame from core carries the newer version; the next read shows it.
    fake.notify?.({ copy: copy({ acceptedVersion: 3 }) })
    await new Promise((resolve) => setImmediate(resolve))
    expect(await renderSettled()).toContain('第 3 版')
  })

  it('drops the cross-host mark when core reports a synced copy was removed (MC-04)', async () => {
    fake.copies = [copy()]
    expect(await renderSettled()).toContain('跨机团队')
    fake.notify?.({ removed: id(1) })
    await new Promise((resolve) => setImmediate(resolve))
    expect(await renderSettled()).not.toContain('跨机团队')
  })
})