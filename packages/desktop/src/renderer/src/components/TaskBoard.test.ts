import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { Task } from '@antumi/protocol'
import { useCore } from '../core-store'
import { usePreferences } from '../preferences'
import { TaskBoard } from './TaskBoard'

vi.hoisted(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})

vi.mock('zustand', async (original) => {
  const zustand = await original<typeof import('zustand')>()
  const make = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? make(initializer) : make }
})

const render = () => renderToStaticMarkup(createElement(TaskBoard))
const pending = Task.parse({
  id: 'pending', title: 'Build', details: '', status: 'pending', dependsOn: ['review'], agent: 'codex',
  repos: [{ path: '/demo/app', branch: null, worktreePath: null }], createdAt: 1, updatedAt: 2
})
const review = Task.parse({ ...pending, id: 'review', title: 'Review', status: 'review', dependsOn: [], repos: [], createdAt: 2 })

beforeEach(() => {
  usePreferences.setState(usePreferences.getInitialState(), true)
  useCore.setState({ tasks: { pending, review } })
})

it('starts on the board and keeps dependency lines there', () => {
  const html = render()
  expect(html).toContain('aria-checked="true">看板')
  expect(html).toContain('class="task-dependencies"')
  expect(html.match(/class="task-board-column"/g)).toHaveLength(4)
})

it('keeps quick add available on an empty board in each view', () => {
  useCore.setState({ tasks: {} })
  for (const taskBoardView of ['board', 'list', 'table', 'swimlanes'] as const) {
    usePreferences.setState({ taskBoardView })
    const html = render()
    expect(html.match(/class="task-quick-add-row"/g)).toHaveLength(1)
    expect(html).toContain('class="task-board-column-empty"')
    expect(html).not.toContain('data-task-id=')
  }
})

it.each([
  ['list', '列表', '<ul class="task-board-list"'],
  ['table', '表格', '<th scope="col">执行者</th>'],
  ['swimlanes', '泳道', '<th scope="row" title="/demo/app"']
] as const)('renders the same actionable tasks once in %s', (taskBoardView, label, content) => {
  usePreferences.setState({ taskBoardView })
  const html = render()
  expect(html).toContain(`aria-checked="true">${label}`)
  expect(html).toContain(content)
  expect(html).not.toContain('class="task-dependencies"')
  expect(html.match(/class="task-quick-add-row"/g)).toHaveLength(1)
  expect(html.match(/data-task-id="[^"]+"/g)).toEqual(['data-task-id="review"', 'data-task-id="pending"'])
  expect(html).toContain('等待依赖')
  expect(html).toContain('>接受</button>')
})
