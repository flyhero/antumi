// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRpcClient, ModelProviderInput, type ModelProvider, type RpcConnection } from '@antumi/protocol'
import { useCore } from '../core-store'
import { setLocale } from '../i18n'
import { DEFAULT_PREFERENCES, usePreferences } from '../preferences'
import { useProviderProbes } from '../provider-probes'
import { draftOf, ModelProviderSettings, ProviderForm } from './ModelProviderSettings'
import { ProviderMark } from './ProviderMark'

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

// Distinct 1×1 PNGs and a small SVG, all real files the browser/PNG decoders accept.
const OLD_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
const NEW_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg=='
const OLD_ICON = `data:image/png;base64,${OLD_PNG}`
const NEW_PNG_ICON = `data:image/png;base64,${NEW_PNG}`
const NEW_PNG_BYTES = Uint8Array.from(atob(NEW_PNG), (character) => character.charCodeAt(0))
const NEW_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>'
const NEW_SVG_ICON = `data:image/svg+xml;base64,${btoa(NEW_SVG)}`
const TRUNCATED_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><g><path d="M0 0"/>'

const provider = (changes: Partial<ModelProvider> = {}): ModelProvider => ({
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
  ...changes
})

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function bytesOf(value: Uint8Array | string): Uint8Array<ArrayBuffer> {
  return typeof value === 'string' ? new TextEncoder().encode(value) : Uint8Array.from(value)
}

function fileOf(bytes: Uint8Array | string, name = 'icon.png', type = 'image/png'): File {
  return new File([bytesOf(bytes)], name, { type })
}

function pendingFileOf(bytes: Uint8Array | string, name = 'icon.png', type = 'image/png') {
  const pending = deferred<ArrayBuffer>()
  const data = bytesOf(bytes)
  const file = new File([data], name, { type })
  Object.defineProperty(file, 'arrayBuffer', { configurable: true, value: () => pending.promise })
  return { file, resolve: () => pending.resolve(data.slice().buffer) }
}

function makeRpc(onCall: (frame: { id: number; method: string; params: unknown }, client: ReturnType<typeof createRpcClient>) => void, features: readonly string[] = ['model-providers', 'model-provider-icon']): RpcConnection {
  let client!: ReturnType<typeof createRpcClient>
  client = createRpcClient((raw) => {
    const frame: unknown = JSON.parse(raw)
    if (typeof frame !== 'object' || frame === null || !('id' in frame) || !('method' in frame) || !('params' in frame)) return
    const id = typeof frame.id === 'number' ? frame.id : -1
    const method = typeof frame.method === 'string' ? frame.method : ''
    onCall({ id, method, params: frame.params }, client)
  })
  return { ...client, features, close() {}, closed: Promise.resolve() }
}

function reply(client: ReturnType<typeof createRpcClient>, id: number, result: unknown) {
  client.receive(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

function savedFrom(base: ModelProvider, input: ModelProviderInput): ModelProvider {
  const next: ModelProvider = { ...base, id: input.id ?? base.id, name: input.name, hasKey: true, revision: base.revision + 1, updatedAt: base.updatedAt + 1 }
  if (input.icon === undefined) return next
  const { icon: _removed, ...withoutIcon } = next
  return input.icon === null ? withoutIcon : { ...withoutIcon, icon: input.icon }
}

let container: HTMLElement | null = null
let root: Root | null = null

function mount(element: ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root?.render(element) })
  return container
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
  })
}

function fileInput(host: HTMLElement): HTMLInputElement {
  const input = host.querySelector('input[type="file"]')
  if (!(input instanceof HTMLInputElement)) throw new Error('file input missing')
  return input
}

async function chooseFile(host: HTMLElement, file: File) {
  const input = fileInput(host)
  const transfer = new DataTransfer()
  transfer.items.add(file)
  Object.defineProperty(input, 'files', { configurable: true, value: transfer.files })
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
  await settle()
}

async function submitForm(host: HTMLElement) {
  const form = host.querySelector('form')
  if (!(form instanceof HTMLFormElement)) throw new Error('form missing')
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
}

function buttonByText(host: HTMLElement, text: string): HTMLButtonElement {
  const button = [...host.querySelectorAll('button')].find((each) => (each.textContent ?? '').includes(text))
  if (!(button instanceof HTMLButtonElement)) throw new Error(`button missing: ${text}`)
  return button
}

async function click(button: HTMLButtonElement) {
  await act(async () => { button.click() })
  await settle()
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  await act(async () => { input.dispatchEvent(new Event('input', { bubbles: true })) })
  await settle()
}

function previewIcon(host: HTMLElement): string | null {
  const image = host.querySelector('.provider-icon-preview img')
  return image instanceof HTMLImageElement ? image.getAttribute('src') : null
}

beforeEach(() => {
  setLocale('zh-CN')
  usePreferences.setState(DEFAULT_PREFERENCES, true)
  useProviderProbes.setState({ probes: {} }, true)
  useCore.setState({ ...useCore.getInitialState(), connection: 'connected', rpc: makeRpc(() => {}) }, true)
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

describe('ProviderForm icon interactions', () => {
  it('uploads through the file input, shows the preview, and submits the new icon', async () => {
    const saved: ModelProviderInput[] = []
    const current = provider({ icon: OLD_ICON })
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        if (frame.method !== 'modelProviders.save') return
        const input = ModelProviderInput.parse(frame.params)
        saved.push(input)
        reply(client, frame.id, savedFrom(current, input))
      })
    })
    const onDone = vi.fn()
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone }))

    await chooseFile(host, fileOf(NEW_SVG, 'mark.svg', 'image/svg+xml'))
    expect(previewIcon(host)).toBe(NEW_SVG_ICON)
    expect(previewIcon(host)).not.toBe(OLD_ICON)
    expect(host.textContent).toContain('替换图标')

    await submitForm(host)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.icon).toBe(NEW_SVG_ICON)
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ icon: NEW_SVG_ICON }), expect.any(Boolean))
  })

  it('waits for a pending icon read when saved immediately and then sends the new icon', async () => {
    const saved: ModelProviderInput[] = []
    const current = provider({ icon: OLD_ICON })
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        if (frame.method !== 'modelProviders.save') return
        const input = ModelProviderInput.parse(frame.params)
        saved.push(input)
        reply(client, frame.id, savedFrom(current, input))
      })
    })
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone() {} }))
    const pending = pendingFileOf(NEW_PNG_BYTES, 'new.png', 'image/png')
    await chooseFile(host, pending.file)

    // Save while the read is still in flight: nothing old is submitted.
    await click(buttonByText(host, '保存并测试'))
    expect(saved).toHaveLength(0)

    await act(async () => { pending.resolve() })
    await settle()
    expect(saved).toHaveLength(1)
    expect(saved[0]?.icon).toBe(NEW_PNG_ICON)
    expect(previewIcon(host)).toBe(NEW_PNG_ICON)
  })

  it('refuses to save when the pending icon is invalid and keeps the old icon', async () => {
    const calls: string[] = []
    const current = provider({ icon: OLD_ICON })
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        calls.push(frame.method)
        if (frame.method === 'modelProviders.save') reply(client, frame.id, savedFrom(current, ModelProviderInput.parse(frame.params)))
      })
    })
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone() {} }))
    const pending = pendingFileOf(TRUNCATED_SVG, 'cut.svg', 'image/svg+xml')
    await chooseFile(host, pending.file)

    const form = host.querySelector('form')
    if (!(form instanceof HTMLFormElement)) throw new Error('form missing')
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await act(async () => { pending.resolve() })
    await settle()

    expect(calls).not.toContain('modelProviders.save')
    expect(previewIcon(host)).toBe(OLD_ICON)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('PNG 或 SVG')
  })

  it('lets a remove win over a pending replacement and sends null', async () => {
    const saved: ModelProviderInput[] = []
    const current = provider({ icon: OLD_ICON })
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        if (frame.method !== 'modelProviders.save') return
        const input = ModelProviderInput.parse(frame.params)
        saved.push(input)
        reply(client, frame.id, savedFrom(current, input))
      })
    })
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone() {} }))
    const pending = pendingFileOf(NEW_PNG_BYTES)
    await chooseFile(host, pending.file)
    await click(buttonByText(host, '移除图标'))
    expect(previewIcon(host)).toBeNull()
    expect(host.querySelector('.provider-icon-preview')?.textContent).toBe('+')

    await act(async () => { pending.resolve() })
    await settle()
    expect(previewIcon(host)).toBeNull()

    await submitForm(host)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.icon).toBeNull()
  })

  it('discards a pending read when switching plans, so it cannot pollute the new draft', async () => {
    const initial = { ...draftOf(provider()), id: null }
    const host = mount(createElement(ProviderForm, { initial, onDone() {} }))
    const pending = pendingFileOf(NEW_PNG_BYTES)
    await chooseFile(host, pending.file)

    await click(buttonByText(host, '更换'))
    await click(buttonByText(host, '智谱'))
    expect(host.querySelector('.provider-icon-preview')).toBeNull()
    await click(buttonByText(host, '更换'))
    await click(buttonByText(host, '自定义'))
    expect(previewIcon(host)).toBeNull()

    await act(async () => { pending.resolve() })
    await settle()
    expect(previewIcon(host)).toBeNull()
    expect(host.querySelector('.provider-icon-preview')?.textContent).toBe('+')
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('keeps the last of two pending replacements', async () => {
    const saved: ModelProviderInput[] = []
    const current = provider({ icon: OLD_ICON })
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        if (frame.method !== 'modelProviders.save') return
        const input = ModelProviderInput.parse(frame.params)
        saved.push(input)
        reply(client, frame.id, savedFrom(current, input))
      })
    })
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone() {} }))
    const first = pendingFileOf(NEW_SVG, 'first.svg', 'image/svg+xml')
    const second = pendingFileOf(NEW_PNG_BYTES)
    await chooseFile(host, first.file)
    await chooseFile(host, second.file)

    await act(async () => { first.resolve() })
    await settle()
    expect(previewIcon(host)).toBe(OLD_ICON)

    await act(async () => { second.resolve() })
    await settle()
    expect(previewIcon(host)).toBe(NEW_PNG_ICON)
    await submitForm(host)
    expect(saved[0]?.icon).toBe(NEW_PNG_ICON)
  })

  it('omits the icon from an edit that only changes the name', async () => {
    const saved: ModelProviderInput[] = []
    const current = provider({ icon: OLD_ICON })
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        if (frame.method !== 'modelProviders.save') return
        const input = ModelProviderInput.parse(frame.params)
        saved.push(input)
        reply(client, frame.id, savedFrom(current, input))
      })
    })
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone() {} }))
    const nameInput = [...host.querySelectorAll('input')].find((each) => each instanceof HTMLInputElement && each.type !== 'file' && each.value === 'Relay')
    if (!(nameInput instanceof HTMLInputElement)) throw new Error('name input missing')
    await setInputValue(nameInput, 'Renamed')
    await submitForm(host)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.name).toBe('Renamed')
    expect(saved[0] !== undefined && 'icon' in saved[0]).toBe(false)
  })

  it('keeps the previous icon on an invalid upload and replaces it after a valid one', async () => {
    const current = provider({ icon: OLD_ICON })
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone() {} }))
    await chooseFile(host, fileOf(TRUNCATED_SVG, 'cut.svg', 'image/svg+xml'))
    expect(previewIcon(host)).toBe(OLD_ICON)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('PNG 或 SVG')

    await chooseFile(host, fileOf(NEW_PNG_BYTES, 'new.png', 'image/png'))
    expect(previewIcon(host)).toBe(NEW_PNG_ICON)
    expect(previewIcon(host)).not.toBe(OLD_ICON)
    expect(host.querySelector('[role="alert"]')).toBeNull()

    await chooseFile(host, fileOf(TRUNCATED_SVG, 'cut.svg', 'image/svg+xml'))
    expect(previewIcon(host)).toBe(NEW_PNG_ICON)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('PNG 或 SVG')
  })

  it('discards a pending read when the form is closed', async () => {
    const current = provider({ icon: OLD_ICON })
    const onDone = vi.fn()
    const host = mount(createElement(ProviderForm, { initial: draftOf(current), onDone }))
    const pending = pendingFileOf(NEW_PNG_BYTES)
    await chooseFile(host, pending.file)
    await click(buttonByText(host, '取消'))
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledWith(null)

    await act(async () => { pending.resolve() })
    await settle()
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(previewIcon(host)).toBe(OLD_ICON)
  })

  it('saves through a clicked save button and shows the saved icon back on the provider row', async () => {
    const current = provider({ icon: OLD_ICON })
    let savedProvider = current
    const rpc = makeRpc((frame, client) => {
      if (frame.method !== 'modelProviders.save') return
      const input = ModelProviderInput.parse(frame.params)
      savedProvider = savedFrom(current, input)
      reply(client, frame.id, savedProvider)
    })
    useCore.setState({ ...useCore.getInitialState(), connection: 'connected', rpc, modelProviders: [current] }, true)
    const host = mount(createElement(ModelProviderSettings))

    const edit = [...host.querySelectorAll('button')].find((each) => each.getAttribute('aria-label') === `编辑 Relay`)
    if (!(edit instanceof HTMLButtonElement)) throw new Error('edit button missing')
    await click(edit)
    await chooseFile(host, fileOf(NEW_SVG, 'mark.svg', 'image/svg+xml'))
    const save = buttonByText(host, '保存并测试')
    await click(save)
    act(() => { useCore.setState({ modelProviders: [savedProvider] }) })
    await settle()

    expect(savedProvider.icon).toBe(NEW_SVG_ICON)
    expect(host.querySelector('img.provider-icon')?.getAttribute('src')).toBe(NEW_SVG_ICON)
  })

  it('cancels a submit waiting on an icon read when switching plans, so the key is not sent to the new target', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const placeholderKey = 'sk-placeholder-test-key'
    const current = provider()
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        calls.push({ method: frame.method, params: frame.params })
        if (frame.method === 'modelProviders.save') reply(client, frame.id, savedFrom(current, ModelProviderInput.parse(frame.params)))
      })
    })
    const onDone = vi.fn()
    const initial = { ...draftOf(current), id: null, apiKey: placeholderKey }
    const host = mount(createElement(ProviderForm, { initial, onDone }))
    const pending = pendingFileOf(NEW_PNG_BYTES)
    await chooseFile(host, pending.file)
    await click(buttonByText(host, '保存并测试'))
    expect(calls).toEqual([])

    await click(buttonByText(host, '更换'))
    await click(buttonByText(host, '智谱'))
    await act(async () => { pending.resolve() })
    await settle()
    expect(calls).toEqual([])
    expect(onDone).not.toHaveBeenCalled()

    // A new explicit submit sends the key only where that submit chose.
    await click(buttonByText(host, '保存并测试'))
    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe('modelProviders.save')
    expect(calls[0]?.params).toMatchObject({ preset: 'zhipu-glm-coding', apiKey: placeholderKey })
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('does not save after changing the target address while an icon read is pending', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const placeholderKey = 'sk-placeholder-test-key'
    const current = provider()
    useCore.setState({
      rpc: makeRpc((frame, client) => {
        calls.push({ method: frame.method, params: frame.params })
        if (frame.method === 'modelProviders.save') reply(client, frame.id, savedFrom(current, ModelProviderInput.parse(frame.params)))
      })
    })
    const onDone = vi.fn()
    const initial = { ...draftOf(current), id: null, apiKey: placeholderKey }
    const host = mount(createElement(ProviderForm, { initial, onDone }))
    const pending = pendingFileOf(NEW_PNG_BYTES)
    await chooseFile(host, pending.file)
    await click(buttonByText(host, '保存并测试'))
    expect(calls).toEqual([])

    const urlInput = [...host.querySelectorAll('input')].find((each) => each instanceof HTMLInputElement && each.type !== 'file' && each.value === 'https://relay.example.com/anthropic')
    if (!(urlInput instanceof HTMLInputElement)) throw new Error('anthropic url input missing')
    await setInputValue(urlInput, 'https://other.example.com/anthropic')
    expect(calls).toEqual([])
    await act(async () => { pending.resolve() })
    await settle()
    expect(calls).toEqual([])
    expect(onDone).not.toHaveBeenCalled()

    await click(buttonByText(host, '保存并测试'))
    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe('modelProviders.save')
    expect(calls[0]?.params).toMatchObject({
      apiKey: placeholderKey,
      anthropic: { baseUrl: 'https://other.example.com/anthropic', auth: 'auth_token', env: {} },
      icon: NEW_PNG_ICON
    })
    expect(onDone).toHaveBeenCalledTimes(1)
  })
})

describe('ProviderMark bad image fallback', () => {
  it('falls back to the default + mark when the image fails to load', async () => {
    const host = mount(createElement(ProviderMark, { preset: 'custom', icon: OLD_ICON }))
    const image = host.querySelector('img')
    if (!(image instanceof HTMLImageElement)) throw new Error('provider image missing')
    await act(async () => { image.dispatchEvent(new Event('error')) })
    await settle()
    expect(host.querySelector('img')).toBeNull()
    expect(host.textContent).toBe('+')
  })
})
