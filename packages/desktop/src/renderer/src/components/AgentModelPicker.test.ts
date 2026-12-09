import { isValidElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatCatalog } from '@antumi/protocol'
import { resolveModel, type ModelChoice } from '../agent-models'
import { setLocale } from '../i18n'
import { AgentModelPicker } from './AgentModelPicker'
import { ChatModelPicker } from './ChatPicker'

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})

const catalog: ChatCatalog = { models: [
  { id: 'flash', label: 'Antigravity Flash', description: null, efforts: ['low', 'medium', 'high'], isDefault: true },
  { id: 'neon', label: 'Antigravity Neon', description: null, efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: false },
  { id: 'none', label: 'Antigravity None', description: null, efforts: [], isDefault: false }
] }

function picker(choice: ModelChoice, onChange: (next: ModelChoice) => void) {
  const element = AgentModelPicker({ catalog, choice, onChange })
  if (!isValidElement<ComponentProps<typeof ChatModelPicker>>(element) || element.type !== ChatModelPicker) throw new Error('expected a model picker')
  return element
}

describe('Antigravity model choices', () => {
  beforeEach(() => { setLocale('zh-CN') })
  it('resolves efforts against the selected model while retaining the server default', () => {
    expect(resolveModel(catalog, { effort: 'high' })).toMatchObject({ model: catalog.models[0], effort: 'high' })
    expect(resolveModel(catalog, { model: 'neon', effort: 'xhigh' })).toMatchObject({ defaultModel: catalog.models[0], modelId: 'neon', efforts: ['low', 'medium', 'high', 'xhigh'], effort: 'xhigh' })
    expect(resolveModel(catalog, { effort: 'xhigh' }).effort).toBeUndefined()
    expect(resolveModel(catalog, { model: 'none', effort: 'high' }).effort).toBeUndefined()
  })

  it('renders each selected model and passes all of its reasoning levels to the picker', () => {
    for (const model of catalog.models) {
      const element = picker({ model: model.id, effort: model.efforts.at(-1) }, () => {})
      expect(renderToStaticMarkup(element)).toContain(model.label)
      expect(element.props.models.find((entry) => entry.value === model.id)?.efforts?.map((entry) => entry.value)).toEqual(model.efforts)
      expect(element.props.effort).toBe(model.efforts.at(-1) ?? null)
    }
  })

  it('preserves compatible efforts, clears incompatible ones and saves an effort with its model', () => {
    const changed = vi.fn<(next: ModelChoice) => void>()
    picker({ effort: 'high' }, changed).props.onModel('neon')
    expect(changed).toHaveBeenLastCalledWith({ model: 'neon', effort: 'high' })
    picker({ model: 'neon', effort: 'xhigh' }, changed).props.onModel('flash')
    expect(changed).toHaveBeenLastCalledWith({ model: 'flash' })
    picker({ model: 'neon', effort: 'high' }, changed).props.onModel('none')
    expect(changed).toHaveBeenLastCalledWith({ model: 'none' })
    picker({ model: 'neon' }, changed).props.onEffort('xhigh')
    expect(changed).toHaveBeenLastCalledWith({ model: 'neon', effort: 'xhigh' })
    picker({}, changed).props.onEffort('high')
    expect(changed).toHaveBeenLastCalledWith({ model: 'flash', effort: 'high' })
  })

  it('shows a saved model the catalog no longer lists, so picking the default changes it', () => {
    const changed = vi.fn<(next: ModelChoice) => void>()
    const element = picker({ model: 'haiku', effort: 'medium' }, changed)
    expect(element.props.model).toBe('haiku')
    expect(element.props.effort).toBe('medium')
    expect(element.props.models[0]).toMatchObject({ value: 'haiku', label: 'haiku', efforts: [{ value: 'medium' }] })
    expect(renderToStaticMarkup(element)).toContain('haiku')
    element.props.onModel('flash')
    expect(changed).toHaveBeenLastCalledWith({ model: 'flash', effort: 'medium' })
    element.props.onEffort('medium')
    expect(changed).toHaveBeenLastCalledWith({ model: 'haiku', effort: 'medium' })
    expect(picker({ model: 'flash' }, changed).props.models.map((each) => each.value)).toEqual(['flash', 'neon', 'none'])
  })

  it('renders a restrained manual refresh button only when enabled', () => {
    const onRefresh = vi.fn()
    const plain = AgentModelPicker({ catalog, choice: { model: 'flash' }, onChange: () => {} })
    if (!isValidElement<ComponentProps<typeof ChatModelPicker>>(plain) || plain.type !== ChatModelPicker) throw new Error('expected bare ChatModelPicker without refresh')

    const withRefresh = AgentModelPicker({ catalog, choice: { model: 'flash' }, onChange: () => {}, size: 'field', onRefresh })
    const html = renderToStaticMarkup(withRefresh)
    expect(html).toContain('agent-model-picker-row')
    expect(html).toContain('aria-label="刷新模型列表"')
    expect(html).not.toContain('aria-busy="true"')

    setLocale('en')
    expect(renderToStaticMarkup(AgentModelPicker({ catalog, choice: { model: 'flash' }, onChange: () => {}, onRefresh }))).toContain('aria-label="Refresh models"')
    setLocale('zh-CN')

    const disabledHtml = renderToStaticMarkup(AgentModelPicker({ catalog, choice: { model: 'flash' }, onChange: () => {}, disabled: true, onRefresh }))
    expect(disabledHtml).not.toContain('agent-model-picker-row')
    expect(disabledHtml).not.toContain('刷新模型列表')

    // When catalog is empty/null, the picker stays disabled while the refresh button remains clickable,
    // and refreshing shows loading state with aria-busy.
    const emptyHtml = renderToStaticMarkup(AgentModelPicker({ catalog: null, choice: {}, onChange: () => {}, size: 'field', onRefresh }))
    expect(emptyHtml).toContain('agent-model-picker-row')
    expect(emptyHtml).toContain('Agent 默认模型')
    expect(emptyHtml).toContain('aria-label="刷新模型列表"')

    const refreshingEmptyHtml = renderToStaticMarkup(AgentModelPicker({ catalog: null, choice: {}, onChange: () => {}, size: 'field', onRefresh, refreshing: true }))
    expect(refreshingEmptyHtml).toContain('正在读取模型…')
    expect(refreshingEmptyHtml).toContain('aria-busy="true"')
    expect(refreshingEmptyHtml).toContain('aria-label="正在刷新模型列表…"')

    const failedHtml = renderToStaticMarkup(AgentModelPicker({ catalog, choice: { model: 'flash' }, onChange: () => {}, size: 'field', onRefresh, refreshFailed: true }))
    expect(failedHtml).toContain('aria-label="没能刷新模型列表，点击重试"')
    expect(failedHtml).toContain('data-tone="warning"')
    expect(renderToStaticMarkup(AgentModelPicker({ catalog, choice: { model: 'flash' }, onChange: () => {}, onRefresh, refreshFailed: true, refreshing: true }))).not.toContain('data-tone="warning"')
  })
})
