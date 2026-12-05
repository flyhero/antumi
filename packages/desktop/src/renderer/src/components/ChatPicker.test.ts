import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
import { setLocale } from '../i18n'
import { ChatModelMenu, firstMatchingOption, matchesPickerSearch, PickerChoices, shouldSubmitPickerSearch, type ModelOption } from './ChatPicker'

const opus: ModelOption = {
  value: 'anthropic/claude-opus-4-6',
  label: 'Claude Opus',
  description: 'Deep reasoning model',
  suffix: '1M · 1x',
  efforts: [
    { value: 'low', label: '低' },
    { value: 'medium', label: '中' },
    { value: 'high', label: '高' }
  ]
}
const sonnet: ModelOption = {
  value: 'anthropic/claude-sonnet-4-6',
  label: 'Claude Sonnet',
  description: 'Balanced model',
  suffix: '200K',
  efforts: []
}
const deepseek: ModelOption = {
  value: 'deepseek/deepseek-reasoner',
  label: 'DeepSeek R1',
  description: '推理强化模型',
  efforts: []
}
const models: ModelOption[] = [opus, sonnet, deepseek]

beforeEach(() => setLocale('zh-CN'))

describe('matchesPickerSearch', () => {
  it('matches all options when the query is blank', () => {
    expect(models.filter((option) => matchesPickerSearch(option, ''))).toEqual(models)
    expect(models.filter((option) => matchesPickerSearch(option, '   '))).toEqual(models)
  })

  it('matches case-insensitively across label, model id, description and suffix with multi-term AND', () => {
    expect(matchesPickerSearch(opus, 'OPUS')).toBe(true)
    expect(matchesPickerSearch(opus, 'claude-opus-4-6')).toBe(true)
    expect(matchesPickerSearch(opus, 'anthropic 1m')).toBe(true)
    expect(matchesPickerSearch(opus, 'deep reasoning')).toBe(true)
    expect(matchesPickerSearch(deepseek, 'deepseek reasoner')).toBe(true)
    expect(matchesPickerSearch(deepseek, '推理')).toBe(true)
    expect(matchesPickerSearch(sonnet, 'opus')).toBe(false)
    expect(matchesPickerSearch(opus, 'claude mini')).toBe(false)
  })
})

describe('shouldSubmitPickerSearch', () => {
  it('submits on plain Enter and ignores IME composition or other keys', () => {
    expect(shouldSubmitPickerSearch({ key: 'Enter', isComposing: false, keyCode: 13 })).toBe(true)
    expect(shouldSubmitPickerSearch({ key: 'Enter', isComposing: true, keyCode: 13 })).toBe(false)
    expect(shouldSubmitPickerSearch({ key: 'Enter', isComposing: false, keyCode: 229 })).toBe(false)
    expect(shouldSubmitPickerSearch({ key: 'ArrowDown', isComposing: false, keyCode: 40 })).toBe(false)
  })
})

describe('firstMatchingOption', () => {
  it('does not pick blindly when the search query is blank', () => {
    expect(firstMatchingOption(models, '')).toBeUndefined()
    expect(firstMatchingOption(models, '   ')).toBeUndefined()
  })

  it('returns the first enabled option when filtered and undefined when all matches are disabled', () => {
    const disabledOpus: ModelOption = { ...opus, disabled: true }
    expect(firstMatchingOption([disabledOpus, sonnet], 'claude')).toBe(sonnet)
    expect(firstMatchingOption([disabledOpus], 'opus')).toBeUndefined()
    expect(firstMatchingOption([], 'opus')).toBeUndefined()
  })
})

describe('PickerChoices', () => {
  it('renders a fixed search header and dedicated scroll list when searchable, including the empty note', () => {
    const html = renderToStaticMarkup(createElement(PickerChoices, {
      heading: '目标分支',
      options: [],
      value: null,
      search: { label: '搜索分支', empty: '没有匹配的分支' },
      onSelect: () => {}
    }))

    expect(html).toContain('<div class="chat-picker-header">')
    expect(html).toContain('data-menu-search=""')
    expect(html).toContain('placeholder="搜索分支"')
    expect(html).toContain('</div><div class="chat-picker-scroll" data-menu-scroll="">')
    expect(html).toContain('<p class="menu-note">没有匹配的分支</p>')
  })
})

describe('ChatModelMenu', () => {
  it('renders a fixed search header above the scroll container and keeps efforts navigable in a sibling footer', () => {
    const html = renderToStaticMarkup(createElement(ChatModelMenu, {
      models,
      model: opus.value,
      effort: 'high',
      switching: null,
      efforts: opus.efforts,
      onPickModel: () => {},
      onEffort: () => {}
    }))

    expect(html).toContain('<div class="chat-picker-header">')
    expect(html).toContain('data-menu-search=""')
    expect(html).toContain('placeholder="搜索模型"')
    expect(html).toContain('</div><div class="chat-picker-scroll" data-menu-scroll="">')
    expect(html).toContain('Claude Opus')
    expect(html).toContain('Claude Sonnet')
    expect(html).toContain('</div><div class="chat-picker-efforts">')
    expect(html).toContain('<div class="chat-picker-chips" data-menu-group="">')
    expect(html).toContain('aria-checked="true" class="chat-picker-chip">高</button>')
    expect(html.indexOf('chat-picker-header')).toBeLessThan(html.indexOf('chat-picker-scroll'))
    expect(html.indexOf('chat-picker-scroll')).toBeLessThan(html.indexOf('chat-picker-efforts'))
  })

  it('omits the search input when only one model is offered', () => {
    const html = renderToStaticMarkup(createElement(ChatModelMenu, {
      models: [sonnet],
      model: sonnet.value,
      effort: null,
      switching: null,
      efforts: [],
      onPickModel: () => {},
      onEffort: () => {}
    }))

    expect(html).not.toContain('chat-picker-header')
    expect(html).not.toContain('data-menu-search')
    expect(html).toContain('<div class="chat-picker-scroll" data-menu-scroll="">')
    expect(html).toContain('Claude Sonnet')
    expect(html).not.toContain('chat-picker-efforts')
  })

  it('renders English search copy when locale is en', () => {
    setLocale('en')
    const html = renderToStaticMarkup(createElement(ChatModelMenu, {
      models,
      model: sonnet.value,
      effort: null,
      switching: null,
      efforts: [],
      onPickModel: () => {},
      onEffort: () => {}
    }))

    expect(html).toContain('placeholder="Search models"')
    expect(html).toContain('aria-label="Search models"')
  })
})
