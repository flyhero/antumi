import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { closeNewTask, openNewTask } from '../window-store'
import { NewTaskDialog } from './NewTaskDialog'
import { renderToStaticMarkup, TEST_HOST } from '../test-host'

vi.mock('./MarkdownEditor', () => ({
  MarkdownEditor: ({ value }: { value: string }) => createElement('textarea', { defaultValue: value })
}))

afterEach(() => closeNewTask())

it('shows the task draft details in the editor', () => {
  const details = '先灰度，再全量。'
  openNewTask(TEST_HOST, { title: '上线计划', details, repos: [], agent: 'claude' })

  expect(renderToStaticMarkup(createElement(NewTaskDialog))).toContain(`<textarea>${details}</textarea>`)
})
