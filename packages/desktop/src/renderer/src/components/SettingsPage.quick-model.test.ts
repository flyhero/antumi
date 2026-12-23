// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRpcClient, ModelProviderInput, type ModelProvider, type RpcConnection } from '@antumi/protocol'
import { useCore } from '../core-store'
import { setLocale } from '../i18n'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'

type PickerProps = { onProvider?: (value: string) => void; onModel?: (value: string) => void }
const picker = vi.hoisted(() => ({ props: null as null | PickerProps }))
const catalog = {
  models: [
    { id: 'model-one', label: 'Model One', description: '' },
    { id: 'model-two', label: 'Model Two', description: '' }
  ]
}
vi.mock('./ModelRoutePicker', () => ({
  ModelRoutePicker: (props: PickerProps) => {
    picker.props = props
    return null
  }
}))
vi.mock('../agent-models', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-models')>()),
  useProviderCatalog: () => catalog
}))

import { QuickModelPicker } from './SettingsPage'

const OLD_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const NEW_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZD0iTTAgMGgyNHYyNEgweiIvPjwvc3ZnPg=='

const provider = (icon?: string): ModelProvider => ({
  id: 'custom-1',
  name: 'Relay',
  preset: 'custom',
  anthropic: { baseUrl: 'https://relay.example.com/anthropic', auth: 'auth_token', env: {} },
  openai: null,
  models: [{ id: 'model-one', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'model-one',
  smallModel: 'model-one',
  agents: ['claude'],
  hasKey: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...(icon !== undefined ? { icon } : {})
})

function makeRpc(onCall: (frame: { id: number; method: string; params: unknown }, client: ReturnType<typeof createRpcClient>) => void): RpcConnection {
  let client!: ReturnType<typeof createRpcClient>
  client = createRpcClient((raw) => {
    const frame: unknown = JSON.parse(raw)
    if (typeof frame !== 'object' || frame === null || !('id' in frame) || !('method' in frame) || !('params' in frame)) return
    onCall({ id: typeof frame.id === 'number' ? frame.id : -1, method: typeof frame.method === 'string' ? frame.method : '', params: frame.params }, client)
  })
  return { ...client, features: ['model-providers', 'model-provider-icon'], close() {}, closed: Promise.resolve() }
}

let container: HTMLElement | null = null
let root: Root | null = null

function mount() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root?.render(createElement(QuickModelPicker, { agent: 'claude' })) })
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
  })
}

beforeEach(() => {
  setLocale('zh-CN')
  usePreferences.setState(DEFAULT_PREFERENCES, true)
  picker.props = null
})

afterEach(() => {
  if (root) {
    act(() => { root?.unmount() })
    root = null
  }
  container?.remove()
  container = null
  document.body.replaceChildren()
})

describe('QuickModelPicker provider save', () => {
  it.each([
    ['a replacement made elsewhere', NEW_ICON],
    ['a removal made elsewhere', undefined],
    ['the icon as already shown', OLD_ICON]
  ])('omits icon when only changing the quick task model, keeping %s', async (_label, coreIcon) => {
    let savedParams: unknown = null
    let core = provider(coreIcon)
    const stale = provider(OLD_ICON)
    const calls: string[] = []
    const rpc = makeRpc((frame, client) => {
      calls.push(frame.method)
      if (frame.method !== 'modelProviders.save') return
      savedParams = frame.params
      const input = ModelProviderInput.parse(frame.params)
      const result: ModelProvider = { ...provider(input.icon === undefined ? coreIcon : input.icon ?? undefined), smallModel: input.smallModel, revision: 2 }
      core = result
      client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }))
    })
    useCore.setState({ ...useCore.getInitialState(), connection: 'connected', rpc, modelProviders: [stale] }, true)
    mount()

    const pickProvider = picker.props?.onProvider
    if (!pickProvider) throw new Error('provider picker missing')
    await act(async () => { pickProvider(stale.id) })
    await settle()
    const pickModel = picker.props?.onModel
    if (!pickModel) throw new Error('model picker missing')
    await act(async () => { pickModel('model-two') })
    await settle()

    expect(calls).toEqual(['modelProviders.save'])
    expect(savedParams).not.toBeNull()
    expect('icon' in (savedParams as Record<string, unknown>)).toBe(false)
    const saved = ModelProviderInput.parse(savedParams)
    expect(saved.icon).toBeUndefined()
    expect(saved).toMatchObject({ id: stale.id, name: 'Relay', preset: 'custom', apiKey: null, smallModel: 'model-two' })
    // What core keeps when the edit leaves icon out: another client's change stays.
    expect(core.icon).toBe(coreIcon)
  })
})
