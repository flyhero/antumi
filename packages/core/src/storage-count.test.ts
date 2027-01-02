import { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { AgentTemp, type StorageUpdate } from '@antumi/protocol'
import { directoryIdentity } from './directory-identity'
import { allocatedBytes, StorageCounts, verifyCheckout } from './storage-count'

it('distinguishes a sparse file from missing block information', () => {
  expect(allocatedBytes({ blocks: 0n, size: 4096n }, false)).toBe(0n)
  expect(allocatedBytes({ blocks: 0n, size: 4096n }, true)).toBe(4096n)
  expect(allocatedBytes({ size: 4096n }, false)).toBe(4096n)
})

it.each(['file', 'directory', 'link'])('counts nested .git entries without following redirects or allowing removal (%s)', async (kind) => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'counts-')))
  const counts = new StorageCounts(() => {}, Date.now)
  try {
    const parent = path.join(base, 'P')
    const child = path.join(parent, 'W')
    const outside = path.join(base, 'outside')
    mkdirSync(child, { recursive: true })
    mkdirSync(outside)
    writeFileSync(path.join(outside, 'unrelated'), Buffer.alloc(65536))
    const file = path.join(child, 'data')
    writeFileSync(file, Buffer.alloc(8192))
    const git = path.join(child, '.git')
    const object = path.join(git, 'objects', 'entry')
    if (kind === 'file') writeFileSync(git, 'gitdir: ' + outside)
    if (kind === 'directory') {
      mkdirSync(path.dirname(object), { recursive: true })
      writeFileSync(object, Buffer.alloc(16384))
    }
    if (kind === 'link') symlinkSync(outside, path.join(child, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const bytes = (file: string) => Number(allocatedBytes(lstatSync(file, { bigint: true })))
    const total = bytes(file) + (kind === 'link' ? 0 : bytes(kind === 'file' ? git : object))
    for (const dir of [parent, child]) {
      const identity = (await directoryIdentity(dir))!
      const row = AgentTemp.parse({ id: 'id', path: dir, agent: null, owner: null, sessionId: null,
        createdAt: 1, endedAt: null, blocker: 'history', size: null })
      const batch = new Set<string>()
      counts.request(row, identity, 10000, false, batch)
      const entries = (dir === parent ? 1 : 0) + (kind === 'directory' ? 4 : 2)
      for (let scanned = 1; scanned <= entries; scanned++) {
        expect((await counts.run(batch, 1, scanned > 1))[0]).toMatchObject({ deferred: true, scanned })
      }
      const [done] = await counts.run(batch, 1, true)
      expect(done).toMatchObject({ size: total, unsafe: dir === parent || kind === 'link', incomplete: kind === 'link' })
    }
    await expect(verifyCheckout(parent, (await directoryIdentity(parent))!)).rejects.toMatchObject({
      reason: kind === 'link' ? 'worktree-unsafe' : 'worktree-nested'
    })
  } finally {
    await counts.close()
    rmSync(base, { recursive: true })
  }
})

it('continues a paged count across single-entry budgets and counts only wholly internal links once', async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'counts-')))
  const counts = new StorageCounts(() => {}, Date.now)
  try {
    const dir = path.join(base, 'temp')
    mkdirSync(dir)
    mkdirSync(path.join(dir, 'nested'))
    writeFileSync(path.join(dir, 'a'), Buffer.alloc(65536))
    linkSync(path.join(dir, 'a'), path.join(dir, 'nested', 'b'))
    writeFileSync(path.join(base, 'outside'), Buffer.alloc(65536))
    linkSync(path.join(base, 'outside'), path.join(dir, 'shared'))
    const identity = (await directoryIdentity(dir))!
    await expect(verifyCheckout(dir, identity, { left: 1 })).rejects.toMatchObject({ reason: 'worktree-unmeasured' })
    const row = AgentTemp.parse({ id: 'id', path: dir, agent: null, owner: null, sessionId: null,
      createdAt: 1, endedAt: null, blocker: 'history', size: null })
    const batch = new Set<string>()
    counts.request(row, (await directoryIdentity(dir))!, 10000, false, batch)
    for (let scanned = 1; scanned <= 4; scanned++) {
      const [update] = await counts.run(batch, 1, scanned > 1)
      expect(update).toMatchObject({ scanned, size: null, deferred: true, measurementId: row.measurementId })
    }
    const [done] = await counts.run(batch, 1, true)
    expect(done?.size).toBe(65536)
    expect(done?.sharedBytes).toBe(65536)
    const other = path.join(base, 'checkout')
    mkdirSync(other)
    linkSync(path.join(base, 'outside'), path.join(other, 'shared'))
    const next = new Set<string>()
    counts.request({ ...row, path: other }, (await directoryIdentity(other))!, 10000, false, next)
    expect((await counts.run(next, 3))[0]).toMatchObject({ size: 0, sharedBytes: 65536, sharedLinks: done?.sharedLinks })
    expect(done?.sharedLinks).toHaveLength(1)
    expect(await counts.run(batch, 1, true)).toEqual([])
  } finally {
    await counts.close()
    rmSync(base, { recursive: true })
  }
})

it('can continue a newly loaded page when all cursor slots belong to other pages', async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'counts-')))
  const counts = new StorageCounts(() => {}, () => 0)
  try {
    for (let i = 0; i < 7; i++) {
      const dir = path.join(base, String(i))
      mkdirSync(dir)
      writeFileSync(path.join(dir, 'item'), 'x')
      const row = AgentTemp.parse({ id: String(i), path: dir, agent: null, owner: null, sessionId: null,
        createdAt: 1, endedAt: null, blocker: 'history', size: null })
      const batch = new Set<string>()
      counts.request(row, (await directoryIdentity(dir))!, 10000, false, batch)
      expect((await counts.run(batch, 1))[0]?.deferred).toBe(true)
      if (i === 6) expect((await counts.run(batch, 2, true))[0]?.size).toBeGreaterThan(0)
    }
  } finally {
    await counts.close()
    rmSync(base, { recursive: true })
  }
})

it.each(['single', 'pages', 'all'])('advances seven directories with one entry per call (%s)', async (mode) => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'counts-')))
  const latest = new Map<string, StorageUpdate>()
  const counts = new StorageCounts((updates) => {
    for (const update of updates) latest.set(update.measurementId!, update)
  }, Date.now)
  try {
    const ids: string[] = []
    for (let i = 0; i < 7; i++) {
      const dir = path.join(base, String(i))
      mkdirSync(dir)
      for (let j = 0; j < 4; j++) writeFileSync(path.join(dir, String(j)), Buffer.alloc(8192))
      const row = AgentTemp.parse({ id: String(i), path: dir, agent: null, owner: null, sessionId: null,
        createdAt: 1, endedAt: null, blocker: 'history', size: null })
      const batch = new Set<string>()
      counts.request(row, (await directoryIdentity(dir))!, 10000, false, batch)
      ids.push(row.measurementId!)
      await counts.run(batch, 1)
    }
    for (let i = 0; i < 70; i++) {
      const previous = new Map(latest)
      const page = mode === 'single' ? [ids[i % 7]!] : mode === 'all' ? ids : i % 2 ? ids.slice(3) : ids.slice(0, 3)
      await counts.run(new Set(page), 1, true)
      for (const [id, update] of latest) {
        if (update.deferred) expect(update.scanned ?? 0).toBeGreaterThanOrEqual(previous.get(id)?.scanned ?? 0)
      }
    }
    expect(ids.map((id) => latest.get(id)?.size)).toEqual(Array(7).fill(32768))
  } finally {
    await counts.close()
    rmSync(base, { recursive: true })
  }
})

it('retires ids on expiry, replacement, eviction and explicit removal', async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'counts-')))
  const retired: string[] = []
  const counts = new StorageCounts((updates) => {
    for (const u of updates) if (u.expired) retired.push(u.measurementId!)
  }, Date.now, 1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    writeFileSync(path.join(base, 'item'), 'x')
    const request = async (dir: string, identity: string, limit: number) => {
      const row = AgentTemp.parse({ id: 'id', path: dir, agent: null, owner: null, sessionId: null,
        createdAt: 1, endedAt: null, blocker: 'history', size: null })
      const batch = new Set<string>()
      counts.request(row, identity, 10000, false, batch)
      await counts.run(batch, limit)
      return row.measurementId!
    }
    const identity = (await directoryIdentity(base))!
    const expired = await request(base, identity, 1)
    vi.advanceTimersByTime(31 * 60_000)
    const replaced = await request(base, identity, 3)
    const evicted = await request(base, 'different', 3)
    const forgotten = await request(path.join(base, 'absent'), 'gone', 1)
    counts.forget(path.join(base, 'absent'))
    expect(retired).toEqual([expired, replaced, evicted, forgotten])
    expect(await counts.run(new Set(retired), 1, true)).toEqual([])
  } finally {
    vi.useRealTimers()
    await counts.close()
    rmSync(base, { recursive: true })
  }
})
