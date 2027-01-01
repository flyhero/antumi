import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { TaskStart, type TaskRepo } from '@antumi/protocol'

export const CHECKOUT_SCHEMA = `CREATE TABLE checkout_receipts (
  path TEXT PRIMARY KEY, owner TEXT NOT NULL, receipt TEXT NOT NULL
);
CREATE INDEX checkout_owner ON checkout_receipts(owner);`

export const REDO_SCHEMA = `CREATE TABLE checkout_redos (
  owner TEXT PRIMARY KEY, plan TEXT NOT NULL
);`

const Redo = z.object({
  attempt: z.number().int(),
  repos: z.array(z.object({
    path: z.string(), source: z.string(), dir: z.string().nullable(), branch: z.string(),
    head: z.string().nullable(), kept: z.string().nullable(), start: TaskStart.nullable(), done: z.boolean()
  }))
})
export type Redo = z.infer<typeof Redo>

const Receipt = z.object({
  kind: z.enum(['task', 'planning', 'conversation', 'delegation']),
  owner: z.string(), source: z.string(), identity: z.string(),
  common: z.string(), gitDir: z.string(), gitIdentity: z.string(),
  madeParents: z.number().int().min(0).max(2).default(0),
  branch: z.string().nullable(), head: z.string(), start: TaskStart.nullable(),
  // A legacy receipt proves how to resume a checkout, but does not authorize cleanup.
  cleanup: z.boolean().optional(),
  setupPending: z.boolean().optional()
})
export type Receipt = z.infer<typeof Receipt>

// Stored outside the checkout. Git and the filesystem must still agree with it on every use.
export class CheckoutStore {
  constructor(private readonly db: DatabaseSync) {}

  matchesTask(owner: string, repo: TaskRepo, createdAt?: bigint): boolean {
    if (!repo.start || repo.reference || !repo.worktreePath || !repo.branch ||
        !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_repos'").get()) return false
    const row = this.db.prepare(`SELECT start, updated_at FROM task_repos JOIN tasks ON tasks.id=task_id
      WHERE task_id=? AND path=? AND worktree_path=? AND branch=? AND is_reference=0`).get(owner, repo.path, repo.worktreePath, repo.branch)
    // A registration newer than the task's last write cannot be the checkout it recorded.
    if (createdAt && row && createdAt / 1_000_000n > BigInt(String(row.updated_at))) return false
    return !!row?.start && JSON.stringify(TaskStart.parse(JSON.parse(String(row.start)))) === JSON.stringify(TaskStart.parse(repo.start))
  }

  redo(owner: string): Redo | undefined {
    const row = this.db.prepare('SELECT plan FROM checkout_redos WHERE owner=?').get(owner)
    if (row) return Redo.parse(JSON.parse(String(row.plan)))
  }

  saveRedo(owner: string, plan: Redo): void {
    this.db.prepare('INSERT OR REPLACE INTO checkout_redos VALUES (?,?)').run(owner, JSON.stringify(plan))
  }

  finishRedo(owner: string): void {
    this.db.prepare('DELETE FROM checkout_redos WHERE owner=?').run(owner)
  }

  setupDone(dir: string): void {
    const receipt = this.get(dir)
    if (receipt?.setupPending) this.save(dir, { ...receipt, setupPending: false })
  }

  get(dir: string): Receipt | undefined {
    const row = this.db.prepare('SELECT receipt FROM checkout_receipts WHERE path=?').get(dir)
    if (row) return Receipt.parse(JSON.parse(String(row.receipt)))
  }

  save(dir: string, receipt: Receipt): void {
    this.db.prepare('INSERT OR REPLACE INTO checkout_receipts VALUES (?,?,?)').run(dir, receipt.owner, JSON.stringify(receipt))
  }

  forget(dir: string): void {
    this.db.prepare('DELETE FROM checkout_receipts WHERE path=?').run(dir)
  }

  owned(owner: string): string[] {
    return this.db.prepare('SELECT path FROM checkout_receipts WHERE owner=? ORDER BY rowid DESC').all(owner).map((row) => String(row.path))
  }
}

export type CheckoutRoot = { root: string; checkouts: CheckoutStore }

// Standalone callers without a core database share only this process's receipts.
let standalone: CheckoutStore | undefined
export function checkoutRoot(input: string | CheckoutRoot): CheckoutRoot {
  if (typeof input !== 'string') return input
  if (!standalone) {
    const db = new DatabaseSync(':memory:')
    db.exec(CHECKOUT_SCHEMA + REDO_SCHEMA)
    standalone = new CheckoutStore(db)
  }
  return { root: input, checkouts: standalone }
}
