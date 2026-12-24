import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLUGIN_CHECKINS_READ, PLUGIN_CHECKINS_SINCE, PLUGIN_QUOTAS_READ, type PluginCheckin, type PluginManifest } from '@antumi/protocol'
import type { PluginCheckins } from './plugin-checkins'
import { pluginFixture, systemFixture } from './plugin-fixtures'
import { PluginProcess } from './plugin-process'
import { pluginFeatureReady, type PluginRpcParts } from './plugin-rpc-handlers'
import { serviceDay } from './service-day'

const ID = 'demo.plan'
const today = () => serviceDay(Date.now(), 'UTC')
const FEATURES = ['quota', 'checkinInspect', 'checkinClaim']
const behavior = (changes: Record<string, unknown> = {}) => ({
  features: FEATURES, quota: { subject: 'user-1234', wallet: { balance: '$7' } }, checkin: { subject: 'user-1234', state: 'available', streakDays: 6 },
  claim: { state: 'claimed', subject: 'user-1234', reward: { amount: 200, unit: 'pts' } }, ...changes
})
const extra = { engines: { antumi: `>=${PLUGIN_CHECKINS_SINCE} <1.0.0` }, contributes: { quotas: [{ id: 'plan', title: 'Plan' }], checkins: [{ id: 'daily', target: { quota: 'plan' }, timeZone: 'UTC' }] } }

// The day's last two minutes take no claims; these run on the real clock.
const nearMidnight = () => serviceDay(Date.now() + 3 * 60_000, 'UTC') !== today()

describe.skipIf(nearMidnight())('check-ins through real plugin processes', () => {
  let root: string
  let backend: Awaited<ReturnType<typeof systemFixture>>
  let checkins: Pick<PluginCheckins, 'list' | 'set' | 'inspect' | 'claim'>
  let heard: string[]
  const client = { reads: new Set([PLUGIN_QUOTAS_READ, PLUGIN_CHECKINS_READ]), notify: (method: string, params: unknown) => { heard.push(`${method} ${JSON.stringify(params)}`) } }
  const open = async () => {
    // Only what pluginReaders asks of a connection is used here.
    backend = await systemFixture(root, () => {}, PLUGIN_CHECKINS_SINCE, () => { const clients: never[] = []; Reflect.apply(Array.prototype.push, clients, [client]); return clients })
    checkins = backend.checkins
    backend.system.quotas.start()
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-checkins-process-'))
    heard = []
    await open()
  })
  afterEach(async () => { await backend.close(); await rm(root, { recursive: true, force: true }) })

  const installed = (file: string, version = '1.0.0') => path.join(root, 'plugins', ID, version, file)
  const behave = (changes: Record<string, unknown>) => writeFile(installed('behavior.json'), JSON.stringify(behavior(changes)))
  const calls = async (method?: string) => (await readFile(installed('calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line): { method: string; params: Record<string, unknown> } => JSON.parse(line)).filter((call) => !method || call.method === method)
  const install = async (version = '1.0.0', changes: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => {
    const from = path.join(root, `input-${version}`)
    await pluginFixture(from, { id: ID, version, source: null, behavior: behavior(changes), extra: { ...extra, ...more } })
    const info = await backend.plugins.install({ kind: 'local', path: from })
    await vi.waitFor(() => expect(checkins.list()[0]?.identity).toBeDefined())
    return info
  }
  const shown = (): PluginCheckin => { const [first] = checkins.list(); if (!first) throw new Error('no check-in'); return first }
  const on = () => checkins.set(ID, 'daily', 'manual', shown().revision)
  const claim = () => checkins.claim(ID, 'daily', shown().revision, crypto.randomUUID())

  it('claims through the plugin once, naming the account and the day, and tells clients neither the account nor a stale pair', async () => {
    expect((await install()).checkins).toEqual([{ id: 'daily', target: { quota: 'plan' }, timeZone: 'UTC' }])
    // Installed, turned on and read: nothing asked of its check-in.
    expect((await calls()).map(({ method }) => method)).toEqual(['quota'])
    expect(await on()).toMatchObject({ phase: 'available' })
    await behave({ claimDelay: 200 })
    const claiming = claim()
    await vi.waitFor(async () => expect(await calls('checkinClaim')).toHaveLength(1))
    await behave({ checkin: { subject: 'user-1234', state: 'done', message: 'Hello user-1234' } })
    expect(await claiming).toMatchObject({ phase: 'done', reward: { amount: 200, unit: 'pts' }, message: 'Hello •••' })
    expect((await calls('checkinClaim'))[0]?.params).toMatchObject({ id: 'daily', expectedSubject: 'user-1234', expectedDay: today() })
    await vi.waitFor(async () => expect(await calls('quota')).toHaveLength(2))
    expect(heard.some((text) => text.startsWith('plugins.checkinsChanged'))).toBe(true)
    expect(heard.join()).not.toContain('user-1234')
    expect(backend.plugins.runs(ID).runs.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['checkinInspect', 'checkinClaim', 'quota']))
    await claim()
    expect(await calls('checkinClaim')).toHaveLength(1)
  })

  it('leaves a claim whose process died unconfirmed, and never sends another, after a restart included', async () => {
    await install()
    await on()
    await behave({ claimMode: 'crash' })
    expect((await claim()).phase).toBe('pending')
    await backend.close()
    await open()
    await vi.waitFor(() => expect(shown().phase).toBe('pending'))
    await claim()
    expect(await calls('checkinClaim')).toHaveLength(1)
  })

  it('ends a claim when its plugin is turned off, and remembers it', async () => {
    await install()
    await on()
    await behave({ claimMode: 'hang' })
    const claiming = claim()
    await vi.waitFor(async () => expect(await calls('checkinClaim')).toHaveLength(1))
    await backend.plugins.setEnabled(ID, false)
    await claiming
    expect(checkins.list()).toEqual([])
    await backend.plugins.setEnabled(ID, true)
    await vi.waitFor(() => expect(shown().phase).toBe('pending'))
  })

  it('leaves out one whose SDK does not answer check-ins, keeping its quota', async () => {
    const from = path.join(root, 'old-sdk')
    await pluginFixture(from, { id: ID, source: null, behavior: behavior({ features: ['quota'] }), extra })
    await backend.plugins.install({ kind: 'local', path: from })
    await vi.waitFor(() => expect(heard.some((text) => text.includes('$7'))).toBe(true))
    expect(checkins.list()).toEqual([])
  })

  it('keeps the consent through a plain update, and asks again when the new version reaches further', async () => {
    await install()
    await on()
    await install('1.0.1')
    expect(shown().phase).toBe('unchecked')
    const from = path.join(root, 'input-1.0.2')
    await pluginFixture(from, { id: ID, version: '1.0.2', source: null, behavior: behavior(), extra: { ...extra, access: { network: ['https://other.example.com'] } } })
    // Accepting what the update reaches is not agreeing to check in with it.
    const { added } = await backend.plugins.inspect({ kind: 'local', path: from })
    await backend.plugins.install({ kind: 'local', path: from }, false, { id: ID, version: '1.0.2', added })
    await vi.waitFor(() => expect(shown()).toMatchObject({ phase: 'changed', changed: 'declaration' }))
    await expect(checkins.inspect(ID, 'daily')).rejects.toMatchObject({ reason: 'checkin-off' })
    await backend.plugins.uninstall(ID)
    await vi.waitFor(async () => expect(JSON.parse(await readFile(path.join(root, 'plugin-checkins.json'), 'utf8')).links).toEqual([]))
  })

  it('refuses a package that would fit an Antumi without check-ins, however it got there', async () => {
    const loose = path.join(root, 'loose')
    await pluginFixture(loose, { id: ID, source: null, behavior: behavior(), extra: { contributes: { quotas: extra.contributes.quotas } } })
    const manifest: PluginManifest = JSON.parse(await readFile(path.join(loose, 'manifest.json'), 'utf8'))
    const declared = JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, checkins: extra.contributes.checkins } })
    // As an older Antumi leaves it: the record without the check-in, the package with it.
    await backend.plugins.install({ kind: 'local', path: loose })
    await writeFile(installed('manifest.json'), declared)
    await backend.close()
    await open()
    expect(backend.plugins.list()[0]).toMatchObject({ problem: expect.stringContaining(PLUGIN_CHECKINS_SINCE), manifestRecovery: 'reinstall' })
    expect(checkins.list()).toEqual([])
    await writeFile(path.join(loose, 'manifest.json'), declared)
    await expect(backend.plugins.install({ kind: 'local', path: loose })).rejects.toThrow(PLUGIN_CHECKINS_SINCE)
  })

  it('is offered to clients only where core has it', () => {
    const parts: PluginRpcParts = { checkins: { list: () => [], set: async () => shown(), inspect: async () => shown(), claim: async () => shown() } }
    expect(pluginFeatureReady('plugin-checkins', backend.plugins, parts)).toBe(true)
    expect(pluginFeatureReady('plugin-checkins', backend.plugins, {})).toBe(false)
  })
})

describe('the gate before a claim is sent', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'antumi-plugin-gate-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })
  const params = () => ({ id: 'daily', expectedSubject: 'user-1234', expectedDay: today(), attemptId: crypto.randomUUID(), context: { settings: {}, secrets: {}, locale: 'en' as const, dataDir: root } })
  const process = async (changes: Record<string, unknown> = {}) => new PluginProcess(await pluginFixture(root, { id: ID, source: null, behavior: behavior(changes), extra }), path.join(root, 'main.mjs'), undefined, () => {})
  const logged = () => readFile(path.join(root, 'calls.log'), 'utf8').catch(() => '')

  it('writes nothing when it is refused, or the call ended while it was asked', async () => {
    const plugin = await process()
    const sending = vi.fn()
    await expect(plugin.call('checkinClaim', params(), undefined, undefined, undefined, undefined, { prepare: async () => { throw new Error('moved on') }, sending })).rejects.toThrow('moved on')
    const ended = new AbortController()
    await expect(plugin.call('checkinClaim', params(), ended.signal, undefined, undefined, undefined, { prepare: async () => { ended.abort(); await new Promise((resolve) => setTimeout(resolve, 100)) }, sending })).rejects.toThrow('取消')
    expect(sending).not.toHaveBeenCalled()
    expect(await logged()).toBe('')
  })

  it('is not asked of a plugin that does not get that far', async () => {
    const gate = { prepare: vi.fn(async () => {}), sending: vi.fn() }
    for (const changes of [{ badHandshake: true }, { features: ['quota', 'checkinInspect'] }]) await expect((await process(changes)).call('checkinClaim', params(), undefined, undefined, undefined, undefined, gate)).rejects.toThrow()
    expect([gate.prepare, gate.sending].map((each) => each.mock.calls.length)).toEqual([0, 0])
  })

  it('is told of the sending before the plugin has the message', async () => {
    let before = 'unset'
    const order: string[] = []
    const plugin = await process()
    const receipt = await plugin.call('checkinClaim', params(), undefined, undefined, undefined, undefined, { prepare: async () => { before = await logged(); order.push('prepare') }, sending: () => { order.push('sending') } })
    expect(receipt.state).toBe('claimed')
    expect([before, order]).toEqual(['', ['prepare', 'sending']])
  })
})
