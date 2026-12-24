import { createElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { EMPTY_WRITEBACK, createRpcClient, type RpcConnection, type WritebackRuleHints } from '@antumi/protocol'
import { useWindow } from './window-store'
import { SourceWritebackSettings } from './components/SourceWritebackSettings'
import { testCore, renderToStaticMarkup } from './test-host'

vi.mock('./core-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./core-store')>()
  const { coreOf } = await import('./hosts')
  return { ...actual, useCore: (selector: (state: import('./core-store').CoreState) => unknown) => selector(coreOf('local').getState()) }
})

beforeEach(() => {
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  const rpc: RpcConnection = { ...createRpcClient(() => {}), features: ['source-writeback-per-type'], close: () => {}, closed: new Promise(() => {}) }
  testCore.setState({ rpc })
})

it('lists configured and unconfigured types without a common rule editor', () => {
  const html = renderToStaticMarkup(createElement(SourceWritebackSettings, {
    provider: 'demo', instance: 'default', config: { ...EMPTY_WRITEBACK, start: { status: 'Old Common Status' } },
    types: [{ id: 'bug', label: '缺陷' }, { id: 'task', label: '任务' }, { id: 'pr', label: 'Pull Request', mode: 'off' }],
    lanes: [{ typeId: 'bug', name: '缺陷', mode: 'on', review: { status: 'Resolved', comment: true } }]
  }))
  expect(html).toContain('提交验收时 → Resolved')
  expect(html).toContain('未配置')
  expect(html).toContain('Pull Request')
  expect(html).toContain('不回写')
  expect(html).not.toContain('Old Common Status')
  expect(html).not.toContain('所有类型')
  expect(html).not.toContain('<details open')
})

it('keeps a configured type editable when the plugin no longer lists it, including its scope', () => {
  const html = renderToStaticMarkup(createElement(SourceWritebackSettings, {
    provider: 'demo', instance: 'default', config: EMPTY_WRITEBACK,
    lanes: [{ typeId: 'old', scopeId: 'APP', name: '旧类型', mode: 'on', start: { status: 'Doing' } }]
  }))
  expect(html).toContain('旧类型 · APP')
  expect(html).toContain('Doing')
})

it('explains why there is no editor when type information is unavailable', () => {
  const html = renderToStaticMarkup(createElement(SourceWritebackSettings, { provider: 'demo', instance: 'default', config: EMPTY_WRITEBACK }))
  expect(html).toContain('还没有可配置的事项类型')
  expect(html).not.toContain('开始执行时，状态改为')
})

it('offers asking on the issue, with who else may answer, only on a core and source that can', () => {
  const settings = (comments: boolean) => renderToStaticMarkup(createElement(SourceWritebackSettings, {
    provider: 'demo', instance: 'default', config: EMPTY_WRITEBACK, comments, types: [{ id: 'bug', label: '缺陷' }],
    options: { dryRun: false, sharedCounts: false, askOnIssue: true, responders: [{ id: 'u-42', name: 'Lead' }] }
  }))
  expect(settings(true)).not.toContain('缺信息时在事项上提问')
  const rpc: RpcConnection = { ...createRpcClient(() => {}), features: ['source-writeback-per-type', 'source-tracker-questions'], close: () => {}, closed: new Promise(() => {}) }
  testCore.setState({ rpc })
  const html = settings(true)
  expect(html).toContain('高级选项<span class="source-writeback-extra-note">在事项上提问</span>')
  expect(html).toMatch(/<input type="checkbox" checked=""\/>缺信息时在事项上提问/)
  expect(html).toContain('<span>Lead</span><span class="source-writeback-responder-id">u-42</span>')
  expect(html).toContain('aria-label="移除 Lead"')
  expect(html).toContain('placeholder="用户 ID"')
  // A tracker that takes no comments cannot be asked on.
  expect(settings(false)).not.toContain('缺信息时在事项上提问')
})

it('shows the custom status hint only when the lane has a stage that accepts custom statuses', () => {
  const render = (rules: WritebackRuleHints) => renderToStaticMarkup(createElement(SourceWritebackSettings, {
    provider: 'demo', instance: 'default', config: EMPTY_WRITEBACK,
    types: [{ id: 'issue', label: 'Issue', rules }],
    lanes: [{ typeId: 'issue', name: 'Issue', mode: 'on' }]
  }))
  const fixedPresets: WritebackRuleHints = {
    start: { presets: [{ value: 'in_progress', label: '进行中' }], custom: false },
    review: { presets: [{ value: 'review', label: '评审中' }], custom: false },
    done: false
  }
  expect(render(fixedPresets)).not.toContain('自己填的状态写平台上显示的名字')
  expect(render({ ...fixedPresets, done: { presets: [{ value: 'done', label: '已完成' }], custom: false } })).not.toContain('自己填的状态写平台上显示的名字')
  expect(render({ ...fixedPresets, review: false, done: false })).not.toContain('自己填的状态写平台上显示的名字')
  expect(render({ start: { custom: true, presets: [] }, review: false, done: false })).toContain('自己填的状态写平台上显示的名字')
  expect(render({ start: false, review: false, done: { custom: true, presets: [] } })).toContain('自己填的状态写平台上显示的名字')
})
