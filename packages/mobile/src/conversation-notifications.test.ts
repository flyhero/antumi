import { describe, expect, it, vi } from 'vitest'
import type { Conversation } from '@antumi/protocol'
import { ConversationNotifications, ConversationUpdates, samePairing, routeNotification } from './conversation-notifications'

function conversation(turn: 'idle' | 'running' | 'awaiting', requestId?: string): Conversation {
  return {
    id: 'conv', title: 'private title', titleLocked: false, agent: 'codex', workspacePath: '/private', projectPaths: [],
    managedWorkspace: false, sessionId: 'session', createdAt: 0, updatedAt: 0,
    chat: { turn, ...(requestId ? { request: { requestId, kind: 'approval' as const, tool: null, title: 'private command', decisions: [], open: 1 } } : {}) }
  }
}

describe('live conversation notifications', () => {
  it('silences snapshots and retry duplicates while notifying consecutive request IDs in awaiting', () => {
    const notifications = new ConversationNotifications()
    notifications.baseline('computer', conversation('awaiting', '1'))
    expect(notifications.changed('computer', conversation('awaiting', '1'), [])).toEqual([])
    expect(notifications.changed('computer', conversation('awaiting', '2'), [])).toEqual(['approval'])
    notifications.baseline('computer', conversation('awaiting', '2'))
    expect(notifications.changed('computer', conversation('awaiting', '2'), [])).toEqual([])
    expect(notifications.changed('other-computer', conversation('awaiting', '2'), [])).toEqual(['approval'])
  })

  it('keeps live updates and deletions received while requesting a list', () => {
    const updates = new ConversationUpdates()
    const merge = updates.snapshot()
    const live = conversation('awaiting', '2')
    updates.changed(live)
    updates.deleted('deleted')
    expect(merge([conversation('awaiting', '1'), { ...live, id: 'deleted' }])).toEqual({ conv: live })
  })

  it('needs a live successful turn identity and deduplicates it across reconnects', () => {
    const notifications = new ConversationNotifications()
    const idle = conversation('idle')
    notifications.baseline('computer', conversation('running'))
    expect(notifications.changed('computer', idle, [])).toEqual([])
    const turn = { stageId: 'stage', itemId: 'turn:1' }
    expect(notifications.changed('computer', idle, [turn])).toEqual(['finished'])
    notifications.baseline('computer', idle)
    expect(notifications.changed('computer', idle, [turn])).toEqual([])
    expect(notifications.changed('computer', idle, [{ ...turn, itemId: 'turn:2' }])).toEqual(['finished'])
  })
})

describe('notification routing', () => {
  const target = { computer: 'computer', conversation: 'conv', pairedAt: 1 }
  const lookup = vi.fn(async () => true)
  it('waits for a live unlocked pairing and refuses stale or deleted objects', async () => {
    expect(samePairing(target, { key: 'computer', pairedAt: 2 })).toBe(false)
    expect(samePairing(target, { key: 'computer', pairedAt: 1, paused: 'revoked' })).toBe(false)
    expect(await routeNotification(target, () => 'wait', lookup)).toBe('wait')
    expect(lookup).not.toHaveBeenCalled()
    expect(await routeNotification(target, () => 'ready', async () => false)).toBe('drop')
  })

  it('rechecks ownership after an in-flight lookup and rejects a superseded tap', async () => {
    let eligible = true
    expect(await routeNotification(target, () => eligible ? 'ready' : 'drop', async () => {
      eligible = false
      return true
    })).toBe('drop')
  })
})
