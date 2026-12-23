import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginInfo } from '@antumi/protocol'
import type { PluginContributor } from './plugin-contributor'
import { backendService, packFixture, pluginFixture, systemFixture } from './plugin-fixtures'
import { Rejection } from './rejection'

const DAMAGED = '{"version":1,"plugins":[{"mani'
const FILES: [string, string, 'broken' | 'newer'][] = [
  ['is not JSON', DAMAGED, 'broken'],
  ['has a shape no version wrote', '{"version":1,"plugins":{}}', 'broken'],
  ['was written by a newer version', '{"version":2,"plugins":{"demo.pack":{}}}', 'newer']
]

describe('a plugin records file that cannot be read', () => {
  let root: string
  let pointer: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-unreadable-'))
    pointer = path.join(root, 'plugins/active.json')
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

  const contributor = () => {
    const calls: string[] = []
    const kept: PluginContributor = {
      kind: 'skill', apply: async () => { calls.push('apply'); return [] }, suspend: async () => { calls.push('suspend') },
      remove: async () => { calls.push('remove') }, retain: async () => { calls.push('retain') }
    }
    return { calls, kept }
  }

  it.each(FILES)('starts with no plugins and says why when it %s, touching nothing', async (_name, text, cause) => {
    // Installed and then damaged: its files, a leftover of a crash and what the user chose are there.
    const first = await backendService(root)
    await packFixture(path.join(root, 'input'))
    await first.plugins.install({ kind: 'local', path: path.join(root, 'input') })
    await first.close()
    await mkdir(path.join(root, 'plugins/.install-left'))
    await writeFile(pointer, text)

    const told: PluginInfo[][] = []
    const { plugins, close } = await backendService(root, { sweepAfterMs: 0 }, (list) => told.push(list))
    try {
      const { calls, kept } = contributor()
      plugins.addContributor(kept)
      expect(plugins.state().unreadable).toMatchObject({ file: pointer, cause })
      expect(plugins.state().unreadable?.detail).toBeTruthy()
      const refusals: (() => unknown)[] = [
        () => plugins.list(), () => plugins.settings('demo.pack'), () => plugins.install({ kind: 'local', path: path.join(root, 'input') }), () => plugins.inspect({ kind: 'local', path: path.join(root, 'input') }),
        () => plugins.setEnabled('demo.pack', false), () => plugins.uninstall('demo.pack', true), () => plugins.saveSettings('demo.pack', {}), () => plugins.checkUpdates()
      ]
      for (const refused of refusals) {
        const error: unknown = await Promise.resolve().then(refused).catch((reason: unknown) => reason)
        expect(error).toBeInstanceOf(Rejection)
        expect(error).toMatchObject({ reason: 'plugins-unreadable', message: expect.stringContaining(pointer) })
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(calls).toEqual([])
      expect(told).toEqual([])
      expect(await readFile(pointer, 'utf8')).toBe(text)
      expect((await readdir(path.join(root, 'plugins'))).sort()).toEqual(['.install-left', 'active.json', 'demo.pack'])
    } finally { await close() }
    expect(await readFile(pointer, 'utf8')).toBe(text)
  })

  it('keeps badges, settings and data, all there once the file can be read again', async () => {
    const first = await systemFixture(root)
    const input = path.join(root, 'input')
    await pluginFixture(input, { source: null, pages: [{ id: 'demo', label: 'Demo', entry: 'page/index.html' }], extra: { contributes: { settings: [{ key: 'team', type: 'text', label: 'Team', required: false }] } } })
    await first.plugins.install({ kind: 'local', path: input })
    await first.plugins.saveSettings('demo.source', { team: 'core' })
    await mkdir(path.join(root, 'plugin-data'), { recursive: true })
    await writeFile(path.join(root, 'plugin-data/demo.source.txt'), 'kept')
    await first.close()
    const badges = JSON.stringify({ version: 1, badges: [{ plugin: 'demo.source', target: { kind: 'task', id: 't1' }, text: 'P1', tone: 'neutral', at: 1 }] })
    await writeFile(path.join(root, 'plugin-badges.json'), badges)
    const good = await readFile(pointer, 'utf8')
    const before = await Promise.all(['plugin-settings.json', 'plugin-badges.json', 'plugin-data/demo.source.txt'].map((file) => readFile(path.join(root, file), 'utf8')))

    await writeFile(pointer, DAMAGED)
    const listed = vi.fn()
    const second = await systemFixture(root, listed)
    second.plugins.refresh()
    await second.close()
    expect(listed).not.toHaveBeenCalled()
    expect(await Promise.all(['plugin-settings.json', 'plugin-badges.json', 'plugin-data/demo.source.txt'].map((file) => readFile(path.join(root, file), 'utf8')))).toEqual(before)

    await writeFile(pointer, good)
    const third = await systemFixture(root)
    expect(third.plugins.state()).toEqual({})
    expect(third.plugins.settings('demo.source').values).toEqual({ team: 'core' })
    await third.close()
    expect(await readFile(path.join(root, 'plugin-badges.json'), 'utf8')).toBe(badges)
  })

  it('reads a file naming an interface language it does not know', async () => {
    await mkdir(path.dirname(pointer), { recursive: true })
    await writeFile(pointer, JSON.stringify({ version: 1, plugins: [], owners: {}, locale: 'en', language: 'xx-unknown' }))
    const { plugins, close } = await backendService(root)
    expect(plugins.state()).toEqual({})
    expect(plugins.list()).toEqual([])
    await close()
  })
})
