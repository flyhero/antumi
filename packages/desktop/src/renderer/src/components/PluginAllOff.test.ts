import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, type PluginInfo, type RpcConnection } from '@antumi/protocol'
import { useCore } from '../core-store'
import { setLocale } from '../i18n'
import { PluginSettings } from './PluginSettings'

vi.hoisted(() => {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('window', { antumi: undefined, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
})

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  return {
    ...zustand,
    create: <T>() => (initializer: StateCreator<T>) => {
      const store = zustand.create(initializer)
      return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
    }
  }
})

const connection = (features: readonly string[]): RpcConnection => ({ ...createRpcClient(vi.fn()), features, close() {}, closed: Promise.resolve() })
const plugin = (id: string, ownEnabled: boolean): PluginInfo => ({ id, version: '1.0.0', sources: [], pages: [], enabled: false, ownEnabled, versions: ['1.0.0'], origin: { kind: 'local', path: '/p' }, problem: null })
const switches = (html: string) => [...html.matchAll(/<(?:input|button)[^>]*role="switch"[^>]*>/g)].map(([tag]) => /aria-checked="true"|checked=""/.test(tag))

describe('the switch over every plugin', () => {
  beforeEach(() => setLocale('en'))
  afterEach(() => { useCore.setState({ rpc: null, plugins: null, pluginsState: null }); setLocale('zh-CN') })

  it('is on while all are off, each plugin still showing its own switch', () => {
    useCore.setState({ rpc: connection(['plugins', 'plugin-state', 'plugin-all-off']), pluginsState: { allOff: true }, plugins: [plugin('demo.off', false), plugin('demo.on', true)] })
    const html = renderToStaticMarkup(createElement(PluginSettings))
    expect(html).toContain('Turn all plugins off')
    expect(switches(html)).toEqual([true, false, true])
  })

  it('is not offered by a core without it', () => {
    useCore.setState({ rpc: connection(['plugins']), plugins: [] })
    expect(renderToStaticMarkup(createElement(PluginSettings))).not.toContain('Turn all plugins off')
  })
})
