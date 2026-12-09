import { beforeEach, expect, it, vi } from 'vitest'
import { getItemAsync } from 'expo-secure-store'
import { loadSettings } from './storage'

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
