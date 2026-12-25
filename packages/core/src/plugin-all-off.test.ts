import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginInfo } from '@antumi/protocol'
import type { PluginContributor } from './plugin-contributor'
import { backendService, packFixture, pluginFixture, systemFixture } from './plugin-fixtures'
import { PluginProcess } from './plugin-process'

const LOADED = { engines: { antumi: '>=0.23.4-beta.4' }, contributes: {
  commands: [{ id: 'go', title: 'Go' }], events: ['task.created'], schedules: [{ id: 'tick', every: 15 }], promptContext: { label: 'Tracker', match: { keywords: ['tracker'] } },
  memory: { label: 'Mem0' }, beforeTool: { label: 'Guard', match: { kinds: ['command'] } },
  views: [{ id: 'side', slot: 'panel', render: 'declarative', title: 'Side' }], mentions: [{ id: 'docs', label: 'Docs' }]
}, access: { antumi: ['tasks:read', 'conversations:read', 'conversations:content', 'conversations:send', 'tools:refuse'].map((scope) => ({ scope, reason: 'x' })) } }

const PAGES = [{ id: 'demo', label: 'Demo', entry: 'page/index.html' }]

describe('turning every plugin off', () => {
  let root: string
  const calls = vi.spyOn(PluginProcess.prototype, 'call')
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-all-off-')) })
  afterEach(async () => { calls.mockClear(); await rm(root, { recursive: true, force: true }) })

  const install = async (plugins: { install(source: { kind: 'local'; path: string }): Promise<PluginInfo> }, id: string, options: Parameters<typeof pluginFixture>[1] = {}) => {
    const input = path.join(root, 'input', id)
    await pluginFixture(input, { id, source: null, pages: PAGES, ...options })
    return plugins.install({ kind: 'local', path: input })
  }
  const flags = (list: readonly PluginInfo[]) => Object.fromEntries(list.map((plugin) => [plugin.id, [plugin.enabled, plugin.ownEnabled]]))

  it('stops them all, keeps each one\'s own switch across a restart, and brings them back', async () => {
    const first = await systemFixture(root, undefined, '0.23.4-beta.4')
    await install(first.plugins, 'demo.full', { source: 'demo', extra: LOADED, behavior: { features: ['context', 'memoryRecall', 'mention', 'beforeTool'] } })
    await install(first.plugins, 'demo.quiet')
    await first.plugins.setEnabled('demo.quiet', false)
    expect(first.plugins.eventTargets()).toHaveLength(1)
    expect(first.plugins.promptContextTargets()).toHaveLength(1)
    expect(first.plugins.memoryStore()).not.toBeNull()
    expect(first.plugins.beforeToolTargets()).toHaveLength(1)

    expect(await first.plugins.setAllOff(true)).toEqual({ allOff: true })
    expect(flags(first.plugins.list())).toEqual({ 'demo.full': [false, true], 'demo.quiet': [false, false] })
    await first.close()

    calls.mockClear()
    const listed: PluginInfo[][] = []
    const second = await systemFixture(root, (list) => listed.push(list), '0.23.4-beta.4')
    const { plugins, sources } = second
    expect(plugins.state()).toEqual({ allOff: true })
    expect(sources.list()).toEqual([])
    expect(plugins.eventTargets()).toEqual([])
    expect(plugins.promptContextTargets()).toEqual([])
    expect(plugins.memoryStore()).toBeNull()
    expect(plugins.beforeToolTargets()).toEqual([])
    const refused = { reason: 'plugins-all-off' }
    await expect(plugins.setEnabled('demo.quiet', true)).rejects.toMatchObject(refused)
    await expect(plugins.install({ kind: 'local', path: path.join(root, 'input/demo.quiet') })).rejects.toMatchObject(refused)
    for (const call of [plugins.pageCall('demo.full', 'demo', 'm', {}), plugins.command('demo.full', 'go', undefined), plugins.view('demo.full', 'side', undefined), plugins.mention('demo.full', { source: 'docs', action: 'search', query: 'a' })]) await expect(call).rejects.toThrow('所有插件都已停用')
    expect(calls).not.toHaveBeenCalled()

    expect(await plugins.setAllOff(false)).toEqual({})
    expect(flags(plugins.list())).toEqual({ 'demo.full': [true, undefined], 'demo.quiet': [false, undefined] })
    expect(flags(listed.at(-1) ?? [])).toEqual({ 'demo.full': [true, undefined], 'demo.quiet': [false, undefined] })
    expect(sources.list().map((source) => source.provider)).toEqual(['demo'])
    expect(plugins.eventTargets()).toHaveLength(1)
    expect(await plugins.pageCall('demo.full', 'demo', 'm', { a: 1 })).toEqual({ result: { a: 1 } })
    await second.close()
  })

  it('ends what is running when they are turned off', async () => {
    const { plugins, close } = await backendService(root)
    await install(plugins, 'demo.slow', { behavior: { delay: 60_000 } })
    const running = plugins.pageCall('demo.slow', 'demo', 'm', {}).catch((error: unknown) => error)
    await vi.waitFor(() => expect(calls.mock.calls.some(([method]) => method === 'page')).toBe(true))
    await plugins.setAllOff(true)
    expect(await running).toBeInstanceOf(Error)
    await close()
  })

  it('still lets one be turned off, set and uninstalled meanwhile', async () => {
    const { plugins, close } = await backendService(root)
    await install(plugins, 'demo.one', { extra: { contributes: { settings: [{ key: 'team', type: 'text', label: 'Team', required: false }] } } })
    await install(plugins, 'demo.two')
    await plugins.setAllOff(true)
    calls.mockClear()
    expect((await plugins.saveSettings('demo.one', { team: 'core' })).values).toEqual({ team: 'core' })
    expect(await plugins.setEnabled('demo.one', false)).toMatchObject({ enabled: false, ownEnabled: false })
    await plugins.uninstall('demo.two')
    expect(calls).not.toHaveBeenCalled()
    await plugins.setAllOff(false)
    expect(flags(plugins.list())).toEqual({ 'demo.one': [false, undefined] })
    await close()
  })

  it('brings the others back when one no longer loads', async () => {
    const { plugins, close } = await backendService(root)
    await install(plugins, 'demo.gone')
    await install(plugins, 'demo.fine')
    await plugins.setAllOff(true)
    await rm(path.join(root, 'plugins/demo.gone'), { recursive: true })
    await plugins.setAllOff(false)
    expect(plugins.list().map((plugin) => [plugin.id, plugin.enabled, plugin.problem === null])).toEqual([['demo.gone', true, false], ['demo.fine', true, true]])
    expect(plugins.eventTargets().map((target) => target.id)).toEqual(['demo.fine'])
    await close()
  })

  it('holds contributions and badges for the return instead of forgetting them', async () => {
    const seen: string[] = []
    const kept: PluginContributor = {
      kind: 'skill', apply: async () => { seen.push('apply'); return [] }, suspend: async () => { seen.push('suspend') },
      remove: async () => { seen.push('remove') }, retain: async (_installed, active) => { seen.push(`retain ${active.size}`) }
    }
    const first = await systemFixture(root)
    first.plugins.addContributor(kept)
    await packFixture(path.join(root, 'pack'))
    await first.plugins.install({ kind: 'local', path: path.join(root, 'pack') })
    await first.close()
    const badges = JSON.stringify({ version: 1, badges: [{ plugin: 'demo.pack', target: { kind: 'task', id: 't1' }, text: 'P1', tone: 'neutral', at: 1 }] })
    await writeFile(path.join(root, 'plugin-badges.json'), badges)

    const second = await systemFixture(root)
    second.plugins.addContributor(kept)
    await second.plugins.setAllOff(true)
    seen.length = 0
    await second.plugins.setAllOff(false)
    expect(seen).toEqual(['retain 1', 'apply'])
    await second.plugins.setAllOff(true)
    expect(seen).toEqual(['retain 1', 'apply', 'suspend'])
    await second.close()
    expect(await readFile(path.join(root, 'plugin-badges.json'), 'utf8')).toBe(badges)
  })

  it('leaves dev plugins off too, watching nothing', async () => {
    const watched: string[] = []
    const { plugins, close } = await backendService(root, { watch: (directory) => { watched.push(directory); return { close: () => { watched.pop() } } } })
    plugins.setDeveloperMode(true)
    const input = path.join(root, 'input/dev')
    await pluginFixture(input, { source: null, pages: PAGES })
    await plugins.installDev(input)
    expect(watched).toHaveLength(1)
    await plugins.setAllOff(true)
    expect(watched).toEqual([])
    calls.mockClear()
    await expect(plugins.installDev(input)).rejects.toMatchObject({ reason: 'plugins-all-off' })
    expect(await plugins.reloadDev('demo.source')).toMatchObject({ enabled: false })
    expect(calls).not.toHaveBeenCalled()
    await plugins.setAllOff(false)
    expect(watched).toHaveLength(1)
    expect(plugins.list()[0]).toMatchObject({ enabled: true, dev: true, problem: null })
    await close()
  })

  it('keeps the records readable by a core from before the switch', async () => {
    const { plugins, close } = await backendService(root)
    await install(plugins, 'demo.one')
    await plugins.setAllOff(true)
    const file = path.join(root, 'plugins/active.json')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    expect(saved).toMatchObject({ version: 1, allOff: true, plugins: [{ enabled: true }] })
    await plugins.setAllOff(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('allOff')
    await close()
  })

  it('stays as it was when the switch cannot be saved', async () => {
    const { plugins, close } = await backendService(root)
    await install(plugins, 'demo.one')
    const file = path.join(root, 'plugins/active.json')
    await rm(file)
    await mkdir(path.join(file, 'in-the-way'), { recursive: true })
    await expect(plugins.setAllOff(true)).rejects.toThrow()
    expect(plugins.state()).toEqual({})
    expect(plugins.list()[0]).toMatchObject({ enabled: true, problem: null })
    await close()
  })
})
