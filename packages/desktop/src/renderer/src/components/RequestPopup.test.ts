import { createElement } from 'react'
import type { StateCreator } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Squad, SquadRun, Task, type Conversation } from '@antumi/protocol'
import type { PopupGeometry } from '../desktop-bridge'
import { usePreferences } from '../preferences'
import { useWindow } from '../window-store'
import { setLocale } from '../i18n'
import { RequestPopup, followRequestPopup } from './RequestPopup'
import { testCore, renderToStaticMarkup } from '../test-host'
import { hostKeys, removeHost } from '../hosts'
import { BOX, byId, chat, connected, HERE } from '../test-two-hosts'

const bridge = vi.hoisted(() => ({
  wanted: (_wanted: boolean) => {},
  geometry: (_geometry: PopupGeometry) => {}
}))

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})

vi.mock('zustand', async (load) => {
  const zustand = await load<typeof import('zustand')>()
  return {
    ...zustand,
    create: <T>() => (initializer: StateCreator<T>) => {
      const store = zustand.create(initializer)
      return Object.assign((selector?: (state: T) => unknown) => (selector ? selector(store.getState()) : store.getState()), store)
    }
  }
})

vi.mock('../desktop-bridge', () => ({
  layoutRequestPopup: vi.fn(),
  onRequestPopupAttention: () => () => {},
  onRequestPopupGeometry: (listener: (geometry: PopupGeometry) => void) => {
    bridge.geometry = listener
    return () => {}
  },
  onRequestPopupWanted: (listener: (wanted: boolean) => void) => {
    bridge.wanted = listener
    return () => {}
  },
  openFromRequestPopup: vi.fn(),
  setRequestPopupComposing: vi.fn(),
  setRequestPopupInteractive: vi.fn()
}))

vi.mock('../chat-watch', () => ({
  useWatchedChatOf: () => []
}))

const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`

beforeEach(() => {
  setLocale('zh-CN')
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  followRequestPopup()
  bridge.wanted(true)
})

describe('RequestPopup squad member queue', () => {
  it('renders squad member requests with task + member title and pager count alongside leader requests', () => {
    const squad = Squad.parse({
      id: uuid(1),
      name: '核心团队',
      leaderId: uuid(2),
      archivedAt: null,
      createdAt: 0,
      updatedAt: 0,
      members: [
        { id: uuid(2), name: '队长', agent: 'claude', capability: 'readOnly' },
        { id: uuid(3), name: '后端开发', agent: 'codex', capability: 'develop' }
      ]
    })
    const leaderId = uuid(10)
    const memberId = uuid(11)
    const runId = uuid(20)
    const squadTask = Task.parse({
      id: 'task-1', title: '修复支付回调', details: '', status: 'running', repos: [], dependsOn: [],
      agent: 'claude', squadId: squad.id, conversationId: leaderId, createdAt: 0, updatedAt: 20
    })
    const squadRun = SquadRun.parse({
      id: runId, taskId: squadTask.id, squad, leaderConversationId: leaderId, state: 'running',
      permissionMode: 'ask', allowBypass: false, summary: null, createdAt: 0, updatedAt: 0,
      works: [{ id: uuid(30), memberId: uuid(3), conversationId: memberId, instruction: '修改回调校验', capability: 'develop', state: 'awaiting', result: null, error: null, delivered: false, createdAt: 0, updatedAt: 0 }]
    })
    const member: Conversation = {
      id: memberId, title: '你是团队成员「后端开发」', titleLocked: false, agent: 'codex',
      workspacePath: '/w', projectPaths: [], managedWorkspace: true, sessionId: 's-member',
      createdAt: 0, updatedAt: 10, squadRunId: runId,
      chat: { turn: 'awaiting', request: { requestId: 'req-m', kind: 'approval', tool: 'Bash', title: 'pnpm test', decisions: ['allow', 'deny'], open: 1 } }
    }
    const leader: Conversation = {
      id: leaderId, title: '修复支付回调', titleLocked: false, agent: 'claude',
      workspacePath: '/w', projectPaths: [], managedWorkspace: true, sessionId: 's-leader',
      createdAt: 0, updatedAt: 20, taskId: squadTask.id,
      chat: { turn: 'awaiting', request: { requestId: 'req-l', kind: 'question', tool: null, title: '确认发布范围', decisions: [], open: 1 } }
    }

    testCore.setState({
      tasks: { [squadTask.id]: squadTask },
      squadRuns: { [runId]: squadRun },
      conversations: { [memberId]: member, [leaderId]: leader }
    })

    const html = renderToStaticMarkup(createElement(RequestPopup))
    expect(html).toContain('修复支付回调 · 后端开发')
    expect(html).toContain('1 / 2')
    expect(html).toContain('class="request-popup-open"')
  })
})

describe('RequestPopup on several computers', () => {
  it('says which computer asks, where it is not this one', () => {
    const request = { requestId: 'r', kind: 'approval' as const, tool: 'Bash', title: 'rm -r build', decisions: ['allow' as const, 'deny' as const], open: 1 }
    connected(HERE, { conversations: byId(chat(1, 'Here')) })
    connected(BOX, { conversations: byId(chat(2, 'There', { sessionId: 's', chat: { turn: 'awaiting', request } })) })
    expect(renderToStaticMarkup(createElement(RequestPopup))).toContain('<span class="host-mark-name">box</span>')
    connected(HERE, { conversations: byId(chat(1, 'Here', { sessionId: 's', chat: { turn: 'awaiting', request } })) })
    connected(BOX, { conversations: {} })
    expect(renderToStaticMarkup(createElement(RequestPopup))).not.toContain('host-mark')
    for (const host of hostKeys()) if (host !== HERE) removeHost(host)
  })

  it('says whose requests the folded island counts', () => {
    vi.stubGlobal('document', { documentElement: { dataset: {}, style: { setProperty() {} } } })
    bridge.wanted(false)
    usePreferences.setState({ island: 'always' })
    bridge.geometry({ island: true, notch: { width: 180, height: 32 }, maxHeight: 600 })
    const request = { requestId: 'r', kind: 'approval' as const, tool: 'Bash', title: 'rm -r build', decisions: ['allow' as const, 'deny' as const], open: 1 }
    const asks = (n: number) => byId(chat(n, 'Asks', { sessionId: 's', chat: { turn: 'awaiting', request } }))
    const folded = () => renderToStaticMarkup(createElement(RequestPopup))
    connected(HERE, { conversations: {} })
    connected(BOX, { conversations: asks(2) })
    expect(folded()).toMatch(/等你 1<\/span><span class="host-mark"[^>]*title="box"/)
    connected(HERE, { conversations: asks(1) })
    expect(folded()).toMatch(/等你 2<\/span><span class="host-mark" role="img" aria-label="[^"]*box"/)
    connected(BOX, { conversations: {} })
    expect(folded()).toContain('等你 1')
    expect(folded()).not.toContain('host-mark')
    for (const host of hostKeys()) if (host !== HERE) removeHost(host)
  })
})
