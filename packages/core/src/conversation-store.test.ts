import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_OFFSET_WRITE_MS, ConversationStore } from './conversation-store'
import { TaskStore } from './task-store'

// A shared home (the HPC case) puts the database on a filesystem whose locks another node's core
// can hold for a moment; a store write must wait rather than exit the process.
describe('ConversationStore while another writer holds the database', () => {
  let root: string
  let database: string
  let tasks: TaskStore
  let store: ConversationStore

  beforeEach(() => {
    vi.useFakeTimers()
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-store-'))
    database = path.join(root, 'antumi.db')
    // TaskStore lays out the shared schema, conversations included.
    tasks = new TaskStore(database)
    store = new ConversationStore(database)
  })

  afterEach(() => {
    store.close()
    tasks.close()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  function locked<T>(work: () => T): T {
    const lock = new DatabaseSync(database)
    lock.exec('BEGIN IMMEDIATE')
    try {
      return work()
    } finally {
      lock.exec('COMMIT')
      lock.close()
    }
  }

  const settled = () => vi.advanceTimersByTime(1_000)

  it('does not write an unchanged background replay and finishes only its own stage on a lost exit', () => {
    const chat = store.create('opencode', root, [])
    const stage = store.startStage(chat.id, 'opencode', null, 0)
    const reply = { conversationId: chat.id, stageId: stage.id, agent: stage.agent, eventKey: 'background:assistant:1', text: 'reply', complete: false }
    expect(store.saveBackgroundReply(reply)).toBe(true)
    locked(() => expect(store.saveBackgroundReply(reply)).toBe(false))
    const normal = { ...reply, role: 'assistant' as const, eventKey: 'chat:ref:assistant' }
    store.addMessage(normal)
    expect(store.addMessage({ ...normal, text: 'duplicate' })).toBeNull()
    store.endStage(stage.id, null)
    expect(store.messages(chat.id)).toMatchObject([{ ...reply, complete: true }, normal])
  })

  it('retries chat options saved during a lock instead of throwing', () => {
    const id = store.create('claude', root, []).id
    locked(() => {
      store.setChatOptions(id, { permissionMode: 'acceptEdits' })
      // A write waiting for the lock is already what a reader sees.
      expect(store.chatOptions(id).permissionMode).toBe('acceptEdits')
    })
    settled()
    expect(store.chatOptions(id).permissionMode).toBe('acceptEdits')
  })

  it('keeps later chat options when a change listener throws during a retry', () => {
    const id = store.create('claude', root, []).id
    let announced = 0
    store.onModeChange(() => {
      announced += 1
      throw new Error('listener failed')
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    locked(() => {
      store.setChatOptions(id, { permissionMode: 'acceptEdits' })
      store.setChatOptions(id, { permissionMode: 'bypassPermissions' })
    })
    settled()
    logged.mockRestore()
    expect(store.chatOptions(id).permissionMode).toBe('bypassPermissions')
    expect(announced).toBe(2)
  })

  it('retries a stage context saved during a lock', () => {
    const conversation = store.create('claude', root, [])
    const stage = store.startStage(conversation.id, 'claude', null, 0)
    expect(store.missingContextStages().map((each) => each.id)).toContain(stage.id)
    locked(() => {
      expect(store.setStageContext(stage.id, { used: 1_000, window: 200_000 })).toBe(true)
      expect(store.missingContextStages().map((each) => each.id)).toContain(stage.id)
    })
    settled()
    expect(store.missingContextStages().map((each) => each.id)).not.toContain(stage.id)
  })

  it('keeps a stage context written after the lock is released', () => {
    const conversation = store.create('claude', root, [])
    const stage = store.startStage(conversation.id, 'claude', null, 0)
    const lock = new DatabaseSync(database)
    lock.exec('BEGIN IMMEDIATE')
    expect(store.setStageContext(stage.id, { used: 1_000, window: 200_000 })).toBe(true)
    lock.exec('COMMIT')
    lock.close()
    expect(store.setStageContext(stage.id, { used: 5_000, window: 200_000 })).toBe(true)
    settled()
    expect(store.get(conversation.id)?.context?.used).toBe(5_000)
  })
})

describe('ConversationStore saving how far a streaming agent was read', () => {
  let root: string
  let tasks: TaskStore
  let store: ConversationStore
  let reader: DatabaseSync
  let stageId: string

  beforeEach(() => {
    vi.useFakeTimers()
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-store-'))
    const database = path.join(root, 'antumi.db')
    tasks = new TaskStore(database)
    store = new ConversationStore(database)
    reader = new DatabaseSync(database)
    stageId = store.startStage(store.create('claude', root, []).id, 'claude', null, 0).id
  })

  afterEach(() => {
    reader.close()
    tasks.close()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  const onDisk = () => reader.prepare('SELECT chat_offset FROM conversation_stages WHERE id = ?').get(stageId)?.chat_offset

  it('writes the chunks of a stretch once, and answers with the latest meanwhile', () => {
    for (const offset of [10, 30, 20]) store.setChatOffset(stageId, offset)
    expect(onDisk()).toBe(0)
    expect(store.chatOffset(stageId)).toBe(30)
    vi.advanceTimersByTime(CHAT_OFFSET_WRITE_MS)
    expect(onDisk()).toBe(30)

    store.setChatOffset(stageId, 40)
    vi.advanceTimersByTime(CHAT_OFFSET_WRITE_MS)
    expect(onDisk()).toBe(40)
    store.close()
  })

  it('keeps writing while chunks never pause', () => {
    for (let offset = 1; offset <= 10; offset++) {
      store.setChatOffset(stageId, offset)
      vi.advanceTimersByTime(CHAT_OFFSET_WRITE_MS / 5)
    }
    expect(onDisk()).toBeGreaterThanOrEqual(5)
    store.close()
  })

  it('writes what is waiting as it closes, and nothing after', () => {
    store.setChatOffset(stageId, 50)
    store.close()
    expect(onDisk()).toBe(50)
    expect(vi.getTimerCount()).toBe(0)
  })
})

// A clock step back between stages must not make the older stage look newest.
describe('ConversationStore stage ordering across a clock step back', () => {
  let root: string
  let tasks: TaskStore
  let store: ConversationStore
  const T2 = Date.UTC(2026, 11, 31, 12, 0, 0)
  const T1 = T2 - 60_000

  beforeEach(() => {
    vi.useFakeTimers()
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-store-'))
    // TaskStore lays out the shared schema, conversations included.
    tasks = new TaskStore(path.join(root, 'antumi.db'))
    store = new ConversationStore(path.join(root, 'antumi.db'))
  })

  afterEach(() => {
    store.close()
    tasks.close()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps planOnly, stages, latest lookups and context on the newest inserted stage', () => {
    vi.setSystemTime(T2)
    const chat = store.create('claude', root, [])
    const stage1 = store.startStage(chat.id, 'claude', null, 0, '11111111-1111-4111-8111-111111111111', true)
    store.setStageContext(stage1.id, { used: 1_000, window: 200_000 })
    store.endStage(stage1.id, 7)

    vi.setSystemTime(T1)
    const stage2 = store.startStage(chat.id, 'claude', null, 0, '22222222-2222-4222-8222-222222222222', false)

    expect(store.stages(chat.id).map((each) => each.id)).toEqual([stage1.id, stage2.id])
    expect(store.lastStage(chat.id)?.id).toBe(stage2.id)
    expect(store.activeStage(chat.id)?.id).toBe(stage2.id)
    expect(store.get(chat.id)?.planOnly).toBe(false)
    expect(store.latestChatStage('claude')?.id).toBe(stage2.id)
    expect(store.recentChatStages('claude').map((each) => each.id)).toEqual([stage2.id, stage1.id])
    // Only the newest inserted stage still lacks usage, though the older one started later.
    expect(store.missingContextStages().map((each) => each.id)).toEqual([stage2.id])

    store.setStageContext(stage2.id, { used: 2_000, window: 200_000 })
    expect(store.get(chat.id)?.context?.used).toBe(2_000)
    expect(store.missingContextStages()).toEqual([])
  })

  it('takes last exit code and ended time from the newest inserted stage', () => {
    vi.setSystemTime(T2)
    const chat = store.create('claude', root, [])
    const stage1 = store.startStage(chat.id, 'claude', null, 0, '11111111-1111-4111-8111-111111111111', true)
    store.endStage(stage1.id, 7)

    vi.setSystemTime(T1)
    const stage2 = store.startStage(chat.id, 'claude', null, 0, '22222222-2222-4222-8222-222222222222', false)
    store.endStage(stage2.id, 0)

    expect(store.stages(chat.id).map((each) => each.id)).toEqual([stage1.id, stage2.id])
    expect(store.lastStage(chat.id)?.id).toBe(stage2.id)
    expect(store.activeStage(chat.id)).toBeNull()
    expect(store.get(chat.id)).toMatchObject({ planOnly: false, lastExit: { code: 0, at: T1 } })
  })
})
