import { Worker } from 'node:worker_threads'
import { z } from 'zod'
import { ModelPrice, TokenRates, datedModel } from '@antumi/protocol'
import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'

// LiteLLM's public catalog: what a model costs before a release of the app can say so.
export const LIST_PRICES_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const MAX_PRICES = 2000
const HOUR_MS = 3600_000

const Entry = z.looseObject({
  litellm_provider: z.enum(['anthropic', 'openai', 'gemini']), mode: z.enum(['chat', 'responses']),
  input_cost_per_token: z.number().nonnegative(), output_cost_per_token: z.number().nonnegative()
})
const LONG_CONTEXT = /^input_cost_per_token_above_(\d+)k_tokens$/
const perMillion = (cost: number) => Math.round(cost * 1e12) / 1e6

// The catalog's entries as prices; one that does not read as expected is left out. `day` is the
// day it was fetched.
export function listPrices(catalog: Record<string, unknown>, day: string): ModelPrice[] {
  const found = new Map<string, { date: string; price: ModelPrice }>()
  for (const [key, value] of Object.entries(catalog)) {
    if (key === 'sample_spec') continue
    const parsed = Entry.safeParse(value)
    if (!parsed.success) continue
    const entry = parsed.data
    if (entry.input_cost_per_token === 0 && entry.output_cost_per_token === 0) continue
    const model = entry.litellm_provider === 'gemini' ? key.replace(/^gemini\//, '') : key
    if (/[/:]/.test(model)) continue
    const { name, date } = datedModel(model)
    // The undated name is the one kept up to date; among dated ones, the latest.
    const order = date ?? 'undated'
    const previous = found.get(name)
    if (previous && previous.date >= order) continue
    // A cost that is there but is no number fails the schema below, and the entry with it.
    const given = (field: string) => {
      const value = entry[field]
      return value === undefined || value === null ? undefined : typeof value === 'number' ? perMillion(value) : NaN
    }
    // A rate the catalog leaves out is the one beside it in its own tier (a cache read costs as
    // input, an hour's write as a write); one it names only below the tier holds above it too.
    const tier = (suffix: string, below?: TokenRates): TokenRates => {
      const at = (field: string, beside: number, lower?: number) => given(`${field}${suffix}`) ?? (lower !== undefined && given(field) !== undefined ? lower : beside)
      const input = given(`input_cost_per_token${suffix}`) ?? below?.input ?? NaN
      const cacheWrite = at('cache_creation_input_token_cost', input, below?.cacheWrite)
      return {
        input, output: given(`output_cost_per_token${suffix}`) ?? below?.output ?? NaN, cacheRead: at('cache_read_input_token_cost', input, below?.cacheRead),
        cacheWrite, cacheWrite1h: at('cache_creation_input_token_cost_above_1hr', cacheWrite, below?.cacheWrite1h)
      }
    }
    const rates = tier('')
    const tiers = Object.keys(entry).flatMap((field) => LONG_CONTEXT.exec(field)?.[1] ?? [])
    const above = tiers.reduce<string | null>((least, each) => least === null || Number(each) < Number(least) ? each : least, null)
    const price = ModelPrice.safeParse({
      model: name, source: LIST_PRICES_URL, updatedAt: day, validFrom: '2000-01-01', rates,
      ...(above === null ? {} : { longContext: { above: Number(above) * 1000, rates: tier(`_above_${above}k_tokens`, rates) } })
    })
    if (price.success) found.set(name, { date: order, price: price.data })
  }
  return [...found.values()].slice(0, MAX_PRICES).map(({ price }) => price)
}

export const ListRequest = z.object({ url: z.string(), etag: z.string().nullable() })
export type ListRequest = z.infer<typeof ListRequest>
export const ListAnswer = z.union([z.object({ unchanged: z.literal(true) }), z.object({ prices: z.array(ModelPrice), etag: z.string().nullable() })])
export type ListAnswer = z.infer<typeof ListAnswer>
const SavedList = z.object({ fetchedAt: z.number(), etag: z.string().nullable(), prices: z.array(ModelPrice) })
type SavedList = z.infer<typeof SavedList>

// Megabytes of JSON, fetched and parsed beside core's main thread.
function readInWorker(request: ListRequest, signal: AbortSignal): Promise<ListAnswer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url.endsWith('.ts') ? './list-prices-worker-dev.mjs' : './list-prices-worker.mjs', import.meta.url), { workerData: request })
    const stop = () => void worker.terminate()
    signal.addEventListener('abort', stop, { once: true })
    worker.once('message', (raw: unknown) => {
      const answer = ListAnswer.safeParse(raw)
      if (answer.success) resolve(answer.data)
      else reject(answer.error)
      stop()
    })
    worker.once('error', reject)
    worker.once('exit', (code) => { signal.removeEventListener('abort', stop); reject(new Error(`list prices worker exited (${code})`)) })
  })
}

// The day of the fetch says nothing about whether a price changed.
const content = (prices: readonly ModelPrice[]) => JSON.stringify(prices.map(({ updatedAt: _day, ...price }) => price).sort((a, b) => a.model < b.model ? -1 : 1))

// The online price list as last read, and when to read it again: only once a report asks for it.
export class ListPrices {
  private saved: SavedList | null = null
  private failedAt: number | null = null
  private loading: Promise<void> | null = null
  private refreshing: Promise<void> | null = null
  private readonly closing = new AbortController()

  constructor(private readonly file: string, private readonly changed: () => void,
    private readonly read: (request: ListRequest, signal: AbortSignal) => Promise<ListAnswer> = readInWorker, private readonly now: () => number = Date.now) {}

  // The list on disk, without waiting for a newer one.
  async prices(): Promise<readonly ModelPrice[]> {
    await this.load()
    void this.refresh()
    return this.saved?.prices ?? []
  }

  // Reads the list again if that is due; resolves once a read under way is over, failed or not.
  async refresh(): Promise<void> {
    await this.load()
    if (!this.refreshing && !this.closing.signal.aborted && !this.within(this.saved?.fetchedAt, 24 * HOUR_MS) && !this.within(this.failedAt, HOUR_MS)) {
      this.refreshing = this.readAgain().finally(() => { this.refreshing = null })
    }
    await this.refreshing
  }

  async close(): Promise<void> {
    this.closing.abort()
    await this.refreshing
  }

  private load(): Promise<void> {
    this.loading ??= readJsonIfExists(this.file).then((raw) => { this.saved = SavedList.safeParse(raw).data ?? null }, () => {})
    return this.loading
  }

  // A time ahead of the clock is one the clock was set back from, and holds nothing up.
  private within(at: number | null | undefined, span: number): boolean {
    const age = at == null ? -1 : this.now() - at
    return age >= 0 && age < span
  }

  private async readAgain(): Promise<void> {
    const previous = this.saved
    let answer: ListAnswer
    try {
      answer = await this.read({ url: LIST_PRICES_URL, etag: previous?.etag ?? null }, this.closing.signal)
    } catch { this.failedAt = this.now(); return }
    if (this.closing.signal.aborted) return
    if ('unchanged' in answer && !previous) { this.failedAt = this.now(); return }
    const prices = 'unchanged' in answer ? previous?.prices ?? [] : answer.prices
    const same = previous !== null && content(previous.prices) === content(prices)
    this.failedAt = null
    this.saved = { fetchedAt: this.now(), etag: 'unchanged' in answer ? previous?.etag ?? null : answer.etag, prices: same ? previous.prices : prices }
    // Unwritten, it still serves until core restarts.
    await writePrivateJson(this.file, this.saved).catch(() => {})
    if (!same) this.changed()
  }
}
