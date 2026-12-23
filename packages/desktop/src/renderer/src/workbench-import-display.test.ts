import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { WorkbenchProject } from '@antumi/protocol'
import { WorkbenchProjectGroup } from './components/WorkbenchImportSettings'

const project: WorkbenchProject = { path: '/code/app', name: 'app', status: 'new', setup: { command: 'pnpm i', variables: [], problem: null }, sessions: [] }
const render = (shown: WorkbenchProject, chosen: string[] = []) => renderToStaticMarkup(createElement(WorkbenchProjectGroup, { project: shown, chosen: new Set(chosen), busy: false, expanded: true, toggle: () => {}, onExpand: () => {} }))
const boxes = (html: string) => (html.match(/<input[^>]*>/g) ?? []).map((box) => ({ checked: box.includes('checked=""'), disabled: box.includes('disabled=""') }))

describe('a project in another tool', () => {
  it('ticks the project and its setup apart', () => {
    expect(boxes(render(project, ['project:/code/app']))).toEqual([{ checked: true, disabled: false }, { checked: false, disabled: false }])
  })
  it('offers neither a project already here nor a setup it would replace', () => {
    const html = render({ ...project, status: 'added', setup: { command: 'pnpm i', variables: [], problem: 'configured' } }, ['project:/code/app', 'setup:/code/app'])
    expect(boxes(html)).toEqual([{ checked: false, disabled: true }, { checked: false, disabled: true }])
    expect(html).toContain('项目里已有 setup')
  })
  it('names the variables a setup would find empty', () => {
    expect(render({ ...project, setup: { command: 'cp $ORCA_ROOT_PATH/.env .', variables: ['ORCA_ROOT_PATH'], problem: null } })).toContain('用到了 ORCA_ROOT_PATH')
  })
})
