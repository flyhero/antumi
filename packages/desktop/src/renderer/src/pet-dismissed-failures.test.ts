import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation, WorkFailureNotice } from '@antumi/protocol'
import {
  conversationFailureKeys,
  crashFailureKey,
  dismissConversationFailure,
  dismissPetFailures,
  followDismissedPetFailures,
  useDismissedPetFailures,
  workFailureKey
} from './pet-dismissed-failures'

const chat = (id: string, patch: Partial<Conversation> = {}): Conversation => ({
  id, title: id, titleLocked: false, agent: 'claude', workspacePath: '/w', projectPaths: [],
  managedWorkspace: true, sessionId: null, createdAt: 1, updatedAt: 1, lastExit: null, taskId: null, ...patch
})

function stubStorage() {
  const data = new Map<string, string>()
  const storage: Storage = {
    get length() { return data.size },
    clear: () => { data.clear() },
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => { data.delete(key) },
    setItem: (key, value) => { data.set(key, value) }
  }
  vi.stubGlobal('localStorage', storage)
  return { data, storage }
}

beforeEach(() => {
  stubStorage()
  useDismissedPetFailures.setState({ keys: new Set() }, true)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('pet dismissed failures', () => {
  it('builds distinct failure keys for crashes, exit updates and live work failures', () => {
    const clean = chat('a', { sessionId: 's', lastExit: { code: 1, at: 10 } })
    const zero = chat('a', { sessionId: null, lastExit: { code: 0, at: 10 } })
    const firstCrash = chat('a', { sessionId: null, lastExit: { code: 1, at: 10 } })
    const secondCrash = chat('a', { sessionId: null, lastExit: { code: 1, at: 25 } })
    const wf: WorkFailureNotice = { id: 'wf-1', conversationId: 'a', kind: 'turn' }

    expect(crashFailureKey(clean)).toBeNull()
    expect(crashFailureKey(zero)).toBeNull()
    expect(crashFailureKey(firstCrash)).toBe('crash:a:10:1')
    expect(crashFailureKey(secondCrash)).toBe('crash:a:25:1')
    expect(crashFailureKey(firstCrash)).not.toBe(crashFailureKey(secondCrash))
    expect(workFailureKey(wf, 'a')).toBe('work:wf-1')
    expect(workFailureKey(wf, 'b')).toBeNull()
    expect(conversationFailureKeys(firstCrash, wf)).toEqual(['crash:a:10:1', 'work:wf-1'])
  })

  it('persists dismissals across windows, merges concurrent writes and caps stored history', () => {
    const crashed = chat('a', { lastExit: { code: 2, at: 100 } })
    const wf: WorkFailureNotice = { id: 'wf-9', conversationId: 'a', kind: 'turn' }
    dismissConversationFailure(crashed, wf)

    expect([...useDismissedPetFailures.getState().keys]).toEqual(['crash:a:100:2', 'work:wf-9'])
    expect(JSON.parse(localStorage.getItem('antumi.petDismissedFailures') ?? '[]')).toEqual(['crash:a:100:2', 'work:wf-9'])

    // Simulate another window persisting an entry before this window writes its next dismissal.
    localStorage.setItem('antumi.petDismissedFailures', JSON.stringify(['crash:a:100:2', 'work:wf-9', 'crash:other:50:1']))
    dismissPetFailures(['crash:b:200:1'])
    expect(useDismissedPetFailures.getState().keys.has('crash:other:50:1')).toBe(true)
    expect(useDismissedPetFailures.getState().keys.has('crash:b:200:1')).toBe(true)

    // Cap stored keys to prevent unbounded localStorage growth.
    const bulk = Array.from({ length: 240 }, (_, i) => `crash:bulk:${i}:1`)
    dismissPetFailures(bulk)
    const stored: string[] = JSON.parse(localStorage.getItem('antumi.petDismissedFailures') ?? '[]')
    expect(stored).toHaveLength(200)
    expect(stored[stored.length - 1]).toBe('crash:bulk:239:1')
    expect(stored.includes('crash:bulk:0:1')).toBe(false)
  })

  it('syncs dismissals from storage events between main window and standalone desktop pet window', () => {
    let listener: ((event: StorageEvent) => void) | null = null
    const remove = vi.fn()
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (event: StorageEvent) => void) => {
        if (type === 'storage') listener = fn
      },
      removeEventListener: remove
    })

    const stop = followDismissedPetFailures()
    expect(listener).not.toBeNull()

    localStorage.setItem('antumi.petDismissedFailures', JSON.stringify(['crash:synced:42:1']))
    if (listener) Reflect.apply(listener, null, [{ key: 'unrelated' }])
    expect(useDismissedPetFailures.getState().keys.has('crash:synced:42:1')).toBe(false)

    if (listener) Reflect.apply(listener, null, [{ key: 'antumi.petDismissedFailures' }])
    expect(useDismissedPetFailures.getState().keys.has('crash:synced:42:1')).toBe(true)

    localStorage.clear()
    if (listener) Reflect.apply(listener, null, [{ key: null }])
    expect(useDismissedPetFailures.getState().keys.size).toBe(0)

    stop()
    expect(remove).toHaveBeenCalledOnce()
  })
})
