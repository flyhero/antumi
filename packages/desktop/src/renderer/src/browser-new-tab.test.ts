import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRpcClient, type BrowserTab, type RpcConnection } from '@antumi/protocol'
import { ALL_TABS, openUserBrowserTab, receiveAllBrowserTabs, useBrowserTabs, USER_TABS } from './browser-state'
import { useWindow } from './window-store'
import { TEST_HOST, testCore } from './test-host'

beforeEach(() => {
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  useBrowserTabs.of(TEST_HOST).setState({}, true)
})
afterEach(() => vi.unstubAllGlobals())

const makeTab = (id: string, url = 'about:blank'): BrowserTab => ({
  id, conversationId: null, url, title: '', loading: false, active: true,
  userDriving: false, agentActing: false, viewport: null, createdAt: 1
})

describe('a new browser tab started by the user', () => {
  it.each([
    { label: 'a configured homepage', homepage: async () => 'https://home.example/', params: { url: 'https://home.example/' } },
    { label: 'an explicitly blank homepage', homepage: async () => 'about:blank', params: { url: 'about:blank' } },
    { label: 'an older app without homepage support', homepage: undefined, params: {} },
    { label: 'an unavailable desktop bridge', homepage: async () => { throw new Error('no handler') }, params: {} },
    { label: 'an unsupported internal homepage', homepage: async () => 'chrome://newtab', params: {} }
  ])('opens and selects the tab with $label', async ({ homepage, params }) => {
    vi.stubGlobal('window', { antumi: { browserHomepage: homepage } })
    const sent: Array<{ id: number; method: string; params: unknown }> = []
    const client = createRpcClient((frame) => sent.push(JSON.parse(frame)))
    const rpc: RpcConnection = { ...client, features: ['browser'], close() {}, closed: new Promise(() => {}) }
    testCore.setState({ rpc, connection: 'connected' })
    const operation = openUserBrowserTab(TEST_HOST)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const request = sent[0]
    if (!request) throw new Error('no new tab request')
    expect(request).toMatchObject({ method: 'browser.newTab', params })
    const tab = makeTab('55555555-5555-4555-8555-555555555555', params.url ?? 'about:blank')
    client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: tab }))
    await operation
    receiveAllBrowserTabs(TEST_HOST, [tab])
    expect(useBrowserTabs.of(TEST_HOST).getState()[USER_TABS]?.selectedId).toBe(tab.id)
    expect(useWindow.getState().error).toBeNull()
  })

  it.each([
    { label: 'tabs update arrives after newTab resolves', tabsFirst: false },
    { label: 'tabs update arrives before newTab resolves', tabsFirst: true }
  ])('switches the detached window selection when opening an explicit URL ($label)', async ({ tabsFirst }) => {
    const homepage = vi.fn(async () => 'https://home.example/')
    vi.stubGlobal('window', { antumi: { browserHomepage: homepage } })
    const sent: Array<{ id: number; method: string; params: unknown }> = []
    const client = createRpcClient((frame) => sent.push(JSON.parse(frame)))
    const rpc: RpcConnection = { ...client, features: ['browser'], close() {}, closed: new Promise(() => {}) }
    testCore.setState({ rpc, connection: 'connected' })

    const existing = makeTab('11111111-1111-4111-8111-111111111111', 'https://first.example/')
    receiveAllBrowserTabs(TEST_HOST, [existing])
    expect(useBrowserTabs.of(TEST_HOST).getState()[ALL_TABS]?.selectedId).toBe(existing.id)

    const opened = makeTab('22222222-2222-4222-8222-222222222222', 'https://bookmark.example/')
    const operation = openUserBrowserTab(TEST_HOST, ALL_TABS, opened.url)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const request = sent[0]
    if (!request) throw new Error('no new tab request')
    expect(request).toMatchObject({ method: 'browser.newTab', params: { url: opened.url } })
    expect(homepage).not.toHaveBeenCalled()

    if (tabsFirst) receiveAllBrowserTabs(TEST_HOST, [existing, opened])
    client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: opened }))
    await operation
    if (!tabsFirst) receiveAllBrowserTabs(TEST_HOST, [existing, opened])

    expect(useBrowserTabs.of(TEST_HOST).getState()[ALL_TABS]?.selectedId).toBe(opened.id)
    expect(useBrowserTabs.of(TEST_HOST).getState()[USER_TABS]?.selectedId).toBe(opened.id)
  })
})
