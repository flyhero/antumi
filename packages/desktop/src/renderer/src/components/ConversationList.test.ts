import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import { usePreferences } from '../preferences'
import { PROJECT_COLORS } from '../project-colors'
import { MenuCheckboxItem, MenuItem, MenuRadioItem, MenuSubmenu } from './ContextMenu'
import { ArchiveMenu, ProjectContextMenu } from './ConversationList'
import { metaProjects } from './ConversationListRow'
import { insideTestHost, TEST_HOST } from '../test-host'
import { DEFAULT_HOST_PREFERENCES, useHostPreferences } from '../host-preferences'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return { ...actual, useState: <T>(initial: T) => [initial, vi.fn()] }
})

vi.mock('../preferences', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../preferences')>()
  return {
    ...actual,
    usePreferences: Object.assign(
      <T>(selector: (state: ReturnType<typeof actual.usePreferences.getState>) => T) => selector(actual.usePreferences.getState()),
      actual.usePreferences
    )
  }
})

vi.mock('../host-preferences', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../host-preferences')>()
  const of = actual.useHostPreferences.of
  return { ...actual, useHostPreferences: Object.assign(<T>(selector: (state: ReturnType<ReturnType<typeof of>['getState']>) => T) => selector(of('local').getState()), { of }) }
})

function collect(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out)
  } else if (isValidElement<{ children?: ReactNode }>(node)) {
    out.push(node)
    collect(node.props.children, out)
  }
  return out
}

beforeEach(() => {
  setLocale('zh-CN')
  usePreferences.setState(usePreferences.getInitialState(), true)
  useHostPreferences.of(TEST_HOST).setState(DEFAULT_HOST_PREFERENCES, true)
})

describe('metaProjects', () => {
  it('leaves the primary project to its heading, naming only the others it reaches', () => {
    expect(metaProjects(TEST_HOST, ['/code/antumi', '/code/orca', '/code/multica'], true)).toBe('+orca、multica')
    expect(metaProjects(TEST_HOST, ['/code/antumi'], true)).toBeNull()
    expect(metaProjects(TEST_HOST, [], true)).toBeNull()
    expect(metaProjects(TEST_HOST, ['/code/antumi', '/code/orca'], false)).toBe('antumi、orca')
    expect(metaProjects(TEST_HOST, [], false)).toBe('无项目')
  })
})

describe('ArchiveMenu', () => {
  it('offers only automatic sorts directly, leaving the main order alone', () => {
    usePreferences.setState({ conversationSort: 'manual' })
    const onClose = vi.fn()
    const items = collect(ArchiveMenu({ at: { x: 10, y: 20 }, trigger: null, sortBy: 'recent', onClose }))
    const radios = items.filter((node): node is ReactElement<ComponentProps<typeof MenuRadioItem>> => node.type === MenuRadioItem)
    expect(items.some((node) => node.type === MenuSubmenu || node.type === MenuCheckboxItem)).toBe(false)
    expect(radios.map((node) => node.props.label)).toEqual(['最近活动', '创建时间', '标题'])
    expect(radios.map((node) => node.props.checked)).toEqual([true, false, false])
    radios[2]?.props.onSelect()
    expect(usePreferences.getState()).toMatchObject({ conversationSort: 'manual', archivedConversationSort: 'title' })
    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe('ProjectContextMenu', () => {
  it('offers project color choices alongside rename and updates preferences immediately', () => {
    const onRename = vi.fn()
    const onClose = vi.fn()
    const render = () => insideTestHost(() => ProjectContextMenu({ path: '/code/antumi/', name: 'antumi', at: { x: 10, y: 20 }, conversations: [], onRename, onClose }))

    const items = collect(render())
    const rename = items.find((node): node is ReactElement<ComponentProps<typeof MenuItem>> => node.type === MenuItem)
    const submenu = items.find((node): node is ReactElement<ComponentProps<typeof MenuSubmenu>> => node.type === MenuSubmenu)
    const radios = items.filter((node): node is ReactElement<ComponentProps<typeof MenuRadioItem>> => node.type === MenuRadioItem)

    expect(rename?.props.label).toBe('重命名项目')
    expect(submenu?.props.label).toBe('项目颜色')
    expect(submenu?.props.value).toBe('默认颜色')
    expect(radios).toHaveLength(PROJECT_COLORS.length + 1)
    expect(radios[0]?.props.label).toBe('默认颜色')
    expect(radios[0]?.props.checked).toBe(true)

    const purple = radios.find((node) => node.props.label === '紫色')
    purple?.props.onSelect()
    expect(useHostPreferences.of(TEST_HOST).getState().projectColors).toEqual({ '/code/antumi': 'purple' })
    expect(onClose).toHaveBeenCalledTimes(1)

    const updated = collect(render())
    const updatedSubmenu = updated.find((node): node is ReactElement<ComponentProps<typeof MenuSubmenu>> => node.type === MenuSubmenu)
    const updatedRadios = updated.filter((node): node is ReactElement<ComponentProps<typeof MenuRadioItem>> => node.type === MenuRadioItem)
    expect(updatedSubmenu?.props.value).toBe('紫色')
    expect(updatedRadios.find((node) => node.props.label === '紫色')?.props.checked).toBe(true)

    updatedRadios[0]?.props.onSelect()
    expect(useHostPreferences.of(TEST_HOST).getState().projectColors).toEqual({})
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
