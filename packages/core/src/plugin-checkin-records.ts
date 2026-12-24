import { createHmac, randomBytes } from 'node:crypto'
import { copyFile } from 'node:fs/promises'
import { z } from 'zod'
import { PluginCheckinReward, PluginServiceDay } from '@antumi/protocol'
import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'

// Longer than any service day can stay open, a clock set back by days included.
const KEPT_MS = 7 * 24 * 60 * 60_000

// The user's consent: this check-in, for this account, as declared and set up at the time.
const Link = z.object({ plugin: z.string(), checkin: z.string(), account: z.string(), declaration: z.string(), at: z.number() })
export type CheckinLink = z.infer<typeof Link>
// A claim that may have reached the service. days: both possible days until we know which it was.
// claimed: the service said this one got the reward.
const Attempt = z.object({
  plugin: z.string(), quota: z.string(), account: z.string(), days: z.array(PluginServiceDay).min(1).max(2), attemptId: z.string().uuid(), startedAt: z.number(),
  result: z.enum(['pending', 'done', 'failed', 'inactive', 'ineligible', 'needs_action']), claimed: z.literal(true).optional(),
  reward: PluginCheckinReward.optional(), streakDays: z.number().int().nonnegative().optional()
})
export type CheckinAttempt = z.infer<typeof Attempt>
export type CheckinAttemptKey = Pick<CheckinAttempt, 'plugin' | 'quota' | 'account'>
// damagedAt: when the record before this one was found unreadable. What was claimed that day is not
// known, so nothing is claimed for a day up to it.
const Stored = z.object({ version: z.literal(1), key: z.string().regex(/^[A-Za-z0-9_-]{43}$/), damagedAt: z.number().optional(), links: z.array(Link), attempts: z.array(Attempt) })
type Stored = z.infer<typeof Stored>

// What core remembers of plugins' check-ins: which the user turned on, and each claim, written
// before it is sent so that nothing sends a second. Accounts are kept as keyed hashes only.
export class PluginCheckinRecords {
  private state: Stored = { version: 1, key: randomBytes(32).toString('base64url'), links: [], attempts: [] }
  private saving: Promise<unknown> = Promise.resolve()
  // The file is there and could be neither read nor set aside: it is left alone, and nothing is claimed.
  private locked = false

  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

  async load(): Promise<void> {
    try {
      const raw = await readJsonIfExists(this.file)
      if (raw !== undefined) this.state = Stored.parse(raw)
    } catch (error) {
      console.error(`[plugins] the check-in record could not be read and is set aside: ${error instanceof Error ? error.message : String(error)}`)
      try {
        // Leave the original in place until the recovery marker replaces it atomically.
        await copyFile(this.file, `${this.file}.damaged`)
        await this.change((state) => ({ ...state, damagedAt: this.now() }))
      } catch { this.locked = true }
    }
  }

  get usable(): boolean { return !this.locked }
  get damagedAt(): number | undefined { return this.state.damagedAt }

  // The same text gives the same hash on this computer, and says nothing elsewhere.
  seal(...parts: string[]): string {
    return createHmac('sha256', this.state.key).update(JSON.stringify(parts)).digest('base64url').slice(0, 32)
  }

  link(plugin: string, checkin: string): CheckinLink | undefined {
    return this.state.links.find((link) => link.plugin === plugin && link.checkin === checkin)
  }

  async connect(link: CheckinLink): Promise<void> {
    await this.change((state) => ({ ...state, links: [...state.links.filter((each) => each.plugin !== link.plugin || each.checkin !== link.checkin), link] }))
  }

  disconnect(plugin: string, checkin: string): Promise<void> {
    return this.keepLinks((link) => link.plugin !== plugin || link.checkin !== checkin)
  }

  // Only the installed plugins keep their consent. Claims stay: installing one again must not repeat them.
  retain(plugins: ReadonlySet<string>): Promise<void> {
    return this.keepLinks((link) => plugins.has(link.plugin))
  }

  private keepLinks(keep: (link: CheckinLink) => boolean): Promise<void> {
    // An earlier connect may still be writing. Decide what to remove inside the queue.
    return this.change((state) => {
      const links = state.links.filter(keep)
      return links.length === state.links.length ? state : { ...state, links }
    })
  }

  attempt(key: CheckinAttemptKey, day: string): CheckinAttempt | undefined {
    return this.state.attempts.find((attempt) => same(attempt, key) && attempt.days.includes(day))
  }

  // Resolves once it is on disk; refuses a second for the same account and day.
  async begin(attempt: CheckinAttempt): Promise<void> {
    await this.change((state) => {
      if (state.attempts.some((each) => same(each, attempt) && attempt.days.some((day) => each.days.includes(day)))) throw new Error('今天已经提交过签到')
      return { ...state, attempts: [...state.attempts, attempt] }
    })
  }

  async settle(attemptId: string, changes: Partial<Pick<CheckinAttempt, 'days' | 'result' | 'claimed' | 'reward' | 'streakDays'>>): Promise<void> {
    await this.change((state) => ({ ...state, attempts: state.attempts.map((each) => each.attemptId === attemptId ? { ...each, ...changes } : each) }))
  }

  // Only for one that was certainly never sent.
  async release(attemptId: string): Promise<void> {
    await this.change((state) => ({ ...state, attempts: state.attempts.filter((each) => each.attemptId !== attemptId) }))
  }

  async close(): Promise<void> { await this.saving }

  // One at a time, in the order asked. Memory follows the disk: a change that could not be written is
  // no change, so a claim stays unconfirmed rather than forgotten.
  private change(next: (state: Stored) => Stored): Promise<void> {
    const saved = this.saving.then(async () => {
      const state = next(this.state)
      if (state === this.state) return
      if (this.locked) throw new Error('签到记录不可用')
      const kept = { ...state, attempts: state.attempts.filter((attempt) => attempt.startedAt > this.now() - KEPT_MS) }
      await writePrivateJson(this.file, kept, { flush: true })
      this.state = kept
    })
    this.saving = saved.catch(() => {})
    return saved
  }
}

const same = (a: CheckinAttemptKey, b: CheckinAttemptKey) => a.plugin === b.plugin && a.quota === b.quota && a.account === b.account
