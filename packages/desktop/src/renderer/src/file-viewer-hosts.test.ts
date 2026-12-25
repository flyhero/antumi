import { container, elements, handler, type FakeElement } from './test-dom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PluginInfo, type FileBytes, type FileRead, type PluginMarket, type PluginPageFiles } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { FileEditor } from './components/FileEditor'
import { fileScopeKey, fileViewerState, openedFile, updateFileTabs, type FileScope } from './file-tabs'
import { HostScope } from './host-scope'
import { coreOf, hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { tellHosts, told } from './test-hosts-told'
import { BOX, connected, fakeCore, HERE } from './test-two-hosts'

// The page's colours come from a real DOM.
vi.mock('./plugin-page-theme', () => ({ snapshotPluginPageTheme: () => ({}) }))

// The same project and document on both, and the same plugin id: only the host tells them apart.
const SCOPE: FileScope = { conversationId: null, roots: ['/code/app'] }
const file = { path: '/code/app/a.docx', root: '/code/app', relative: 'a.docx', kind: 'file' } as const
const VIEWER = { plugin: 'demo.office', viewer: 'word' }
const office = (version: string) => PluginInfo.parse({
  id: VIEWER.plugin, name: 'Office', version, enabled: true, problem: null, sources: [], versions: [version], origin: { kind: 'bundled' },
  fileViewers: [{ id: VIEWER.viewer, title: 'Document', extensions: ['docx'], entry: 'word/index.html' }]
})
const market: PluginMarket = {
  entries: [{
    id: VIEWER.plugin, name: 'Office', description: 'Preview', descriptionEn: 'Preview', author: 'demo', repository: 'demo/plugins', tag: 'v1.0.0', version: '1.0.0', asset: 'a-1.0.0.zip',
    sha256: '0'.repeat(64), code: true, contributes: ['fileViewers'], fileExtensions: ['docx'], access: { antumi: [], network: [], files: [], processes: [] }, scanned: { at: '2026-12-23', rules: 14 }
  }],
  flagged: [], from: 'network', fetchedAt: 1, error: null
}
const machine = (text: string) => fakeCore({
  'files.read': (): FileRead => ({ kind: 'unavailable', reason: 'binary' }),
  'files.readBytes': (): FileBytes => ({ kind: 'bytes', base64: btoa(text), size: text.length, mtimeMs: 1 }),
  'plugins.pageFiles': (): PluginPageFiles => ({ version: '1.0.0', entry: `word/${text}.html`, files: [], viewer: true }),
  'plugins.market': () => market
}, ['plugin-file-viewers', 'file-bytes', 'plugin-market', 'project-files'])

let here: ReturnType<typeof fakeCore>
let box: ReturnType<typeof fakeCore>
let root: Root
let page: FakeElement
const framed: unknown[] = []
const listeners = new Set<(event: unknown) => void>()
const settled = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })

async function show(host: HostKey): Promise<void> {
  updateFileTabs(host, fileScopeKey(SCOPE), (tabs) => openedFile(tabs, file, null))
  act(() => root.render(createElement(HostScope, { host }, createElement(FileEditor, { scope: SCOPE, updatedAt: 0, editor: false }))))
  await settled()
}

// A frame that says it is ready, or what to keep, as the SDK does from inside it.
function frameOf(): { say(message: Record<string, unknown>): void; heard: unknown[] } {
  const [frame] = elements(page, (each) => each.nodeName === 'IFRAME')
  if (!frame) throw new Error('no viewer is shown')
  const heard: unknown[] = []
  const contentWindow = { postMessage: (message: unknown) => { heard.push(message) } }
  Object.assign(frame, { contentWindow })
  const token = (frame.getAttribute('src') ?? '').split('#')[1]
  return { heard, say: (message) => { for (const listener of listeners) listener({ source: contentWindow, data: { antumiPluginPage: token, ...message } }) } }
}

beforeEach(() => {
  setLocale('en')
  framed.length = 0
  listeners.clear()
  Object.assign(window, {
    addEventListener: (type: string, listener: (event: unknown) => void) => { if (type === 'message') listeners.add(listener) },
    removeEventListener: (_type: string, listener: (event: unknown) => void) => { listeners.delete(listener) },
    antumi: { platform: 'darwin', pluginPageCreate: async (files: unknown) => { framed.push(files); return 'antumi-plugin://bundle/word/index.html' }, pluginPageRemove: async () => {} }
  })
  here = machine('here')
  box = machine('box')
  connected(HERE, { rpc: here.rpc, plugins: [office('1.0.0')] })
  connected(BOX, { rpc: box.rpc, plugins: [office('1.0.0')] })
  tellHosts(told(HERE), told(BOX))
  const made = container()
  page = made.node
  root = createRoot(made.element)
})
afterEach(() => {
  act(() => root.unmount())
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

it('shows a file with the plugin, the bytes and the kept state of the computer it is on', async () => {
  await show(BOX)
  expect(framed).toEqual([expect.objectContaining({ entry: 'word/box.html' })])
  const frame = frameOf()
  act(() => frame.say({ kind: 'ready' }))
  await settled()
  const given = frame.heard.find((message) => typeof message === 'object' && message !== null && Reflect.get(message, 'kind') === 'file')
  expect(given).toMatchObject({ file: { name: 'a.docx', size: 3 } })
  act(() => frame.say({ kind: 'state', value: { page: 3 } }))
  const key = fileScopeKey(SCOPE)
  expect(fileViewerState(BOX, key, file.path, VIEWER)).toEqual({ page: 3 })
  updateFileTabs(HERE, key, (tabs) => openedFile(tabs, file, null))
  expect(fileViewerState(HERE, key, file.path, VIEWER)).toBeNull()
  expect(box.params('files.readBytes')).not.toEqual([])
  expect(here.asked).toEqual([])
})

it('offers no other computer\'s viewer for a file, only its own market', async () => {
  coreOf(BOX).setState({ plugins: [] })
  await show(BOX)
  expect(framed).toEqual([])
  const offer = elements(page, (each) => each.nodeName === 'BUTTON' && each.textContent.includes('Office'))
  expect(offer).toHaveLength(1)
  expect(box.methods()).toContain('plugins.market')
  expect(here.asked).toEqual([])
  const [button] = offer
  if (button) act(() => handler(button, 'onClick')({}))
  // Which computer the plugin would go to is said over the market, this window showing two.
  expect(elements(page, (each) => each.nodeName === 'DIALOG').map((each) => each.textContent).join()).toContain('box')
})
