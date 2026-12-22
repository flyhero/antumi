import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MOBILE_METHODS } from '@antumi/protocol'
import { backendService, pluginFixture } from './plugin-fixtures'
import { PluginProcess } from './plugin-process'
import { PluginProcessSlots } from './plugin-process-slots'
import { masked, MAX_KEPT_BYTES, MAX_KEPT_RUNS, PluginRuns } from './plugin-runs'

const same = (text: string) => text

describe('masking secrets', () => {
  it('covers a value as written, in JSON, in a URL and line by line, the longest first', () => {
    expect(masked('key=abcdef12 other=abcdef', ['abcdef', 'abcdef12'])).toBe('key=••• other=•••')
    expect(masked('{"k":"a\\"b/c d"} ?k=a%22b%2Fc%20d', ['a"b/c d'])).toBe('{"k":"•••"} ?k=•••')
    expect(masked('read LINE-ONE then', ['LINE-ONE\nLINE-TWO'])).toBe('read ••• then')
  })

  it('leaves a value too short to be one alone', () => {
    expect(masked('a cat sat', ['a', 'cat', ''])).toBe('a cat sat')
  })
})

describe('what is kept of a plugin\'s calls', () => {
  it('counts them all and keeps the latest, bounded in number and size', () => {
    let now = 1000
    const runs = new PluginRuns(() => now)
    const run = (outcome: 'ok' | 'failed' | 'cancelled' | 'timeout', line?: string) => {
      const recording = runs.record('a.b', 'command', { id: 'go', context: { settings: {}, secrets: {}, locale: 'en', dataDir: '/d' } })
      now += 40
      recording.started()
      if (line) recording.line(line)
      now += 10
      recording.ended(outcome, outcome === 'ok' ? undefined : outcome, same)
    }
    for (const outcome of ['ok', 'failed', 'cancelled', 'timeout'] as const) run(outcome)
    expect(runs.read('a.b')).toMatchObject({ totals: { runs: 4, failures: 2, durationMs: 40 }, runs: [{ outcome: 'timeout', error: 'timeout' }, {}, {}, { kind: 'command', name: 'go', at: 1000, durationMs: 10, outcome: 'ok' }] })
    expect(runs.read('a.b').runs[3]).not.toHaveProperty('waitedMs')
    for (let n = 0; n < MAX_KEPT_RUNS + 5; n++) run('ok')
    expect(runs.read('a.b').runs).toHaveLength(MAX_KEPT_RUNS)
    for (let n = 0; n < 10; n++) run('ok', 'x'.repeat(MAX_KEPT_BYTES / 4))
    expect(runs.read('a.b').runs).toHaveLength(3)
    expect(runs.read('a.b').totals.runs).toBe(4 + MAX_KEPT_RUNS + 5 + 10)
    runs.forget('a.b')
    expect(runs.read('a.b')).toEqual({ totals: { runs: 0, failures: 0, durationMs: 0 }, runs: [] })
  })
})

describe('a plugin process\'s run record', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-runs-')) })
  afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })
  const PAGES = [{ id: 'demo', label: 'Demo', entry: 'page/index.html' }]
  const plugin = async (behavior: Record<string, unknown>, env: NodeJS.ProcessEnv = {}, slots?: PluginProcessSlots) => {
    const manifest = await pluginFixture(root, { pages: PAGES, behavior, env: ['DEMO_TOKEN'] })
    const runs = new PluginRuns()
    const logged: string[] = []
    return { runtime: new PluginProcess(manifest, path.join(root, 'main.mjs'), { ...process.env, ...env }, (line) => logged.push(line), { runs, slots, secrets: () => ['held-secret'] }), read: () => runs.read(manifest.id), logged }
  }
  const page = { page: 'demo', method: 'status', params: null }

  it('masks the secrets it was passed, holds and reads, in its lines, its error and core\'s log', async () => {
    const { runtime, read, logged } = await plugin({ stderr: `${'x'.repeat(490)}call-secret\nheld-secret env-secret\n`, pageError: 'refused for call-secret' }, { DEMO_TOKEN: 'env-secret' })
    await expect(runtime.call('page', { ...page, context: { settings: {}, secrets: { token: 'call-secret' }, locale: 'en', dataDir: '/d' } })).rejects.toThrow('call-secret')
    const output = [`${'x'.repeat(490)}•••`, '••• •••']
    expect(read().runs).toEqual([{ kind: 'page', name: 'status', at: expect.any(Number), durationMs: expect.any(Number), outcome: 'failed', error: 'refused for •••', output }])
    expect(logged).toEqual(output)
  })

  it('masks a source credential, and what a login learns', async () => {
    const { runtime, read } = await plugin({ stderr: 'using src-credential typed-answer\n' })
    await runtime.call('list', { source: 'demo', settings: {}, credential: { kind: 'token', payload: { token: 'src-credential' } } })
    await runtime.call('login', { source: 'demo', settings: {} }, undefined, { notify: () => {}, prompt: async () => 'typed-answer' })
    expect(read().runs.map((run) => [run.kind, run.name, run.output])).toEqual([['login', 'demo', ['using src-credential •••']], ['list', 'demo', ['using ••• typed-answer']]])
  })

  it('tells a timeout, a cancelled call and one that never got its turn apart', async () => {
    const { runtime, read } = await plugin({ mode: 'hang' }, {}, new PluginProcessSlots(1, 1))
    await expect(runtime.call('page', page, AbortSignal.timeout(300))).rejects.toThrow('超时')
    const cancel = new AbortController()
    const holding = runtime.call('page', page, cancel.signal).catch(() => {})
    await expect(runtime.call('page', page, AbortSignal.timeout(150))).rejects.toThrow('没有轮到')
    cancel.abort()
    await holding
    const { runs, totals } = read()
    expect(runs.map((run) => run.outcome)).toEqual(['cancelled', 'timeout', 'timeout'])
    expect(runs[1]).toMatchObject({ durationMs: 0, waitedMs: expect.any(Number) })
    expect(totals).toMatchObject({ runs: 3, failures: 2 })
  })

  it('is read for an installed plugin, kept while it is off and gone with it, and never from a phone', async () => {
    const { plugins, close } = await backendService(root)
    await pluginFixture(path.join(root, 'input'), { source: null, pages: PAGES, behavior: { stderr: 'token shh-secret\n' }, extra: { contributes: { settings: [{ key: 'token', type: 'secret', label: 'Token', required: false }] } } })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await plugins.install({ kind: 'local', path: path.join(root, 'input') })
    await plugins.saveSettings('demo.source', { token: 'shh-secret' })
    await plugins.pageCall('demo.source', 'demo', 'status', null)
    await plugins.setEnabled('demo.source', false)
    // Installing handshakes twice: as downloaded, then from where it is kept.
    expect(plugins.runs('demo.source')).toMatchObject({ totals: { runs: 3, failures: 0 }, runs: [{ kind: 'page', output: ['token •••'] }, { kind: 'handshake' }, { kind: 'handshake' }] })
    await plugins.uninstall('demo.source')
    expect(() => plugins.runs('demo.source')).toThrow('未安装')
    await plugins.install({ kind: 'local', path: path.join(root, 'input') })
    expect(plugins.runs('demo.source').totals.runs).toBe(2)
    await close()
    expect(Object.keys(MOBILE_METHODS)).not.toContain('plugins.runs')
  })
})
