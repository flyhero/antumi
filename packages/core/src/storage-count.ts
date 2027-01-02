import { randomUUID } from 'node:crypto'
import type { BigIntStats, Dir } from 'node:fs'
import { lstat, opendir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { AgentTemp, ManagedWorktree, StorageUpdate } from '@antumi/protocol'
import { directoryIdentity } from './directory-identity'
import { within } from './delegation-scope'
import { Rejection } from './rejection'

const MAX_SHARED = 256
// Windows libuv supplies a zero placeholder for unavailable block counts.
export function allocatedBytes(info: { blocks?: bigint; size: bigint }, windows = process.platform === 'win32'): bigint {
  return info.blocks !== undefined && (info.blocks > 0n || (!windows && info.blocks === 0n)) ? info.blocks * 512n : info.size
}

const MAX_DEPTH = 64
const MAX_ACTIVE = 6
const EXPIRE = 30 * 60_000
const SLICE = 4096
const key = (dir: string) => process.platform === 'win32' ? path.normalize(dir).toLowerCase() : path.normalize(dir)
const stamp = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.mtimeNs}`

// A stack of directory streams needs no queue of unvisited children, even for
// a flat dependency store. Validate the whole open chain on each resumption.
class Cursor {
  private readonly stack: { dir: Dir; stamp: string }[] = []
  private links?: DatabaseSync
  private recordLink?: StatementSync
  private device?: bigint
  readonly shared = new Map<string, number>()
  sharedBytes = 0n
  bytes = 0n
  scanned = 0
  unsafe = false
  incomplete = false

  constructor(readonly root: string, readonly identity: string) {}

  private async open(dir: string, info: BigIntStats): Promise<void> {
    this.device ??= info.dev
    if (info.dev !== this.device || !info.isDirectory() || info.isSymbolicLink() || !info.ino || this.stack.length >= MAX_DEPTH) throw new Rejection('worktree-unsafe', dir)
    this.stack.push({ dir: await opendir(dir), stamp: stamp(info) })
  }

  private record(info: BigIntStats): void {
    const bytes = allocatedBytes(info)
    if (info.nlink === 1n) {
      this.bytes += bytes
      return
    }
    // Shared stores can exceed any fixed inode table. SQLite's private
    // temporary database spills to disk and disappears with the cursor.
    if (!info.ino || info.nlink < 2n) throw new Rejection('worktree-unsafe')
    if (!this.recordLink) {
      this.links = new DatabaseSync('')
      this.links.exec(`PRAGMA cache_size=-512;
        CREATE TABLE links(id TEXT PRIMARY KEY, bytes INTEGER, links INTEGER, seen INTEGER) WITHOUT ROWID;
        BEGIN;`)
      this.recordLink = this.links.prepare(`INSERT INTO links VALUES(?,?,?,1)
        ON CONFLICT(id) DO UPDATE SET seen=seen+1
        WHERE bytes=excluded.bytes AND links=excluded.links AND seen<links RETURNING seen, seen=links AS complete`)
    }
    const id = `${info.dev}:${info.ino}`
    const row = this.recordLink.get(id, bytes, info.nlink)
    if (!row) throw new Rejection('worktree-unsafe')
    if (row.seen === 1) {
      this.sharedBytes += bytes
      if (bytes && this.shared.size < MAX_SHARED) this.shared.set(id, Number(bytes))
    } else if (row.complete) {
      this.sharedBytes -= bytes
      this.shared.delete(id)
      this.bytes += bytes
    }
  }

  async advance(limit: number, verify = false): Promise<boolean> {
    if (await directoryIdentity(this.root) !== this.identity) throw new Rejection('worktree-unsafe')
    for (const frame of this.stack) {
      if (stamp(await lstat(frame.dir.path, { bigint: true })) !== frame.stamp) throw new Rejection('worktree-unsafe')
    }
    if (!this.stack.length) await this.open(this.root, await lstat(this.root, { bigint: true }))
    while (this.stack.length && limit > 0) {
      const frame = this.stack.at(-1)!
      const entry = await frame.dir.read()
      if (!entry) {
        if (stamp(await lstat(frame.dir.path, { bigint: true })) !== frame.stamp) throw new Rejection('worktree-unsafe')
        this.stack.pop()
        await frame.dir.close()
        continue
      }
      this.scanned++
      limit--
      const file = path.join(frame.dir.path, entry.name)
      const nested = this.stack.length > 1 && entry.name.toLowerCase() === '.git'
      if (nested) {
        if (verify) throw new Rejection('worktree-nested', file)
        this.unsafe = true
      }
      const info = await lstat(file, { bigint: true })
      if (entry.isSymbolicLink() || info.isSymbolicLink() || !info.ino || info.dev !== this.device ||
          (!info.isDirectory() && !info.isFile())) {
        if (verify) throw new Rejection('worktree-unsafe', file)
        this.incomplete = this.unsafe = true
        continue
      }
      if (info.isDirectory()) await this.open(file, info)
      else if (!verify) this.record(info)
    }
    if (await directoryIdentity(this.root) !== this.identity) throw new Rejection('worktree-unsafe')
    return !this.stack.length
  }

  async close(): Promise<void> {
    this.links?.close()
    this.links = undefined
    for (const frame of this.stack.splice(0)) await frame.dir.close().catch(() => {})
  }
}

// Never authorize removal with a cached count. The explicit single checkout
// check yields between slices but must reach EOF before Git can remove it.
export async function verifyCheckout(dir: string, identity: string, budget?: { left: number }): Promise<void> {
  const cursor = new Cursor(dir, identity)
  try {
    for (;;) {
      if (budget && budget.left <= 0) throw new Rejection('worktree-unmeasured')
      const before = cursor.scanned
      const done = await cursor.advance(Math.min(SLICE, budget?.left ?? SLICE), true)
      if (budget) budget.left -= Math.max(1, cursor.scanned - before)
      if (done) break
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  } catch (error) {
    throw error instanceof Rejection ? error : new Rejection('worktree-unsafe')
  } finally { await cursor.close() }
}

type Job = {
  identity: string
  update: StorageUpdate
  at?: number
  cursor?: Cursor
  expiry?: NodeJS.Timeout
  pending?: boolean
  advancing?: boolean
}
export class StorageCounts {
  private readonly jobs = new Map<string, Job>()
  private active = 0
  private tail = Promise.resolve()
  private turn = 0
  private borrowed = 0

  constructor(private readonly changed: (updates: StorageUpdate[]) => void, private readonly now: () => number, private readonly capacity = 4096) {}

  private readonly closing = new Set<Promise<void>>()

  private release(job: Job): void {
    clearTimeout(job.expiry)
    if (job.cursor) {
      const cursor = job.cursor
      job.cursor = undefined
      this.active--
      const closing = cursor.close().finally(() => this.closing.delete(closing))
      this.closing.add(closing)
    }
  }

  forget(dir: string): void {
    this.retire([key(dir)])
  }

  // A removal changes both containing totals and any loaded rows inside it.
  invalidate(...removed: string[]): void {
    this.retire([...this.jobs.keys()].filter((dir) => removed.some((file) => within(dir, file) || within(file, dir))))
  }

  private retire(ids: string[]): void {
    const expired: StorageUpdate[] = []
    for (const id of ids) {
      const job = this.jobs.get(id)
      if (!job) continue
      this.jobs.delete(id)
      if (!job.advancing) this.release(job)
      expired.push({ path: job.update.path, measurementId: job.update.measurementId, size: null, expired: true, deferred: true })
    }
    if (expired.length) this.changed(expired)
  }

  async close(): Promise<void> {
    for (const job of this.jobs.values()) if (!job.advancing) this.release(job)
    this.jobs.clear()
    await this.tail
    await Promise.all(this.closing)
  }

  request(row: ManagedWorktree | AgentTemp, identity: string, ttl: number, refresh: boolean, batch: Set<string>): void {
    const id = key(row.path)
    let job = this.jobs.get(id)
    if (job && job.identity !== identity) {
      this.forget(row.path)
      job = undefined
    }
    if (!job) {
      if (this.jobs.size >= this.capacity) {
        const first = [...this.jobs].find(([, j]) => !j.pending && !j.cursor)
        if (!first) { row.measurementExpired = row.measurementDeferred = true; row.counting = false; return }
        this.forget(first[0])
      }
      job = { identity, update: { path: row.path, size: null, measurementId: randomUUID(), deferred: true } }
      this.jobs.set(id, job)
    }
    if (!job.pending && (refresh || job.at === undefined || this.now() - job.at > ttl)) {
      job.pending = true
      batch.add(job.update.measurementId!)
    }
    this.apply(row, job.update, !!job.pending)
  }

  apply(row: ManagedWorktree | AgentTemp, update: StorageUpdate, counting = false): void {
    row.size = update.size
    row.sharedBytes = update.sharedBytes
    row.sharedLinks = update.sharedLinks
    row.counting = counting
    row.measurementId = update.measurementId
    row.measurementExpired = update.expired
    row.measurementDeferred = update.deferred
    row.measurementUnsafe = update.unsafe
    row.measurementIncomplete = update.incomplete
    row.partialBytes = update.partialBytes
    row.scanned = update.scanned
  }

  run(ids: Set<string>, budget: number, resume = false): Promise<StorageUpdate[]> {
    const jobs = [...this.jobs.values()].filter((j) => ids.has(j.update.measurementId!) && (!resume || j.update.deferred))
    if (!jobs.length) return Promise.resolve([])
    const queue = jobs.filter((j) => !resume || !j.pending)
    for (const job of queue) job.pending = true
    const done = this.tail.then(async () => {
      const current = (job: Job) => this.jobs.get(key(job.update.path)) === job
      const notices: StorageUpdate[] = []
      const flush = () => {
        const valid = notices.splice(0).filter((update) => this.jobs.get(key(update.path))?.update === update)
        if (valid.length) this.changed(valid)
      }
      const work = queue
      const offset = this.turn % (work.length || 1)
      const ready = work.slice(offset).concat(work.slice(0, offset))
      let told = Date.now()
      let skipped = 0
      while (ready.length && budget > 0) {
        // Spend the same budget draining open streams when a new page is
        // waiting. Never rewind a large directory to free a slot.
        if (skipped >= ready.length) {
          const paused = [...this.jobs.values()].filter((j) => j.cursor && !j.pending)
          if (!paused.length) break
          const next = paused[this.borrowed++ % paused.length]!
          next.pending = true
          ready.unshift(next)
        }
        const job = ready.shift()!
        if (!current(job)) { this.release(job); continue }
        if (!job.cursor && this.active >= MAX_ACTIVE) {
          ready.push(job)
          skipped++
          continue
        }
        skipped = 0
        clearTimeout(job.expiry)
        const { path, measurementId, size } = job.update
        if (!job.cursor) {
          job.cursor = new Cursor(path, job.identity)
          this.active++
        }
        const cursor = job.cursor
        const start = cursor.scanned
        job.advancing = true
        try {
          const complete = await cursor.advance(Math.min(SLICE, budget))
          const bytes = Number(cursor.bytes)
          job.update = { path, measurementId, unsafe: cursor.unsafe, incomplete: cursor.incomplete, ...(complete ? {
            size: bytes, ...(cursor.sharedBytes ? { sharedBytes: Number(cursor.sharedBytes), sharedLinks: [...cursor.shared] } : {})
          } :
            { size, partialBytes: Number(cursor.bytes + cursor.sharedBytes), scanned: cursor.scanned, deferred: true }) }
          if (complete) this.release(job)
          else ready.push(job)
        } catch {
          job.update = { path, measurementId, size: null, unsafe: true }
          this.release(job)
        }
        job.advancing = false
        budget -= Math.max(1, cursor.scanned - start)
        this.turn++
        if (!current(job)) { this.release(job); continue }
        if (!job.cursor) {
          job.at = this.now()
          job.pending = false
          notices.push(job.update)
        }
        if (notices.length >= 128 || (notices.length && Date.now() - told > 10000)) {
          flush()
          told = Date.now()
        }
      }
      for (const job of ready) {
        clearTimeout(job.expiry)
        if (!current(job)) { this.release(job); continue }
        job.at = this.now()
        job.pending = false
        job.update = { ...job.update, deferred: true }
        if (job.cursor) job.expiry = setTimeout(() => {
          if (job.pending) return
          if (current(job)) this.forget(job.update.path)
        }, EXPIRE).unref()
        notices.push(job.update)
      }
      flush()
      return jobs.filter(current).map((job) => job.update)
    })
    this.tail = done.then(() => {}, () => {})
    return done
  }
}
