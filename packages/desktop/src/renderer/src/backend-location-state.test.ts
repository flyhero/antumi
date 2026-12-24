import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectedHost, HostKey } from '../../shared/backend-location'
import { canConnect, connectServer, isLastOn, switchHost, useBackendLocation } from './backend-location-state'

const bridge = vi.hoisted(() => ({ addServer: vi.fn(), editServer: vi.fn(), hostPlaces: vi.fn(), readHosts: vi.fn(), removeServer: vi.fn(), setHostOn: vi.fn(), watchHosts: vi.fn() }))
vi.mock('./desktop-bridge', () => bridge)

const BOX: HostKey = 'ssh:dev@box'
const LOCAL: ConnectedHost = { key: 'local', location: { kind: 'local' }, name: null, on: true, state: 'up', problem: null, access: null, version: null, newer: false, mismatch: null, distro: null }
const SERVER: ConnectedHost = { ...LOCAL, key: BOX, location: { kind: 'ssh', host: 'dev@box' }, on: false, state: 'off' }

beforeEach(() => {
  useBackendLocation.setState({ ...useBackendLocation.getInitialState(), hosts: [LOCAL, SERVER] }, true)
  for (const call of Object.values(bridge)) call.mockReset()
})
afterEach(() => { vi.unstubAllGlobals() })

describe('changing the hosts', () => {
  it('asks what there is after a change, for a main that does not tell of it', async () => {
    vi.stubGlobal('window', { antumi: { platform: 'darwin' } })
    const starting = { ...SERVER, on: true, state: 'starting' as const }
    bridge.setHostOn.mockResolvedValue('done')
    bridge.readHosts.mockResolvedValue([LOCAL, starting])
    expect(await switchHost(BOX, true)).toBe('done')
    expect(bridge.setHostOn).toHaveBeenCalledWith(BOX, true)
    expect(useBackendLocation.getState()).toMatchObject({ hosts: [LOCAL, starting], movingTo: null })
  })

  it('says why one was not made, and keeps what it had where nobody answers', async () => {
    vi.stubGlobal('window', { antumi: { platform: 'darwin' } })
    bridge.addServer.mockResolvedValue('full')
    bridge.readHosts.mockResolvedValue(null)
    expect(await connectServer('dev@box', '')).toBe('full')
    expect(bridge.addServer).toHaveBeenCalledWith({ host: 'dev@box' })
    expect(useBackendLocation.getState().hosts).toEqual([LOCAL, SERVER])
  })

  it('covers the page while the one host there is moves, until it is replaced or the move did not land', async () => {
    vi.stubGlobal('window', { antumi: { platform: 'ohos' } })
    bridge.setHostOn.mockResolvedValue('done')
    bridge.readHosts.mockResolvedValue([{ ...LOCAL, on: false, state: 'off' }, { ...SERVER, on: true, state: 'up' }])
    await switchHost(BOX, true)
    expect(useBackendLocation.getState().movingTo).toBe(BOX)
    bridge.readHosts.mockResolvedValue([LOCAL, { ...SERVER, state: 'failed', problem: { kind: 'ssh-auth', detail: '' } }])
    await switchHost(BOX, true)
    expect(useBackendLocation.getState().movingTo).toBeNull()
  })
})

it('keeps the last host on, whichever it is', () => {
  expect(isLastOn([LOCAL, SERVER], LOCAL)).toBe(true)
  expect(isLastOn([LOCAL, SERVER], SERVER)).toBe(false)
  expect(isLastOn([LOCAL, { ...SERVER, on: true }], LOCAL)).toBe(false)
})

it('connects to a distro only where it is known to be WSL 2', () => {
  const distro = (version: 1 | 2 | null): ConnectedHost => ({ ...SERVER, key: 'wsl:U', location: { kind: 'wsl', distro: 'U' }, distro: version && { version, isDefault: false } })
  expect([distro(2), distro(1), distro(null), SERVER].map(canConnect)).toEqual([true, false, false, true])
})
