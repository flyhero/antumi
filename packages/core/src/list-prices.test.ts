import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LIST_PRICES_URL, ListPrices, listPrices, type ListAnswer, type ListRequest } from './list-prices'

const day = '2026-12-23'
const claude = { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 }
const convert = (catalog: Record<string, unknown>) => listPrices(catalog, day)
const names = (catalog: Record<string, unknown>) => convert(catalog).map((price) => price.model)

describe('listPrices', () => {
  it('takes each cost per million tokens, without float noise', () => {
    expect(convert({ 'claude-next': { ...claude, input_cost_per_token: 1.1e-6, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6, cache_creation_input_token_cost_above_1hr: 6e-6 } })).toEqual([
      { model: 'claude-next', source: LIST_PRICES_URL, updatedAt: day, validFrom: '2000-01-01', rates: { input: 1.1, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 } }])
  })
  it('falls back to the input price for the cache, and to a short write for an hour\'s', () => {
    expect(convert({ a: claude, b: { ...claude, cache_creation_input_token_cost: 4e-6, cache_read_input_token_cost: null } }).map((price) => price.rates)).toEqual([
      { input: 3, output: 15, cacheRead: 3, cacheWrite: 3, cacheWrite1h: 3 }, { input: 3, output: 15, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 4 }])
  })
  it('keeps the chat models of the three providers under their own names', () => {
    expect(names({
      'claude-a': claude, 'gpt-a': { ...claude, litellm_provider: 'openai', mode: 'responses' }, 'gemini/gemini-a': { ...claude, litellm_provider: 'gemini' },
      'gemini-b': { ...claude, litellm_provider: 'vertex_ai-language-models' }, 'claude-image': { ...claude, mode: 'image_generation' },
      'us/claude-a': claude, 'ft:gpt-a': { ...claude, litellm_provider: 'openai' }, 'gemini/tuned/a': { ...claude, litellm_provider: 'gemini' }
    })).toEqual(['claude-a', 'gpt-a', 'gemini-a'])
  })
  it('names a dated snapshot without its date, an undated entry winning in either order', () => {
    const at = (input: number) => ({ ...claude, input_cost_per_token: input / 1e6 })
    const inputs = (catalog: Record<string, unknown>) => convert(catalog).map((price) => [price.model, price.rates.input])
    expect(inputs({ 'a-20260101': at(1), a: at(2), 'a-20260301': at(3) })).toEqual([['a', 2]])
    expect(inputs({ a: at(2), 'a-2026-01-01': at(1) })).toEqual([['a', 2]])
    expect(inputs({ 'a-20260301': at(3), 'a-2026-01-01': at(1) })).toEqual([['a', 3]])
  })
  it('reads the lowest long-context tier: a rate named only below it holds, one never named is the one beside it', () => {
    expect(convert({ a: { ...claude, cache_read_input_token_cost: 3e-7, input_cost_per_token_above_512k_tokens: 9e-6, input_cost_per_token_above_200k_tokens: 6e-6,
      input_cost_per_token_above_100k_tokens_priority: 1e-5, output_cost_per_token_above_200k_tokens: 2.25e-5, cache_creation_input_token_cost_above_1hr_above_200k_tokens: 1.2e-5 } })[0]?.longContext)
      .toEqual({ above: 200_000, rates: { input: 6, output: 22.5, cacheRead: 0.3, cacheWrite: 6, cacheWrite1h: 12 } })
  })
  it('skips what it cannot read', () => {
    expect(names({
      sample_spec: claude, text: 'claude', nothing: null, list: [], free: { ...claude, input_cost_per_token: 0, output_cost_per_token: 0 }, missing: { ...claude, output_cost_per_token: undefined },
      worded: { ...claude, input_cost_per_token: '3e-6' }, negative: { ...claude, cache_read_input_token_cost: -1 }, cache: { ...claude, cache_read_input_token_cost: 'free' }, endless: { ...claude, input_cost_per_token: 1e308 }, good: claude
    })).toEqual(['good'])
  })
  it('stops at 2000 prices', () => {
    expect(convert(Object.fromEntries(Array.from({ length: 2100 }, (_, index) => [`m${index}`, claude])))).toHaveLength(2000)
  })
})

const HOUR = 3600_000
const start = Date.parse('2026-12-23T08:00:00Z')
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'antumi-list-prices-'))
  roots.push(root)
  const file = path.join(root, 'list-prices.json'), clock = { at: start }
  const read = vi.fn<(request: ListRequest, signal: AbortSignal) => Promise<ListAnswer>>(), changed = vi.fn()
  const open = () => new ListPrices(file, changed, read, () => clock.at)
  // A report's question, once whatever read it started is over.
  const ask = async (list: ListPrices) => { const prices = await list.prices(); await list.refresh(); return prices.map((price) => price.model) }
  return { file, clock, read, changed, open, ask, saved: async (): Promise<unknown> => JSON.parse(await readFile(file, 'utf8')) }
}
const answer = (models: string[], etag: string, on = day): ListAnswer => ({ prices: listPrices(Object.fromEntries(models.map((model) => [model, claude])), on), etag })

describe('ListPrices', () => {
  it('reads once a report asks, without holding it up, and not again for a day', async () => {
    const { clock, read, changed, open, ask } = await setup()
    let arrive: (answer: ListAnswer) => void = () => {}
    read.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve }))
    const list = open()
    expect(read).not.toHaveBeenCalled()
    expect(await list.prices()).toEqual([])
    expect(await list.prices()).toEqual([])
    arrive(answer(['a'], 'one'))
    await list.refresh()
    expect(changed).toHaveBeenCalledTimes(1)
    clock.at += 24 * HOUR - 1
    expect(await ask(list)).toEqual(['a'])
    expect(read.mock.calls.map(([request]) => request)).toEqual([{ url: LIST_PRICES_URL, etag: null }])
    clock.at += 1
    read.mockResolvedValueOnce(answer(['a'], 'one'))
    await ask(list)
    expect(read.mock.calls[1]?.[0]).toEqual({ url: LIST_PRICES_URL, etag: 'one' })
  })
  it('keeps the list after a failure, and tries again only an hour later', async () => {
    const { clock, read, changed, open, ask } = await setup()
    read.mockResolvedValueOnce(answer(['a'], 'one'))
    const list = open()
    await ask(list)
    clock.at += 24 * HOUR
    read.mockRejectedValue(new Error('offline'))
    expect(await ask(list)).toEqual(['a'])
    clock.at += HOUR - 1
    expect(await ask(list)).toEqual(['a'])
    expect(read).toHaveBeenCalledTimes(2)
    clock.at += 1
    await ask(list)
    expect(read).toHaveBeenCalledTimes(3)
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('keeps an unchanged list for another day', async () => {
    const { clock, read, changed, open, ask, saved } = await setup()
    read.mockResolvedValueOnce(answer(['a'], 'one')).mockResolvedValueOnce({ unchanged: true })
    const list = open()
    await ask(list)
    clock.at += 25 * HOUR
    await ask(list)
    expect(await saved()).toMatchObject({ fetchedAt: clock.at, etag: 'one', prices: [{ model: 'a' }] })
    clock.at += 23 * HOUR
    expect(await ask(list)).toEqual(['a'])
    expect(read).toHaveBeenCalledTimes(2)
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('saves a changed list for the next start, and says so only when a price differs', async () => {
    const { clock, read, changed, open, ask } = await setup()
    read.mockResolvedValueOnce(answer(['a'], 'one')).mockResolvedValueOnce(answer(['b', 'a'], 'two', '2026-12-24')).mockResolvedValueOnce(answer(['a', 'b'], 'three', '2026-12-25'))
    await ask(open())
    clock.at += 24 * HOUR
    const next = open()
    expect(await ask(next)).toEqual(['a'])
    expect(await ask(next)).toEqual(['b', 'a'])
    expect(changed).toHaveBeenCalledTimes(2)
    clock.at += 24 * HOUR
    const last = open()
    await ask(last)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(read.mock.calls.map(([request]) => request.etag)).toEqual([null, 'one', 'two'])
  })
  it('starts over from a file it cannot read', async () => {
    const { file, read, open, ask } = await setup()
    await writeFile(file, '{"fetchedAt":')
    read.mockResolvedValue(answer(['a'], 'one'))
    const list = open()
    expect(await ask(list)).toEqual([])
    expect(await ask(list)).toEqual(['a'])
  })
  it('stops a read under way when closed, and starts none after', async () => {
    const { read, changed, open, ask } = await setup()
    read.mockImplementation((_request, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('stopped'))) }))
    const list = open()
    await list.prices()
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    await list.close()
    await ask(list)
    expect(read).toHaveBeenCalledTimes(1)
    expect(changed).not.toHaveBeenCalled()
  })
})
