import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PluginData } from '../../core/src/plugin-data'
import { PluginHost } from '../../core/src/plugin-host'
import { PluginRateLimits } from '../../core/src/plugin-rate-limits'
import { pluginStorageMethods } from '../../core/src/plugin-storage'
import { PLUGIN_PROTOCOL_VERSION, PluginManifest, PluginMessage } from '../../protocol/src/plugin'
import { pluginRuntime, type PluginRegistration } from './plugin-runtime'
import { testPlugin } from './testing'

// The testing entry cannot import core, so what it refuses and stores is written twice. The same
// plugin makes the same calls of both here, and must be told the same.
let root = ''
beforeAll(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'antumi-sdk-testing-')) })
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

type Step = [method: string, params: unknown]
// Tells what each step of its page params was answered.
function plugin(access: object | undefined): PluginRegistration {
  return {
    manifest: { id: 'test.plugin', version: '1.0.0', engines: { antumi: '*' }, contributes: { pages: [{ id: 'main', label: 'Main', entry: 'page/index.html' }] }, entry: { runtime: 'node', main: 'main.mjs' }, ...(access ? { access } : {}) },
    pages: {
      main: {
        async steps(params, { host }) {
          const told: unknown[] = []
          for (const [method, given] of Array.isArray(params) ? params : []) {
            try { told.push(await Reflect.apply(host.call, undefined, [method, given])) } catch (error) { told.push(error instanceof Error ? { ...error, message: error.message } : error) }
          }
          return told
        }
      }
    }
  }
}

async function onCore(registration: PluginRegistration, steps: Step[]): Promise<unknown> {
  const host = new PluginHost()
  host.register(pluginStorageMethods(new PluginData(await mkdtemp(path.join(root, 'data-'))), new PluginRateLimits()))
  // Core refuses what nothing registered as unknown, before it looks at the scope.
  host.register({ 'tasks.list': async () => ({ tasks: [], total: 0 }), 'conversations.list': async () => ({ conversations: [], total: 0 }) })
  const caller = { manifest: PluginManifest.parse(registration.manifest), signal: new AbortController().signal }
  const messages: (typeof PluginMessage._output)[] = []
  const runtime = pluginRuntime(registration, {
    broken() { throw new Error('broken') },
    send(message) {
      messages.push(message)
      if (message.type === 'host') void host.call(caller, message.method, message.params).then((answer) => runtime.receive({ type: 'hostResult', id: message.id, ...answer }))
    }
  })
  await runtime.receive({ type: 'call', id: 'hello', method: 'handshake', params: { protocolVersion: PLUGIN_PROTOCOL_VERSION, features: ['host-api'] } })
  await runtime.receive({ type: 'call', id: 'call', method: 'page', params: { page: 'main', method: 'steps', params: steps } })
  runtime.close()
  const last = messages.at(-1)
  if (last?.type !== 'result') throw new Error(`Core side failed: ${JSON.stringify(last)}`)
  return JSON.parse(JSON.stringify(last.result)).result
}
const onTest = (registration: PluginRegistration, steps: Step[]) => testPlugin({ ...registration, answers: { 'tasks.list': () => ({ tasks: [], total: 0 }) } }).page('main', 'steps', steps)

describe('the testing host and core', () => {
  const set = (key: string, size: number): Step => ['storage.set', { key, value: 'x'.repeat(size) }]
  const calls: Step[] = [
    ['tasks.list', {}], ['tasks.list', { limit: 0 }], ['conversations.list', {}], ['tasks.nothing', {}], ['toString', {}],
    ['storage.get', { key: 'none' }], ['storage.set', { key: 'b', value: { a: [1, null] } }], ['storage.set', { key: 'a', value: null }],
    ['storage.get', { key: 'b' }], ['storage.get', { key: 'a' }], ['storage.keys', {}], ['storage.keys', { prefix: 'b' }], ['storage.delete', { key: 'a' }], ['storage.delete', { key: 'a' }],
    ['storage.set', { key: '', value: 1 }], set('large', 64 * 1024)
  ]
  it.each([
    ['with the scope', { antumi: [{ scope: 'tasks:read' }] }],
    ['with an empty access list', {}],
    ['with no access list', undefined]
  ])('answer alike %s', async (_name, access) => {
    const told = await onTest(plugin(access), calls)
    expect(told).toEqual(await onCore(plugin(access), calls))
    expect(told).toHaveLength(calls.length)
  })

  it('fill up at the same byte', async () => {
    // Sixteen keys of two bytes and values of two quotes: 65532 bytes of text each is 1 MiB exactly.
    const full = Array.from({ length: 16 }, (_, index) => set(String(index + 10), 65532))
    const steps: Step[] = [...full, ['storage.set', { key: 'k', value: 0 }], set('10', 65531), ['storage.set', { key: '', value: 0 }], ['storage.keys', {}], ['storage.delete', { key: '11' }], ['storage.set', { key: 'é', value: '✓' }], set('11', 65532)]
    const told = await onTest(plugin({}), steps)
    expect(told).toEqual(await onCore(plugin({}), steps))
    expect(told).toMatchObject({ 15: {}, 16: { code: 'storage-full' }, 22: { code: 'storage-full' } })
  })
})
