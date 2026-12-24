import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { coreOf, removeHost } from './hosts'
import { startProjectKeys, useProjectKeys } from './project-keys'
import { BOX, byId, chat, connected, fakeCore, HERE, outOfReach, task } from './test-two-hosts'

const KEY = 'github.com/acme/app'
const pathsOf = (params: unknown): string[] => typeof params === 'object' && params !== null && 'paths' in params && Array.isArray(params.paths) ? params.paths : []
const answering = (keys: Record<string, string>, features = ['project-key']) => fakeCore({
  'projects.describe': (params) => pathsOf(params).map((path) => ({ path, worktree: false, source: null, branch: null, ...(keys[path] ? { projectKey: keys[path] } : {}) }))
}, features)
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))
const keysOf = (host: typeof HERE) => useProjectKeys.of(host).getState()

let stop = () => {}
beforeEach(() => { stop = () => {} })
afterEach(() => {
  stop()
  removeHost(HERE)
  removeHost(BOX)
  vi.restoreAllMocks()
})

describe('which repository the shown projects are', () => {
  it('asks nothing while there is one computer', async () => {
    const here = answering({ '/code/app': KEY })
    connected(HERE, { rpc: here.rpc, conversations: byId(chat(1, 'Here')) })
    stop = startProjectKeys()
    coreOf(HERE).setState({ conversations: byId(chat(1, 'Here'), chat(2, 'More', { projectPaths: ['/code/more'] })) })
    await settled()
    expect(here.methods()).toEqual([])
  })

  it('asks both once a second one is there, and again only for a project not yet asked of', async () => {
    const here = answering({ '/code/app': KEY })
    const box = answering({ '/srv/app': KEY })
    connected(HERE, { rpc: here.rpc, conversations: byId(chat(1, 'Here')) })
    stop = startProjectKeys()
    connected(BOX, { rpc: box.rpc, conversations: byId(chat(3, 'Box', { projectPaths: ['/srv/app'] })), tasks: byId(task(4, 'Task', { repos: [{ path: '/srv/plain', worktreePath: null, branch: null, startRef: null, start: null }] })) })
    await settled()
    expect(here.params('projects.describe')).toEqual([{ paths: ['/code/app'] }])
    expect(box.params('projects.describe')).toEqual([{ paths: ['/srv/app', '/srv/plain'] }])
    expect(keysOf(BOX)).toEqual({ '/srv/app': KEY, '/srv/plain': null })

    const before = keysOf(BOX)
    coreOf(BOX).setState({ conversations: byId(chat(3, 'Renamed', { projectPaths: ['/srv/app'], updatedAt: 9 })) })
    await settled()
    expect(box.methods()).toHaveLength(1)
    expect(keysOf(BOX)).toBe(before)

    coreOf(BOX).setState({ conversations: byId(chat(3, 'Box', { projectPaths: ['/srv/app'] }), chat(5, 'New', { projectPaths: ['/srv/new'] })) })
    await settled()
    expect(box.params('projects.describe').at(-1)).toEqual({ paths: ['/srv/new'] })
    expect(here.methods()).toHaveLength(1)
  })

  it('tells a worktree from its repository\'s checkout', async () => {
    const box = fakeCore({
      'projects.describe': () => [{ path: '/srv/app', worktree: false, source: null, branch: null, projectKey: KEY }, { path: '/wt/app', worktree: true, source: '/srv/app', branch: 'fix', projectKey: KEY }]
    }, ['project-key'])
    connected(HERE)
    connected(BOX, { rpc: box.rpc, conversations: byId(chat(3, 'Box', { projectPaths: ['/srv/app'] }), chat(4, 'Fix', { projectPaths: ['/wt/app'] })) })
    stop = startProjectKeys()
    await settled()
    expect(keysOf(BOX)).toEqual({ '/srv/app': KEY, '/wt/app': { worktreeOf: KEY } })
  })

  it('asks in batches a core takes', async () => {
    const box = answering({})
    connected(HERE)
    connected(BOX, { rpc: box.rpc, conversations: byId(...Array.from({ length: 230 }, (_, n) => chat(n + 1, `Chat ${n}`, { projectPaths: [`/srv/${n}`] }))) })
    stop = startProjectKeys()
    await settled()
    expect(box.params('projects.describe').map((params) => pathsOf(params).length)).toEqual([100, 100, 30])
  })

  it('leaves alone a core that does not know the question', async () => {
    const box = answering({ '/srv/app': KEY }, [])
    connected(HERE)
    connected(BOX, { rpc: box.rpc, conversations: byId(chat(3, 'Box', { projectPaths: ['/srv/app'] })) })
    stop = startProjectKeys()
    await settled()
    expect(box.methods()).toEqual([])
    expect(keysOf(BOX)).toEqual({})
  })

  it('keeps what a computer out of reach said, and asks it again when it is back', async () => {
    const conversations = byId(chat(3, 'Box', { projectPaths: ['/srv/app'] }))
    connected(HERE)
    connected(BOX, { rpc: answering({ '/srv/app': KEY }).rpc, conversations })
    stop = startProjectKeys()
    await settled()
    outOfReach(BOX)
    expect(keysOf(BOX)).toEqual({ '/srv/app': KEY })
    const back = answering({ '/srv/app': 'github.com/acme/renamed' })
    connected(BOX, { rpc: back.rpc, conversations })
    await settled()
    expect(back.methods()).toEqual(['projects.describe'])
    expect(keysOf(BOX)).toEqual({ '/srv/app': 'github.com/acme/renamed' })
  })

  it('does not ask over and over what was refused', async () => {
    const box = fakeCore({ 'projects.describe': () => new Error('no git here') }, ['project-key'])
    connected(HERE)
    connected(BOX, { rpc: box.rpc, conversations: byId(chat(3, 'Box', { projectPaths: ['/srv/app'] })) })
    stop = startProjectKeys()
    await settled()
    await settled()
    expect(box.methods()).toHaveLength(1)
    expect(keysOf(BOX)).toEqual({})
  })
})
