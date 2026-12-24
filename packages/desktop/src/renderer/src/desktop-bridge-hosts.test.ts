import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HostKey } from '../../shared/backend-location'

const SERVER = 'ssh:dev@box'
const HERE = { where: null, filesHere: true }
const THERE = { where: { kind: 'ssh', host: 'dev@box' }, filesHere: false }
const app = (id: string) => ({ id, name: id, kind: 'editor', icon: null })

const antumi = {
  backendAccess: vi.fn(async (host: HostKey): Promise<unknown> => host === 'local' ? HERE : host === SERVER ? THERE : null),
  openWithApps: vi.fn(async (host: HostKey) => [app(host === 'local' ? 'here' : 'there')]),
  revealFile: vi.fn(async () => null),
  trashNativeRuleFile: vi.fn(async () => null)
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubGlobal('window', { antumi })
})
afterEach(() => vi.unstubAllGlobals())

it('keeps where each host is apart', async () => {
  const { backendAccess, canRevealFile, canTrashNativeRuleFile, filesHere } = await import('./desktop-bridge')
  expect(await backendAccess(SERVER)).toEqual(THERE)
  expect(await backendAccess('local')).toEqual(HERE)
  expect([filesHere('local'), filesHere(SERVER)]).toEqual([true, false])
  expect([canRevealFile('local'), canRevealFile(SERVER)]).toEqual([true, false])
  expect([canTrashNativeRuleFile('local'), canTrashNativeRuleFile(SERVER)]).toEqual([true, false])
})

it('keeps what it knew of a host main no longer answers for', async () => {
  const { backendAccess } = await import('./desktop-bridge')
  await backendAccess(SERVER)
  antumi.backendAccess.mockResolvedValueOnce(null)
  expect(await backendAccess(SERVER)).toEqual(THERE)
})

it('asks once for the apps that open each host\'s files', async () => {
  const { installedOpenWithApps } = await import('./desktop-bridge')
  expect((await installedOpenWithApps('local')).map((each) => each.id)).toEqual(['here'])
  expect((await installedOpenWithApps(SERVER)).map((each) => each.id)).toEqual(['there'])
  await installedOpenWithApps('local')
  expect(antumi.openWithApps).toHaveBeenCalledTimes(2)
})
