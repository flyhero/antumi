import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PluginManifest } from '@antumi/protocol'
import { BREAKER_LIMIT } from './plugin-event-queue'
import { PluginEvents } from './plugin-events'
import { pluginFixture } from './plugin-fixtures'
import { PluginProcess } from './plugin-process'
import { MAX_BACKGROUND_PROCESSES, MAX_PLUGIN_PROCESSES, PluginNeverRan, PluginProcessSlots } from './plugin-process-slots'

const never = new AbortController().signal

describe('the slots every plugin process runs in', () => {
  it('leaves room for whoever is waiting however much runs in the background', async () => {
    const slots = new PluginProcessSlots()
    let started = 0
    for (let n = 0; n < MAX_BACKGROUND_PROCESSES + 3; n++) void slots.acquire('event', never).then(() => { started += 1 })
    await Promise.resolve()
    expect(started).toBe(MAX_BACKGROUND_PROCESSES)
    for (let n = MAX_BACKGROUND_PROCESSES; n < MAX_PLUGIN_PROCESSES; n++) await slots.acquire('page', never)
    let over = false
    void slots.acquire('view', never).then(() => { over = true })
    await Promise.resolve()
    expect(over).toBe(false)
    // A login is the user reading; it takes no slot and waits for none.
    await slots.acquire('login', never)
  })

  it('starts waited calls first, then the background in order, and counts a release once', async () => {
    const slots = new PluginProcessSlots(1, 1)
    const release = await slots.acquire('page', never)
    const order: string[] = []
    const next = (method: 'event' | 'list' | 'command', name: string) => slots.acquire(method, never).then((free) => { order.push(name); return free })
    const waiting = [next('event', 'event'), next('list', 'list'), next('command', 'command')]
    release()
    release()
    const command = await waiting[2]!
    expect(order).toEqual(['command'])
    command()
    ;(await waiting[0]!)()
    ;(await waiting[1]!)()
    expect(order).toEqual(['command', 'event', 'list'])
    await slots.acquire('page', never)
  })

  it('stops waiting when the call is cancelled or out of time, and lets the next one through', async () => {
    const slots = new PluginProcessSlots(1, 1)
    const release = await slots.acquire('page', never)
    const cancel = new AbortController()
    const cancelled = slots.acquire('page', cancel.signal)
    const late = slots.acquire('page', AbortSignal.timeout(20))
    const kept = slots.acquire('event', never)
    cancel.abort()
    await expect(cancelled).rejects.toThrow('插件调用已取消')
    await expect(late).rejects.toThrow('没有轮到')
    await expect(late).rejects.toBeInstanceOf(PluginNeverRan)
    release()
    await kept
  })
})

describe('plugin processes sharing slots', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-slots-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })
  const PAGES = [{ id: 'demo', label: 'Demo', entry: 'page/index.html' }]
  const context = { settings: {}, secrets: {}, locale: 'en' as const, dataDir: '/tmp' }
  const plugin = async (id: string, slots: PluginProcessSlots, behavior: Record<string, unknown> = {}) => {
    const directory = path.join(root, id)
    const manifest = await pluginFixture(directory, { id, source: null, pages: PAGES, behavior: { features: ['event', 'command'], ...behavior } })
    return { directory, runtime: new PluginProcess(manifest, path.join(directory, 'main.mjs'), undefined, () => {}, { slots }) }
  }
  const page = (runtime: PluginProcess, signal?: AbortSignal, host?: Parameters<PluginProcess['call']>[5]) => runtime.call('page', { page: 'demo', method: 'm', params: 1 }, signal, undefined, undefined, host)
  const event = (runtime: PluginProcess, signal?: AbortSignal) => runtime.call('event', { events: [{ name: 'plugin.installed', at: 1, data: {} }], context }, signal)

  it('runs one plugin after another\'s, giving the slot back after a failure too', async () => {
    const slots = new PluginProcessSlots(1, 1)
    const broken = await plugin('demo.broken', slots, { mode: 'crash' })
    const fine = await plugin('demo.fine', slots)
    const first = page(broken.runtime)
    const second = page(fine.runtime)
    await expect(first).rejects.toThrow('退出')
    await expect(second).resolves.toEqual({ result: 1 })
  })

  it('counts the wait against the call\'s own limit and never starts it', async () => {
    const slots = new PluginProcessSlots(1, 1)
    const hung = await plugin('demo.hung', slots, { mode: 'hang' })
    const eager = await plugin('demo.eager', slots)
    const holding = page(hung.runtime).catch(() => {})
    await expect(event(eager.runtime, AbortSignal.timeout(100))).rejects.toBeInstanceOf(PluginNeverRan)
    await expect(readFile(path.join(eager.directory, 'calls.log'))).rejects.toThrow()
    hung.runtime.stop()
    await holding
    await expect(page(eager.runtime)).resolves.toEqual({ result: 1 })
  })

  it('does not lock up when a call holding the only slot leads to another', async () => {
    const slots = new PluginProcessSlots(1, 1)
    const outer = await plugin('demo.outer', slots, { hostCalls: [{ method: 'tasks.create', params: {} }] })
    const inner = await plugin('demo.inner', slots)
    // As core does it: what the host call raises is queued, and runs once the slot is free.
    let queued: Promise<unknown> | undefined
    await page(outer.runtime, undefined, { methods: [], call: async () => { queued = event(inner.runtime); return { result: null } } })
    await expect(queued).resolves.toEqual({})
    // Even one that did wait ends at a limit, and the outer call goes on.
    const nested = await page(outer.runtime, undefined, { methods: [], call: async () => event(inner.runtime, AbortSignal.timeout(100)).then(() => ({ result: 'ran' }), () => ({ result: 'refused' })) })
    expect(JSON.stringify(nested)).toContain('refused')
  })

  it('counts no failure against a plugin whose event never got to run', async () => {
    const manifest = PluginManifest.parse({ id: 'demo.source', version: '1.0.0', engines: { antumi: '*' }, entry: { runtime: 'node', main: 'main.mjs' }, contributes: { events: ['plugin.installed'] } })
    let asked = 0
    const events = new PluginEvents({
      targets: () => [{ id: manifest.id, manifest, features: undefined }], manifestOf: () => manifest, deliverSchedule: async () => {}, changed: () => {},
      deliverEvents: async () => { asked += 1; throw new PluginNeverRan('timeout', 'full') }
    }, undefined, () => {})
    events.rebuild()
    for (let n = 0; n < BREAKER_LIMIT + 1; n++) {
      events.lifecycle('demo.source', 'plugin.installed', {})
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect([asked, events.paused('demo.source')]).toEqual([BREAKER_LIMIT + 1, null])
  })
})
