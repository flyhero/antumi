import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RemoteSessionStore } from './remote-session-store'
import { TaskStore } from './task-store'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

// The session an executor built for a dispatched work (FR-03): one per ref under a run, so a ref
// already taken returns the session it made and the result can be read back from it.
describe('remote session store', () => {
  let dir: string
  let file: string
  let now: number
  let store: RemoteSessionStore

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-remote-session-'))
    file = path.join(dir, 'antumi.db')
    now = 1_000
    // The remote_sessions table comes with the task store's migrations.
    new TaskStore(file).close()
    store = new RemoteSessionStore(file, () => now)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('finds no session for a ref never taken (FR-03)', () => {
    expect(store.forRef(id(2), 'r-1')).toBeNull()
  })

  it('records the session a ref took and finds it back (FR-03)', () => {
    store.save(id(2), 'r-1', id(9))
    expect(store.forRef(id(2), 'r-1')).toMatchObject({ squadRunId: id(2), ref: 'r-1', conversationId: id(9), workId: null, createdAt: now })
  })

  it('keeps one session per ref under a run, a different run a different ref (FR-03)', () => {
    store.save(id(2), 'r-1', id(9))
    store.save(id(3), 'r-1', id(10))
    expect(store.forRef(id(2), 'r-1')?.conversationId).toBe(id(9))
    expect(store.forRef(id(3), 'r-1')?.conversationId).toBe(id(10))
  })

  it('a ref taken again under the same run replaces the session, never a second row (FR-03)', () => {
    store.save(id(2), 'r-1', id(9))
    store.save(id(2), 'r-1', id(11))
    expect(store.forRef(id(2), 'r-1')?.conversationId).toBe(id(11))
    expect(store.list(id(2))).toHaveLength(1)
  })

  it('attaches the work a session runs (FR-03)', () => {
    store.save(id(2), 'r-1', id(9))
    store.attachWork(id(2), 'r-1', id(12))
    expect(store.forRef(id(2), 'r-1')?.workId).toBe(id(12))
  })

  it('lists the sessions of a run, or all of them (FR-03)', () => {
    store.save(id(2), 'r-1', id(9))
    store.save(id(2), 'r-2', id(10))
    store.save(id(3), 'r-3', id(11))
    expect(store.list(id(2))).toHaveLength(2)
    expect(store.list()).toHaveLength(3)
  })
})