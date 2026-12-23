import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginInfo, PluginRunLog } from '@antumi/protocol'
import { setLocale } from '../i18n'
import { runKind, runName } from '../plugin-runs-view'
import { PluginRunList } from './PluginRunsDialog'

vi.hoisted(() => {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('window', { antumi: undefined, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
})

const plugin: PluginInfo = {
  id: 'demo.source', version: '1.0.0', sources: [{ id: 'demo', name: 'Demo Tracker', settings: [] }], pages: [], enabled: true, versions: ['1.0.0'], origin: { kind: 'local', path: '/p' }, problem: null,
  commands: [{ id: 'go', title: 'Go now' }], quotas: [{ id: 'plan', title: 'Gateway plan' }], tools: [{ name: 'find_issue', title: '查询事项', description: '按编号查', translations: { en: { title: 'Find an issue' } } }]
}
const drawn = (log: PluginRunLog) => renderToStaticMarkup(createElement(PluginRunList, { log, plugin }))

describe('a plugin\'s run record', () => {
  beforeEach(() => setLocale('en'))
  afterEach(() => setLocale('zh-CN'))

  it('names a run as the interface does, and one it does not know as core does', () => {
    expect([runKind({ kind: 'list' }), runName({ kind: 'list', name: 'demo' }, plugin)]).toEqual(['Sync items', 'Demo Tracker'])
    expect(runName({ kind: 'command', name: 'go' }, plugin)).toBe('Go now')
    expect(runName({ kind: 'command', name: 'gone' }, plugin)).toBe('gone')
    expect(runName({ kind: 'event', name: 'task.created, later.event' }, plugin)).toContain('later.event')
    expect([runKind({ kind: 'tool' }), runName({ kind: 'tool', name: 'find_issue' }, plugin)]).toEqual(['Tool', 'Find an issue'])
    expect([runKind({ kind: 'quota' }), runName({ kind: 'quota', name: 'plan' }, plugin)]).toEqual(['Read quota', 'Gateway plan'])
    expect([runKind({ kind: 'from-later' }), runName({ kind: 'from-later', name: 'x' }, plugin), runName({ kind: 'context' }, plugin)]).toEqual(['from-later', 'x', null])
  })

  it('totals them, and opens those with an error or output to it', () => {
    const html = drawn({ totals: { runs: 12, failures: 1, durationMs: 3200 }, runs: [
      { kind: 'page', name: 'status', at: 2, durationMs: 1200, waitedMs: 300, outcome: 'failed', error: 'no <access>', output: ['one', 'two'] },
      { kind: 'view', name: 'side', at: 1, durationMs: 80, outcome: 'ok' }
    ] })
    expect(html).toContain('12 runs since Antumi’s backend started, 1 failed, 3.2s in total.')
    expect(html.match(/<details/g)).toHaveLength(1)
    expect(html).toContain('no &lt;access&gt;')
    expect(html).toContain('one\ntwo')
    expect(html).toContain('waited 0.3s')
  })

  it('says when there is nothing yet', () => {
    expect(drawn({ totals: { runs: 0, failures: 0, durationMs: 0 }, runs: [] })).toContain('has not run since')
  })
})
