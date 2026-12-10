import { beforeEach, expect, it, vi } from 'vitest'
import { getItemAsync, setItemAsync } from 'expo-secure-store'
import { loadComputers, loadSettings, saveComputers } from './storage'

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1 }))
vi.mock('expo-file-system', () => ({ File: class {}, Paths: { document: '' } }))
beforeEach(() => vi.clearAllMocks())

it('keeps the app lock when settings carry a list setting this version no longer has', async () => {
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ lock: true, conversationAlerts: true, conversationLists: { pc: { view: 'project', sort: 'created', folded: [] } } }))
  const settings = await loadSettings()
  expect(settings.lock).toBe(true)
  expect(settings.conversationAlerts).toBe(true)
  expect(settings).not.toHaveProperty('conversationLists')
})

it('reads a palette or appearance this version does not know as the default, keeping the rest', async () => {
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ lock: true, palette: 'aurora', appearance: 'dim' }))
  const settings = await loadSettings()
  expect(settings.lock).toBe(true)
  expect(settings.palette).toBeUndefined()
  expect(settings.appearance).toBeUndefined()
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ palette: 'paper', appearance: 'dark' }))
  expect(await loadSettings()).toMatchObject({ palette: 'paper', appearance: 'dark' })
})

it('restores each tab’s project or All and reads older pairings with no filter', async () => {
  const pairing = { key: 'a', name: 'Computer', port: 8000, hosts: [], bridges: [], deviceId: null, access: null, pairedAt: 1, lastOnlineAt: null }
  const computers = [{ ...pairing, projectFilters: { conversations: '/work/app', tasks: null } }, { ...pairing, key: 'b' }]
  await saveComputers(computers)
  const [, saved] = vi.mocked(setItemAsync).mock.calls[0]!
  vi.mocked(getItemAsync).mockResolvedValueOnce(saved)
  expect(await loadComputers()).toEqual(computers)
})
