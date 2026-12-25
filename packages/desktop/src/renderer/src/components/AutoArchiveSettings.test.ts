import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { useWindow } from '../window-store'
import { AutoArchiveSettings } from './AutoArchiveSettings'
import { testCore, renderToStaticMarkup } from '../test-host'

vi.mock('zustand', async (original) => {
  const actual = await original<typeof import('zustand')>()
  return { ...actual, create: <T>() => (initializer: StateCreator<T>) => {
    const store = actual.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})
const render = () => renderToStaticMarkup(createElement(AutoArchiveSettings))
beforeEach(() => { testCore.setState(testCore.getInitialState(), true); useWindow.setState(useWindow.getInitialState(), true) })

describe('auto-archive settings', () => {
  it('is hidden for older cores', () => {
    testCore.setState({ chatSettings: { promptSuggestions: true } })
    expect(render()).toBe('')
  })

  it('is off by default, with no days to pick', () => {
    testCore.setState({ chatSettings: { promptSuggestions: true, autoArchiveDays: null } })
    const html = render()
    expect(html).toContain('自动归档不活跃的会话')
    expect(html).toContain('置顶的会话、任务和群聊里的会话不归档')
    expect(html).not.toContain('多久没有活跃')
  })

  it('offers the days once on, with the chosen one selected', () => {
    testCore.setState({ chatSettings: { promptSuggestions: true, autoArchiveDays: 14 } })
    const html = render()
    expect(html).toContain('多久没有活跃')
    expect(html.match(/ 天</g)).toHaveLength(5)
    expect(html).toMatch(/aria-checked="true"[^>]*>14 天</)
  })
})
