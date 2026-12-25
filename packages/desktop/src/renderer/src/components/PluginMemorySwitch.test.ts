import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { createRpcClient, type PluginInfo, type RpcConnection } from '@antumi/protocol'
import { PluginInstalledRow } from './PluginInstalledRow'
import { testCore, renderToStaticMarkup } from '../test-host'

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
const plugin = (id: string, extra: Partial<PluginInfo> = {}): PluginInfo => ({ id, name: id, version: '1.0.0', sources: [], pages: [], enabled: true, versions: ['1.0.0'], origin: { kind: 'local', path: '/p' }, problem: null, memory: { label: id }, ...extra })
const row = (shown: PluginInfo, features = ['plugin-memory']) => {
  testCore.setState({ rpc: connection(features), plugins: [plugin('acme.mem'), shown] })
  return renderToStaticMarkup(createElement(PluginInstalledRow, { plugin: shown, pets: [], busy: false, updating: false, status: null, marketOn: false, accessOn: false, devMode: false, updatable: false, run: async () => {} }))
}

describe('a memory plugin beside another', () => {
  afterEach(() => testCore.setState({ rpc: null, plugins: null }))

  it('says while it is off which one turning it on turns off, by id too where the names are the same', () => {
    const html = row(plugin('b.other', { enabled: false, memoryTurnsOff: 'acme.mem' }))
    expect(html).toContain('打开它会停用「acme.mem」')
    expect(html).not.toContain('>记忆库</span>')
    expect(row(plugin('b.other', { name: 'acme.mem', enabled: false, memoryTurnsOff: 'acme.mem' }))).toContain('会停用「acme.mem（acme.mem）」')
  })

  it('is marked while it is on and working', () => {
    expect(row(plugin('b.other'))).toContain('>记忆库</span>')
    expect(row(plugin('b.other', { memoryPaused: { error: 'down', at: 1 } }))).not.toContain('>记忆库</span>')
    expect(row(plugin('b.other', { settingsMissing: true }))).not.toContain('>记忆库</span>')
  })

  it('says nothing of it on a core without memory stores', () => {
    expect(row(plugin('b.other', { enabled: false, memoryTurnsOff: 'acme.mem' }), [])).not.toContain('会停用')
  })
})
