import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { TaskStart } from '@antumi/protocol'

export const CHECKOUT_SCHEMA = `CREATE TABLE checkout_receipts (
  path TEXT PRIMARY KEY, owner TEXT NOT NULL, receipt TEXT NOT NULL
);
CREATE INDEX checkout_owner ON checkout_receipts(owner);`

const Receipt = z.object({
  kind: z.enum(['task', 'planning', 'conversation', 'delegation']),
  owner: z.string(), source: z.string(), identity: z.string(),
  common: z.string(), gitDir: z.string(), gitIdentity: z.string(),
  madeParents: z.number().int().min(0).max(2).default(0),
  branch: z.string().nullable(), head: z.string(), start: TaskStart.nullable()
})
export type Receipt = z.infer<typeof Receipt>

// Stored outside the checkout. Git and the filesystem must still agree with it on every use.
export class CheckoutStore {
  constructor(private readonly db: DatabaseSync) {}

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
    db.exec(CHECKOUT_SCHEMA)
    standalone = new CheckoutStore(db)
  }
  return { root: input, checkouts: standalone }
}
