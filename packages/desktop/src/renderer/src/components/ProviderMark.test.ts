import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
import type { ModelProvider } from '@antumi/protocol'
import { setLocale } from '../i18n'
import { ModelRoutePicker } from './ModelRoutePicker'
import { ProviderMark } from './ProviderMark'
import { providerOptions } from './ProviderPicker'

const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const provider = (changes: Partial<ModelProvider> = {}): ModelProvider => ({
  id: 'custom-1', name: 'Relay', preset: 'custom',
  anthropic: { baseUrl: 'https://relay.example.com/anthropic', auth: 'auth_token', env: {} }, openai: null,
  models: [{ id: 'm', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'm', smallModel: 'm', agents: ['claude'], hasKey: true, revision: 1, createdAt: 0, updatedAt: 0, ...changes
})

beforeEach(() => setLocale('zh-CN'))

describe('ProviderMark icons', () => {
  it('shows a custom icon, and falls back to the default + mark without one', () => {
    expect(renderToStaticMarkup(createElement(ProviderMark, { preset: 'custom' }))).toBe('<span class="provider-mark" data-vendor="custom" aria-hidden="true">+</span>')
    const withIcon = renderToStaticMarkup(createElement(ProviderMark, { preset: 'custom', icon: ICON }))
    expect(withIcon).toContain('data-vendor="custom"')
    expect(withIcon).toContain(`<img class="provider-logo provider-icon" src="${ICON}" alt="" draggable="false"/>`)
    expect(renderToStaticMarkup(createElement(ProviderMark, { preset: 'custom', icon: null }))).toContain('>+</span>')
  })

  it('falls back to the default + mark for an unsupported or unsafe icon', () => {
    const gif = 'data:image/gif;base64,R0lGODlh'
    const script = `data:image/svg+xml;base64,${Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64')}`
    for (const icon of [gif, script, 'https://example.com/icon.png']) {
      const html = renderToStaticMarkup(createElement(ProviderMark, { preset: 'custom', icon }))
      expect(html).toBe('<span class="provider-mark" data-vendor="custom" aria-hidden="true">+</span>')
      expect(html).not.toContain('<img')
    }
  })

  it('keeps the built-in logo for presets even when an icon is given', () => {
    const html = renderToStaticMarkup(createElement(ProviderMark, { preset: 'zhipu-glm-coding', icon: ICON }))
    expect(html).toContain('data-vendor="zhipu"')
    expect(html).not.toContain(ICON)
    expect(html).not.toContain('provider-icon')
  })

  it('gives each provider choice its mark in model selection', () => {
    const options = providerOptions('claude', [provider({ icon: ICON }), provider({ id: 'zhipu-1', name: '智谱', preset: 'zhipu-glm-coding', icon: ICON })], null)
    expect(options.map((option) => option.value)).toEqual(['', 'custom-1', 'zhipu-1'])
    const customIcon = renderToStaticMarkup(options[1]?.icon)
    expect(customIcon).toContain(`src="${ICON}"`)
    expect(customIcon).toContain('data-vendor="custom"')
    const presetIcon = renderToStaticMarkup(options[2]?.icon)
    expect(presetIcon).toContain('data-vendor="zhipu"')
    expect(presetIcon).not.toContain(ICON)
  })

  it('shows the picked provider mark on the route trigger beside the model', () => {
    const providers = providerOptions('claude', [provider({ icon: ICON }), provider({ id: 'other', name: 'Other', icon: 'data:image/svg+xml;base64,PHN2Zy8+' })], null)
    const html = renderToStaticMarkup(createElement(ModelRoutePicker, {
      agents: [{ value: 'claude', label: 'Claude Code', icon: createElement('span', null, 'C') }],
      agent: 'claude',
      providers,
      provider: 'custom-1',
      models: [{ value: 'm', label: 'Model', efforts: [] }],
      model: 'm',
      effort: null,
      onModel() {},
      onEffort() {}
    }))
    expect(html).toContain(`src="${ICON}"`)
    expect(html).toContain('Relay')
  })
})
