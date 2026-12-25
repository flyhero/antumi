import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { Peer, SyncedTeam, SyncedTeamCopy, Squad, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { coreOf, hostKeys, registerHost, removeHost } from '../hosts'
import { HostScope } from '../host-scope'
import type { HostKey } from '../../../shared/backend-location'
import { setLocale } from '../i18n'
import { MemberEditor, SquadCard, SyncedMemberDetail, SyncedSquadCard, SyncedSquadOverview } from './Squads'
const TEST: HostKey = 'local'
const scoped = (el: ReactElement) => createElement(HostScope, { host: TEST }, el)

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
const fake = vi.hoisted(() => ({ copies: [] as SyncedTeamCopy[], peers: [] as Peer[], permissions: [] as Array<{ memberId: string; peerId: string | null; agentId: string | null; allowRemoteEdit: boolean; updatedAt: number }>, projects: [] as string[], projectsFail: false, calls: [] as Array<{ method: string; params: unknown }>, notify: null as ((change: { copy: SyncedTeamCopy } | { removed: string }) => void) | null }))

function connection(features: readonly string[] = ['squads', 'federated-squads']): RpcConnection {
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame) as { id: number; method: string; params: Record<string, unknown> }
    fake.calls.push({ method: request.method, params: request.params })
    if (request.method === 'teamSync.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.copies }))
    else if (request.method === 'teamSync.permissions') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.permissions }))
    else if (request.method === 'peers.list') client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.peers }))
    else if (request.method === 'peers.projects') client.receive(fake.projectsFail
      ? JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'peer offline' } })
      : JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fake.projects }))
    else client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `unknown method ${request.method}` } }))
  })
  fake.notify = (change) => { client.receive(JSON.stringify({ jsonrpc: '2.0', method: 'teamSync.changed', params: change })) }
  return { ...client, features, close() {}, closed: new Promise(() => {}) }
}

// Render, run the effects the render scheduled, let the load's promise settle, then render again so
// the state the effect set shows.
async function renderSettled(element: ReactElement): Promise<string> {
  hooks.cursor = 0
  renderToStaticMarkup(scoped(element))
  for (const effect of hooks.pending.splice(0)) effect()
  await new Promise((resolve) => setImmediate(resolve))
  hooks.cursor = 0
  return renderToStaticMarkup(scoped(element))
}

const renderCard = (team: Squad = squad) => renderSettled(createElement(SquadCard, { squad: team }))

beforeEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.()
  hooks.effects.clear()
  hooks.values.clear()
  hooks.pending.length = 0
  hooks.cursor = 0
  fake.copies = []
  fake.peers = []
  fake.permissions = []
  fake.projects = []
  fake.projectsFail = false
  fake.calls = []
  fake.notify = null
  registerHost(TEST)
  coreOf(TEST).setState({ ...coreOf(TEST).getInitialState(), rpc: connection() }, true)
  setLocale('zh-CN')
})
afterEach(() => {
  for (const host of hostKeys()) removeHost(host)
})

describe('the team card on other computers (FR-09)', () => {
  it('marks a team this node holds a synced copy of', async () => {
    fake.copies = [copy()]
    const html = await renderCard()
    expect(html).toContain('跨机团队')
    expect(html).toContain('第 2 版')
  })

  it('marks a team that keeps a member on another computer even without a copy of its own', async () => {
    const team = Squad.parse({ ...squad, members: squad.members.map((member) => member.id === id(3) ? { ...member, nodeId: id(4) } : member) })
    const html = await renderCard(team)
    expect(html).toContain('跨机团队')
    expect(html).not.toContain('第 2 版')
  })

  it('leaves an ordinary team unmarked', async () => {
    const html = await renderCard()
    expect(html).not.toContain('跨机团队')
  })

  it('marks nothing on a core without the federated-squads feature', async () => {
    coreOf(TEST).setState({ rpc: connection(['squads']) })
    fake.copies = [copy()]
    const html = await renderCard()
    expect(html).not.toContain('跨机团队')
    expect(fake.calls.filter((call) => call.method === 'teamSync.list')).toHaveLength(0)
  })

  it('replaces the card when core reports a newer copy', async () => {
    fake.copies = [copy()]
    await renderCard()
    expect(await renderCard()).toContain('第 2 版')
    // A later frame from core carries the newer version; the next read shows it.
    fake.notify?.({ copy: copy({ acceptedVersion: 3 }) })
    await new Promise((resolve) => setImmediate(resolve))
    expect(await renderCard()).toContain('第 3 版')
  })

  it('drops the cross-host mark when core reports a synced copy was removed (MC-04)', async () => {
    fake.copies = [copy()]
    expect(await renderCard()).toContain('跨机团队')
    fake.notify?.({ removed: id(1) })
    await new Promise((resolve) => setImmediate(resolve))
    expect(await renderCard()).not.toContain('跨机团队')
  })
})

const peer = (n: number, name: string): Peer => Peer.parse({
  id: id(n), name, target: 'node-host', autoAccept: false, nodeId: id(n),
  publicKeyFingerprint: null, direction: 'outbound', status: 'paired',
  createdAt: 0, revokedAt: null, lastContactAt: 0, bridgePath: null
})

const syncedCopy = (overrides: Partial<SyncedTeamCopy> = {}): SyncedTeamCopy => SyncedTeamCopy.parse({
  team: SyncedTeam.parse({
    id: id(6), name: 'Remote Delivery', description: 'Ship from origin', instructions: 'Review first',
    members: [
      { id: id(2), name: 'Lead', agent: 'claude', model: 'claude-sonnet-4-5', effort: 'high', role: 'coordinate', capability: 'readOnly', nodeId: null, allowRemoteEdit: true, coordinator: true },
      { id: id(3), name: 'Build', agent: 'codex', model: 'gpt-5', effort: 'high', role: 'implement', capability: 'develop', permissionMode: 'acceptEdits', nodeId: id(4), allowRemoteEdit: false, coordinator: false }
    ],
    leaderId: id(2), originPeerId: id(5), version: 3, syncedAt: 0
  }),
  acceptedVersion: 3, receivedAt: 0, ...overrides
})

const peers = [peer(5, 'Origin Node'), peer(4, 'Builder Node')]

describe('the read-only copy of a team from another node (FR-09)', () => {
  it('shows a read-only card with the origin node and version', async () => {
    fake.peers = peers
    const html = await renderSettled(createElement(SyncedSquadCard, { copy: syncedCopy(), onOpen() {} }))
    expect(html).toContain('Remote Delivery')
    expect(html).toContain('只读副本')
    expect(html).toContain('第 3 版')
    expect(html).toContain('来源节点 · Origin Node')
  })

  it('opens the synced team with member config, coordination mode and managing node, without edit actions', async () => {
    const html = await renderSettled(createElement(SyncedSquadOverview, { copy: syncedCopy(), peers, onBack() {} }))
    expect(html).toContain('此团队由节点「Origin Node」管理')
    expect(html).toContain('只读副本')
    expect(html).toContain('Lead')
    expect(html).toContain('Build')
    expect(html).toContain('协调方式')
    expect(html).toContain('仅协调')
    expect(html).toContain('claude-sonnet-4-5')
    expect(html).toContain('coordinate')
    expect(html).toContain('由节点「Origin Node」管理')
    expect(html).toContain('Review first')
    expect(html).not.toContain('配置团队「')
    expect(html).not.toContain('归档团队')
    expect(html).not.toContain('新建团队')
  })

  it('names the managing node and remote-edit state on a remote member', async () => {
    const copy = syncedCopy()
    const member = copy.team.members[1]!
    const html = await renderSettled(createElement(SyncedMemberDetail, { member, leader: false, peers, originName: 'Origin Node' }))
    expect(html).toContain('由节点「Builder Node」管理')
    expect(html).toContain('可承接委派')
    expect(html).toContain('gpt-5')
    expect(html).toContain('implement')
    expect(html).toContain('只读副本')
    expect(html).not.toContain('发起方可远程修改配置')
  })

  it('shows members that can take delegated work when coordination mode is off', async () => {
    const copy = syncedCopy()
    const team = SyncedTeam.parse({ ...copy.team, members: copy.team.members.map((member) => ({ ...member, coordinator: false })) })
    const html = await renderSettled(createElement(SyncedSquadOverview, { copy: { ...copy, team }, peers, onBack() {} }))
    expect(html).toContain('可承接委派')
    expect(html).not.toContain('仅协调')
  })
})

describe('the team editor with a remote-edit switch (FR-09)', () => {
  it('makes the agent config read-only and names the managing node when remote edits are off', async () => {
    fake.peers = peers
    fake.permissions = [{ memberId: id(3), peerId: id(4), agentId: null, allowRemoteEdit: false, updatedAt: 0 }]
    const member = {
      id: id(3), name: 'Build', agent: 'codex' as const, model: 'gpt-5', effort: 'high',
      role: 'implement', capability: 'develop' as const, permissionMode: 'acceptEdits' as const,
      nodeId: id(4), repoPath: null
    }
    const html = await renderSettled(createElement(MemberEditor, {
      member, leader: false, agents: ['codex'], disabled: false,
      onChange() {}, onLead() {}, onRemove() {}, peers
    }))
    expect(html).toContain('该智能体配置由 Builder Node 管理，请到节点 Builder Node 修改。')
    expect(html).toContain('disabled=""')
    // The switch itself stays usable so the initiator can turn remote edits back on.
    expect(html).not.toContain('<input type="checkbox" disabled=""')
  })
})

describe('the team editor remote repository picker (FR-03/HC-02)', () => {
  const member = (repoPath: string | null = null) => ({
    id: id(3), name: 'Build', agent: 'codex' as const, model: 'gpt-5', effort: 'high',
    role: 'implement', capability: 'develop' as const, permissionMode: 'acceptEdits' as const,
    nodeId: id(4), repoPath, repoUrl: null as string | null, repoDir: null as string | null
  })
  const editor = (m: ReturnType<typeof member>) => createElement(MemberEditor, {
    member: m, leader: false, agents: ['codex'], disabled: false,
    onChange() {}, onLead() {}, onRemove() {}, peers
  })

  it('reads the node project list and offers selecting or entering a path', async () => {
    fake.projects = ['D:\\Work\\App', 'D:\\Work\\Lib']
    const html = await renderSettled(editor(member()))
    expect(fake.calls.some((call) => call.method === 'peers.projects')).toBe(true)
    expect(html).toContain('远端仓库')
    expect(html).not.toContain('正在读取远端节点的项目')
    expect(html).not.toContain('远端节点未声明可承接的项目')
  })

  it('keeps a manually specified path visible even when it is outside the node list', async () => {
    fake.projects = ['D:\\Work\\App']
    const html = await renderSettled(editor(member('D:\\Mods\\AI\\AI_exe')))
    expect(html).toContain('D:\\Mods\\AI\\AI_exe')
    expect(html).toContain('从列表选择')
  })

  it('explains when the remote node declared no projects', async () => {
    fake.projects = []
    const html = await renderSettled(editor(member()))
    expect(html).toContain('远端节点未声明可承接的项目')
  })

  it('shows a loading state instead of auto-inference while the node project list is being read', async () => {
    fake.projectsFail = true
    const html = await renderSettled(editor(member()))
    expect(html).toContain('正在读取远端节点的项目')
    expect(html).not.toContain('自动推断（仅远端只声明一个项目时）')
  })

  it('offers Git URL plus repo name so the executor derives and clones under its work root', async () => {
    fake.projects = []
    const html = await renderSettled(editor({ ...member(), repoUrl: 'git@host:org/repo.git', repoDir: 'team/repo' }))
    expect(html).toContain('从 Git 仓库自动准备')
    expect(html).toContain('value="git@host:org/repo.git"')
    expect(html).toContain('value="team/repo"')
    expect(html).toContain('让对端准备')
    expect(html).toContain('你无需填写对端绝对路径')
  })
})