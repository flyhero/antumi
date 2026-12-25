import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RpcConnection, WebAccessStatus } from '@antumi/protocol'

const core = vi.hoisted(() => ({ rpc: null as unknown }))
vi.mock('./hosts', async (load) => ({ ...await load<typeof import('./hosts')>(), coreOf: () => ({ getState: () => core, subscribe: vi.fn() }) }))

const missing: WebAccessStatus = { enabled: true, port: 7840, state: 'missing-files', error: null, origins: [], devices: [] }
const put = vi.fn()
let changed: (status: WebAccessStatus) => void
let call: ReturnType<typeof vi.fn>

async function start(status: WebAccessStatus) {
  call = vi.fn(async (method: string) => method === 'web.status' ? status : { ...status, state: 'running' })
  core.rpc = { features: ['web-access'], call, on: (_name: string, listener: (params: { status: WebAccessStatus }) => void) => { changed = (next) => listener({ status: next }) } } satisfies Partial<Record<keyof RpcConnection, unknown>>
  vi.stubGlobal('window', { antumi: { putWebFiles: put } })
  const { registerHost } = await import('./hosts')
  registerHost('local')
  const files = await import('./web-files')
  files.startWebFiles('local')
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith('web.status', {}))
  return files
}

beforeEach(() => { vi.resetModules() })
afterEach(() => {
  vi.unstubAllGlobals()
  put.mockReset()
})

it('sends this app\'s files to a backend that has none', async () => {
  put.mockResolvedValue({ path: '/home/dev/.antumi/web-files/1/renderer' })
  await start(missing)
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith('web.provideFiles', { path: '/home/dev/.antumi/web-files/1/renderer' }))
})

it('tries once, and says why it failed', async () => {
  put.mockResolvedValue({ error: 'No space left on device' })
  const { useWebFiles } = await start(missing)
  await vi.waitFor(() => expect(useWebFiles.of('local').getState()).toEqual({ sending: false, error: 'No space left on device' }))
  changed(missing)
  changed({ ...missing, port: 7841 })
  expect(put).toHaveBeenCalledOnce()
  // Turned off and on again is the user asking again.
  changed({ ...missing, enabled: false, state: 'off' })
  changed(missing)
  expect(put).toHaveBeenCalledTimes(2)
})

it('sends nothing while web access is off or running', async () => {
  await start({ ...missing, enabled: false, state: 'off' })
  changed({ ...missing, state: 'running' })
  expect(put).not.toHaveBeenCalled()
})
