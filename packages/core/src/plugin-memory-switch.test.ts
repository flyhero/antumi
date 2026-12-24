import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backendService, pluginFixture, pluginZip } from './plugin-fixtures'

const SCOPES = ['conversations:content', 'conversations:send'].map((scope) => ({ scope }))
const KEY = [{ key: 'key', type: 'secret', label: 'Key', required: true }]
const command = { commands: [{ id: 'go', title: 'Go' }] }

describe('the one memory store that is on', () => {
  let root: string
  let backend: Awaited<ReturnType<typeof backendService>>
  let paused: string[]
  const open = () => backendService(root, { memory: { paused: (id) => paused.includes(id) ? { error: 'down', at: 1 } : null, reset() {} } }, undefined, '0.23.4-beta.4')
  beforeEach(async () => { paused = []; root = await mkdtemp(path.join(os.tmpdir(), 'antumi-memory-switch-')); backend = await open() })
  afterEach(async () => { await backend.close(); await rm(root, { recursive: true, force: true }) })

  const files = async (id: string, { version, contributes = { memory: { label: id } } }: { version?: string; contributes?: Record<string, unknown> } = {}) => {
    const from = path.join(root, `input-${id}`)
    await pluginFixture(from, { id, version, source: null, behavior: { features: ['memoryRecall'] }, extra: { engines: { antumi: '>=0.23.4-beta.4' }, access: { antumi: SCOPES }, contributes } })
    return from
  }
  const install = async (id: string, options?: Parameters<typeof files>[1]) => backend.plugins.install({ kind: 'local', path: await files(id, options) })
  const on = () => backend.plugins.list().filter((plugin) => plugin.ownEnabled ?? plugin.enabled).map(({ id }) => id)
  const store = () => backend.plugins.memoryStore()?.id ?? null
  const restart = async () => { await backend.close(); backend = await open() }

  it('changes when another is turned on, which turns it off in the same step and says so', async () => {
    const changed = vi.fn()
    await backend.close()
    backend = await backendService(root, {}, changed, '0.23.4-beta.4')
    expect(await install('b.one')).toMatchObject({ enabled: true })
    expect(await install('a.two')).toMatchObject({ enabled: false, memoryTurnsOff: 'b.one' })
    expect([on(), store()]).toEqual([['b.one'], 'b.one'])
    changed.mockClear()
    expect(await backend.plugins.setEnabled('a.two', true)).toMatchObject({ id: 'a.two', enabled: true, turnedOff: 'b.one' })
    expect([on(), store()]).toEqual([['a.two'], 'a.two'])
    for (const [list] of changed.mock.calls) expect(list.filter((plugin: { enabled: boolean }) => plugin.enabled)).toHaveLength(1)
    expect(backend.plugins.list().find(({ id }) => id === 'b.one')).toMatchObject({ enabled: false, memoryTurnsOff: 'a.two' })
    await restart()
    expect([on(), store()]).toEqual([['a.two'], 'a.two'])
    // Turned off with none in its place, and back on with nothing to turn off.
    expect(await backend.plugins.setEnabled('a.two', false)).not.toHaveProperty('turnedOff')
    expect([on(), store()]).toEqual([[], null])
    expect(backend.plugins.list().some((plugin) => plugin.memoryTurnsOff)).toBe(false)
    expect(await backend.plugins.setEnabled('b.one', true)).not.toHaveProperty('turnedOff')
  })

  it('is not displaced by one that is installed, however it comes', async () => {
    await install('m.on')
    await writeFile(path.join(root, 'b.zip'), pluginZip({ 'manifest.json': await readFile(path.join(await files('b.zip'), 'manifest.json'), 'utf8'), 'main.mjs': await readFile(path.join(root, 'input-b.zip', 'main.mjs'), 'utf8'), 'behavior.json': '{}' }))
    expect(await backend.plugins.install({ kind: 'local', path: path.join(root, 'b.zip') })).toMatchObject({ id: 'b.zip', enabled: false })
    backend.plugins.setDeveloperMode(true)
    expect(await backend.plugins.installDev(await files('c.dev'))).toMatchObject({ dev: true, enabled: false, memoryTurnsOff: 'm.on' })
    expect([on(), store()]).toEqual([['m.on'], 'm.on'])
    await restart()
    expect([on(), store()]).toEqual([['m.on'], 'm.on'])
  })

  it('leaves another plugin as it was, and turns off one updated into declaring memory', async () => {
    await install('m.on')
    expect(await install('a.plain', { contributes: command })).toMatchObject({ enabled: true })
    expect(await install('a.plain', { version: '1.0.1', contributes: { ...command, memory: { label: 'A' } } })).toMatchObject({ version: '1.0.1', enabled: false, memoryTurnsOff: 'm.on' })
    // Its own update leaves it on.
    expect(await install('m.on', { version: '1.0.1' })).toMatchObject({ version: '1.0.1', enabled: true })
    expect([on(), store()]).toEqual([['m.on'], 'm.on'])
  })

  it('is none while the one that is on lacks a setting, and nothing steps in', async () => {
    await install('b.unset', { contributes: { memory: { label: 'B' }, settings: KEY } })
    await install('a.ready')
    expect([on(), store()]).toEqual([['b.unset'], null])
    await backend.plugins.saveSettings('b.unset', { key: 'k' })
    expect(store()).toBe('b.unset')
    paused = ['b.unset']
    expect(on()).toEqual(['b.unset'])
  })

  it('is the first by id where two are found on at a start', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    await install('b.one')
    await install('a.two')
    await install('c.plain', { contributes: command })
    await backend.close()
    const file = path.join(root, 'plugins', 'active.json')
    const saved: { plugins: { enabled: boolean }[] } = JSON.parse(await readFile(file, 'utf8'))
    for (const record of saved.plugins) record.enabled = true
    await writeFile(file, JSON.stringify(saved))
    backend = await open()
    expect([on(), store()]).toEqual([['a.two', 'c.plain'], 'a.two'])
    expect(said).toHaveBeenCalledWith(expect.stringContaining('a.two stays on, turned off b.one'))
    said.mockClear()
    await restart()
    expect(on()).toEqual(['a.two', 'c.plain'])
    expect(said).not.toHaveBeenCalledWith(expect.stringContaining('only one memory store'))
    said.mockRestore()
  })

  it('is the same one after all plugins were turned off together and back', async () => {
    await install('b.one')
    await install('a.two')
    await backend.plugins.setAllOff(true)
    expect(store()).toBeNull()
    await restart()
    expect(on()).toEqual(['b.one'])
    await backend.plugins.setAllOff(false)
    expect([on(), store()]).toEqual([['b.one'], 'b.one'])
  })
})
