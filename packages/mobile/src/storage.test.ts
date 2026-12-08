import { beforeEach, expect, it, vi } from 'vitest'
import { getItemAsync, setItemAsync } from 'expo-secure-store'
import { DEFAULT_CONVERSATION_LIST, DEFAULT_TASK_LIST, loadSettings, saveSettings } from './storage'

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

it('keeps task filters per computer, with old and unknown values falling back on their own', async () => {
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ lock: true, taskLists: {
    pc: { status: 'review', project: '/work/app', assignee: 'agent:codex', sort: 'title' },
    newer: { status: 'future', project: '/x', assignee: 4, sort: 'size' }
  } }))
  const settings = await loadSettings()
  expect(settings.lock).toBe(true)
  expect(settings.taskLists?.pc).toEqual({ status: 'review', project: '/work/app', assignee: 'agent:codex', sort: 'title' })
  expect(settings.taskLists?.newer).toEqual({ ...DEFAULT_TASK_LIST, project: '/x' })
  expect(settings.taskLists?.old ?? DEFAULT_TASK_LIST).toEqual({ status: 'all', project: null, assignee: null, sort: 'updated' })
})

it('keeps the app lock when a saved list setting is one this version does not know', async () => {
  vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ lock: true, conversationLists: { pc: { view: 'agent', sort: 'size', folded: 'x' }, other: 3 } }))
  const settings = await loadSettings()
  expect(settings.lock).toBe(true)
  expect(settings.conversationLists?.pc).toEqual(DEFAULT_CONVERSATION_LIST)
})
