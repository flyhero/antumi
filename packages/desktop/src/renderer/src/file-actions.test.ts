import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveChatFile, showChatFile } from './file-actions'
import { useFileTabs } from './file-tabs'
import { removeHost } from './hosts'
import { connected, fakeCore } from './test-two-hosts'
import { useWindow } from './window-store'

const scope = { conversationId: null, roots: ['/code/app'] }
const found = { path: '/Users/me/out/a.md', kind: 'file', relative: null, root: null }

const revealFile = vi.fn(async (_host: string, paths: string[]) => paths[0])
beforeEach(() => vi.stubGlobal('window', { antumi: { revealFile } }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  removeHost('local')
  useWindow.setState({ error: null })
  useFileTabs.of('local').setState({}, true)
})

it('tries the folders a reply names once a name is nowhere in the projects', async () => {
  const source = fakeCore({ 'files.resolve': (params) => JSON.stringify(params).includes(found.path) ? found : null })
  connected('local', { rpc: source.rpc })
  const file = await resolveChatFile('local', scope, { path: 'a.md', line: null, fallbacks: ['/tmp/a.md', found.path, '/never/a.md'] })
  expect(file).toEqual(found)
  expect(source.params('files.resolve')).toEqual(['a.md', '/tmp/a.md', found.path].map((path) => ({ roots: scope.roots, path })))
  expect(useWindow.getState().error).toBeNull()
})

it('says the file is missing only after every folder', async () => {
  const source = fakeCore({ 'files.resolve': () => null })
  connected('local', { rpc: source.rpc })
  expect(await resolveChatFile('local', scope, { path: 'a.md', line: null, fallbacks: ['/tmp/a.md'] })).toBeNull()
  expect(source.params('files.resolve')).toHaveLength(2)
  expect(useWindow.getState().error).toContain('a.md')
})

it.each([
  ['outside the projects', null, false],
  ['of a project', '/code/app', true]
])('opens no tab for a folder %s', async (_, root, inTree) => {
  const source = fakeCore({ 'files.resolve': () => ({ path: '/code/app/out', kind: 'directory', relative: root && 'out', root }) }, ['file-preview'])
  connected('local', { rpc: source.rpc })
  await showChatFile('local', { ...scope, conversationId: 'chat' }, { path: '/code/app/out', line: null })
  const tabs = Object.values(useFileTabs.of('local').getState())
  expect(tabs.flatMap((each) => each.tabs)).toEqual([])
  expect(tabs.some((each) => each.expanded?.includes('/code/app/out'))).toBe(inTree)
  expect(revealFile).toHaveBeenCalledTimes(inTree ? 0 : 1)
})
