import { Conversation, Task } from '@antumi/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { BackendLocation } from '../shared/backend-location'
import { WatchedNotificationBridge, retryDelay, watchedNotice, watchedTaskNotice } from './watched-notifications'

const text = (_en: string, zh: string) => zh
const id = '11111111-1111-4111-8111-111111111111'
const request = { requestId: 'r1', kind: 'approval' as const, tool: 'Bash', title: 'pnpm test', decisions: ['allow' as const, 'deny' as const], open: 1 }
const idleQuestion = { ...request, requestId: 'r2', kind: 'question' as const, tool: null, decisions: [], async: true }

const conversation = (patch: object = {}): Conversation => Conversation.parse({
  id,
  title: '修复构建',
  titleLocked: false,
  agent: 'claude',
  sessionId: 's',
  workspacePath: '/w',
  projectPaths: [],
  managedWorkspace: true,
  createdAt: 1,
  updatedAt: 1,
  taskId: 't',
  chat: { turn: 'running' },
  ...patch
})

const task = Task.parse({
  id: 't',
  title: '修复构建任务',
  details: '',
  status: 'running',
  repos: [],
  dependsOn: [],
  agent: 'claude',
  conversationId: id,
  createdAt: 1,
  updatedAt: 1
})

describe('watched backend retries', () => {
  it('doubles the wait from ten seconds up to five minutes', () => {
    expect(retryDelay(10_000)).toBe(20_000)
    expect(retryDelay(150_000)).toBe(300_000)
    expect(retryDelay(300_000)).toBe(300_000)
  })
})

describe('watched backend notices', () => {
  it('tells of a request that starts waiting, under its task', () => {
    const before = conversation()
    const after = conversation({ chat: { turn: 'awaiting', request } })
    expect(watchedNotice(before, after, { t: task }, 'antumi-login01', text)).toEqual({
      title: 'Antumi · antumi-login01',
      body: '「修复构建任务」需要你的授权或回答',
      target: { kind: 'task', id: 't' }
    })
  })

  it('tells of a finished turn, and one that ended with a question', () => {
    const before = conversation()
    expect(watchedNotice(before, conversation({ chat: { turn: 'idle' } }), { t: task }, 'antumi-login01', text)?.body).toBe('「修复构建任务」完成了这一轮')
    expect(watchedNotice(before, conversation({ chat: { turn: 'idle', request: idleQuestion } }), { t: task }, 'antumi-login01', text)?.body).toBe('「修复构建任务」完成了这一轮，并且有问题')
  })

  it('tells of a crash, and leaves a first sighting and an unchanged turn alone', () => {
    const crashed = conversation({ sessionId: null, chat: { turn: 'idle' }, lastExit: { code: 1, at: 2 } })
    expect(watchedNotice(conversation(), crashed, { t: task }, 'antumi-login01', text)?.body).toBe('「修复构建任务」的智能体意外退出（代码 1）')
    expect(watchedNotice(undefined, conversation({ chat: { turn: 'awaiting', request } }), {}, 'antumi-login01', text)).toBeNull()
    expect(watchedNotice(conversation(), conversation(), { t: task }, 'antumi-login01', text)).toBeNull()
  })

  it('names a chat of no task by its own title, and leaves routines to their runs', () => {
    expect(watchedNotice(conversation({ taskId: null }), conversation({ taskId: null, chat: { turn: 'idle' } }), {}, 'antumi-login01', text)).toMatchObject({
      body: '「修复构建」完成了这一轮',
      target: { kind: 'conversation', id }
    })
    const routineId = '22222222-2222-4222-8222-222222222222'
    expect(watchedNotice(conversation({ routineId }), conversation({ routineId, taskId: null, chat: { turn: 'idle' } }), {}, 'antumi-login01', text)).toBeNull()
  })

  it('says which machine it came from', () => {
    const title = watchedNotice(conversation(), conversation({ chat: { turn: 'idle' } }), {}, '本机', text)?.title
    expect(title).toBe('Antumi · 本机')
  })

  it('tells of a team task arriving for review', () => {
    const squadId = '33333333-3333-4333-8333-333333333333'
    const before = Task.parse({ ...task, status: 'running' })
    const after = Task.parse({ ...task, status: 'review', squadId })
    expect(watchedTaskNotice(before, after, 'antumi-login01', text)).toEqual({
      title: 'Antumi · antumi-login01',
      body: '「修复构建任务」已交付，等待验收',
      target: { kind: 'task', id: 't' }
    })
    expect(watchedTaskNotice(before, Task.parse({ ...task, status: 'review' }), 'antumi-login01', text)).toBeNull()
    expect(watchedTaskNotice(undefined, after, 'antumi-login01', text)).toBeNull()
  })
})

describe('watched backend notification bridge', () => {
  const label = (location: BackendLocation) => location.kind === 'local' ? 'local' : location.kind === 'wsl' ? location.distro : location.host

  it('watches each watched backend once and stops the ones no longer kept', () => {
    const started: string[] = []
    const stopped: string[] = []
    const bridge = new WatchedNotificationBridge({
      text,
      show: vi.fn(),
      wanted: () => true,
      createWatcher: (location) => ({
        start: () => { started.push(label(location)) },
        stop: () => { stopped.push(label(location)) }
      })
    })
    const backend = { endpoint: async () => null, stop: () => {} }
    const a = { key: 'ssh:a', location: { kind: 'ssh' as const, host: 'a' }, backend }
    const b = { key: 'ssh:b', location: { kind: 'ssh' as const, host: 'b' }, backend }
    bridge.sync([a])
    bridge.sync([a, b])
    expect(started).toEqual(['a', 'b'])
    bridge.sync([b])
    expect(stopped).toEqual(['a'])
    bridge.stop()
    expect(stopped).toEqual(['a', 'b'])
  })
})
