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

  matchesTask(owner: string, repo: TaskRepo): boolean {
    if (!repo.start || repo.reference || !repo.worktreePath || !repo.branch ||
        !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_repos'").get()) return false
    const row = this.db.prepare(`SELECT start FROM task_repos
      WHERE task_id=? AND path=? AND worktree_path=? AND branch=? AND is_reference=0`).get(owner, repo.path, repo.worktreePath, repo.branch)
    return !!row?.start && JSON.stringify(TaskStart.parse(JSON.parse(String(row.start)))) === JSON.stringify(TaskStart.parse(repo.start))
  }

  // Only the first execution with an attached process counts. A later handoff must
  // never move the cutoff forward, even if the conversation's projects changed.
  firstTaskUse(owner: string, dir: string): { created: bigint; started: bigint } | null {
    const row = this.db.prepare(`SELECT t.created_at, s.started_at, coalesce(s.workspace_path, c.workspace_path) AS cwd,
      c.workspace_path, c.project_paths FROM tasks t JOIN conversations c ON c.task_id=t.id
      JOIN conversation_stages s ON s.conversation_id=c.id
      WHERE t.id=? AND s.plan_only=0 AND s.session_id IS NOT NULL AND s.started_at>=t.created_at
      ORDER BY s.started_at, s.rowid LIMIT 1`).get(owner)
    if (!row || typeof row.created_at !== 'number' || typeof row.started_at !== 'number') return null
    if (row.cwd !== dir && (row.cwd !== row.workspace_path ||
        !z.array(z.string()).parse(JSON.parse(String(row.project_paths))).slice(1).includes(dir))) return null
    return { created: BigInt(row.created_at) * 1_000_000n, started: BigInt(row.started_at) * 1_000_000n }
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
