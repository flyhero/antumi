import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConversationStore } from './conversation-store'
import { TaskStore } from './task-store'

// A shared home (the HPC case) puts the database on a filesystem whose locks another node's core
// can hold for a moment; a store write must wait rather than exit the process.
describe('ConversationStore while another writer holds the database', () => {
  let root: string
  let database: string
  let tasks: TaskStore
  let store: ConversationStore

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-store-'))
    database = path.join(root, 'antumi.db')
    // TaskStore lays out the shared schema, conversations included.
    tasks = new TaskStore(database)
    store = new ConversationStore(database)
  })

  afterEach(() => {
    store.close()
    tasks.close()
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

  const settled = () => new Promise((resolve) => setTimeout(resolve, 1_200))

  it('retries chat options saved during a lock instead of throwing', async () => {
    const id = store.create('claude', root, []).id
    locked(() => {
      store.setChatOptions(id, { permissionMode: 'acceptEdits' })
      // A write waiting for the lock is already what a reader sees.
      expect(store.chatOptions(id).permissionMode).toBe('acceptEdits')
    })
    await settled()
    expect(store.chatOptions(id).permissionMode).toBe('acceptEdits')
  })

  it('retries a stage context saved during a lock', async () => {
    const conversation = store.create('claude', root, [])
    const stage = store.startStage(conversation.id, 'claude', null, 0)
    expect(store.missingContextStages().map((each) => each.id)).toContain(stage.id)
    locked(() => {
      expect(store.setStageContext(stage.id, { used: 1_000, window: 200_000 })).toBe(true)
      expect(store.missingContextStages().map((each) => each.id)).toContain(stage.id)
    })
    await settled()
    expect(store.missingContextStages().map((each) => each.id)).not.toContain(stage.id)
  })
})
