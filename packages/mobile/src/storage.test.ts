import { beforeEach, expect, it, vi } from 'vitest'
import { getItemAsync, setItemAsync } from 'expo-secure-store'
import { DEFAULT_CONVERSATION_LIST, loadComputers, loadSettings, saveSettings } from './storage'

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1 }))
vi.mock('expo-file-system', () => ({ File: class {}, Paths: { document: '' } }))
beforeEach(() => vi.clearAllMocks())

it('loads settings saved before project views and preserves them on the next save', async () => {
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ lock: true, conversationAlerts: true }))
  const settings = await loadSettings()
  expect(settings.lock).toBe(true)
  expect(settings.conversationAlerts).toBe(true)
  expect(settings.conversationLists?.pc ?? DEFAULT_CONVERSATION_LIST).toEqual({ view: 'status', sort: 'recent', folded: [] })
  await saveSettings({ ...settings, conversationLists: { pc: { view: 'project', sort: 'created', folded: ['project:/work/app'] } } })
  vi.mocked(getItemAsync).mockResolvedValue(vi.mocked(setItemAsync).mock.calls[0]![1])
  expect(await loadSettings()).toMatchObject({ lock: true, conversationAlerts: true, conversationLists: { pc: { view: 'project', sort: 'created', folded: ['project:/work/app'] } } })
})

it('keeps the app lock when a saved list setting is one this version does not know', async () => {
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ lock: true, conversationLists: { pc: { view: 'agent', sort: 'size', folded: 'x' }, other: 3 } }))
  const settings = await loadSettings()
  expect(settings.lock).toBe(true)
  expect(settings.conversationLists?.pc).toEqual(DEFAULT_CONVERSATION_LIST)
})

it('keeps a saved SSH configuration and drops only a broken one', async () => {
  const base = { key: 'a', name: 'PC', port: 7820, hosts: [], deviceId: null, access: null, pairedAt: 1, lastOnlineAt: null }
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify([
    { ...base, key: 'good', ssh: { endpoint: { host: 'srv', username: 'u', auth: { kind: 'key', keyId: 'k1' } } } },
    { ...base, key: 'broken', ssh: { endpoint: {} } }
  ]))
  const computers = await loadComputers()
  expect(computers).toHaveLength(2)
  expect(computers[0]!.ssh?.endpoint.host).toBe('srv')
  expect(computers[0]!.ssh?.endpoint.port).toBe(22)
  expect(computers[0]!.ssh?.gatewayPort).toBe(7820)
  expect(computers[1]!.ssh).toBeUndefined()
})
