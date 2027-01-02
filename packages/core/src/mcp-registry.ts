import { z } from 'zod'
import { McpRegistryEntry, type McpRegistryCatalog, type McpRegistrySearch } from '@antumi/protocol'
import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'
import { MCP_LISTINGS } from './mcp-registry-listings'
import { registryEntry, type McpListing } from './mcp-registry-entry'
import { limitedProviderText } from './provider-request'
import { Rejection } from './rejection'

const ENDPOINT = 'https://registry.modelcontextprotocol.io/v0.1/servers'
const TIMEOUT_MS = 8_000
const KEPT_MS = 24 * 60 * 60 * 1000
const PARALLEL = 8
const PAGE = 50
const MAX_BYTES = 8 * 1024 * 1024
// The registry answers a shorter search with an error.
const SHORTEST = 3
// Raised when registryEntry reads entries differently, so a day's copy is not kept from before.
const READING = 1

const Kept = z.object({ listed: z.string(), at: z.number(), entries: z.array(McpRegistryEntry) })
type Kept = z.infer<typeof Kept>
const Page = z.looseObject({ servers: z.array(z.unknown()).nullish(), metadata: z.looseObject({ nextCursor: z.string().nullish() }).nullish() })
const NameOnly = z.looseObject({ server: z.looseObject({ name: z.string() }) })

// Finds MCP servers in the official registry: the ones Antumi lists, read from it when the market's
// page is opened and kept for a day, and a search of all of it. It only reads; adding a server is
// the user saving the form (mcpServers.save).
export class McpRegistry {
  private kept: Kept | null = null
  private loaded = false
  private reading: Promise<McpRegistryCatalog> | null = null
  private readonly listed: string

  constructor(
    private readonly file: string,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
    private readonly now: () => number = Date.now,
    private readonly listings: readonly McpListing[] = MCP_LISTINGS
  ) {
    this.listed = JSON.stringify([READING, listings])
  }

  discover(): Promise<McpRegistryCatalog> {
    this.reading ??= this.read().finally(() => { this.reading = null })
    return this.reading
  }

  async search(query: string, cursor?: string): Promise<McpRegistrySearch> {
    const text = query.trim()
    const listed = cursor ? [] : await this.searchListed(text)
    if (text.length < SHORTEST) return { entries: listed, unsupported: 0, nextCursor: null }
    const url = new URL(ENDPOINT)
    url.searchParams.set('search', text)
    url.searchParams.set('version', 'latest')
    url.searchParams.set('limit', String(PAGE))
    if (cursor) url.searchParams.set('cursor', cursor)
    const page = Page.safeParse(await this.get(url.href)).data
    if (!page) throw new Rejection('mcp-registry-failed', 'MCP Registry 返回的内容无法识别')
    const shown = new Set(listed.map((entry) => entry.id))
    const found: McpRegistryEntry[] = []
    let unsupported = 0
    for (const raw of page.servers ?? []) {
      const name = NameOnly.safeParse(raw).data?.server.name
      const entry = registryEntry(raw, this.listings.find((listing) => listing.id === name))
      if (!entry) unsupported += 1
      else if (!shown.has(entry.id)) { shown.add(entry.id); found.push(entry) }
    }
    return { entries: [...listed, ...found], unsupported, nextCursor: page.metadata?.nextCursor || null }
  }

  // The registry matches names only, so what Antumi lists is also found by what it does, in Chinese too.
  private async searchListed(text: string): Promise<McpRegistryEntry[]> {
    const wanted = text.toLowerCase()
    const { entries } = await this.discover().catch(() => ({ entries: [] }))
    return entries.filter((entry) => {
      const keywords = this.listings.find((listing) => listing.id === entry.id)?.keywords ?? []
      // Not io.github, which half of them begin with.
      return [entry.id.replace(/^io\.github\./, ''), entry.title, entry.description, entry.descriptionZh ?? '', ...keywords].some((value) => value.toLowerCase().includes(wanted))
    })
  }

  private async read(): Promise<McpRegistryCatalog> {
    if (!this.loaded) {
      this.kept = Kept.safeParse(await readJsonIfExists(this.file).catch(() => undefined)).data ?? null
      this.loaded = true
    }
    const kept = this.kept
    const age = kept ? this.now() - kept.at : Infinity
    if (kept?.listed === this.listed && age >= 0 && age < KEPT_MS) return { entries: kept.entries, incomplete: false }

    const before = new Map(kept?.entries.map((entry) => [entry.id, entry]))
    const found = new Map<string, McpRegistryEntry>()
    let failure: unknown = null
    let answered = false
    let next = 0
    const work = async () => {
      // With no answer at all the rest would only time out one by one.
      while (next < this.listings.length && (answered || !failure)) {
        const listing = this.listings[next++]
        if (!listing) return
        try {
          const raw = await this.get(`${ENDPOINT}/${encodeURIComponent(listing.id)}/versions/latest`)
          answered = true
          const entry = raw === null ? null : registryEntry(raw, listing)
          if (entry?.id === listing.id) found.set(entry.id, entry)
          // Withdrawn: not to come back from the copy kept before.
          else before.delete(listing.id)
        } catch (error) {
          failure ??= error
        }
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, work))
    const entries = this.listings.flatMap(({ id }) => found.get(id) ?? before.get(id) ?? [])
    if (failure) {
      if (entries.length === 0) throw failure
      return { entries, incomplete: true }
    }
    this.kept = { listed: this.listed, at: this.now(), entries }
    await writePrivateJson(this.file, this.kept).catch((error: unknown) => console.error('[antumi-core] cannot keep the MCP catalog:', error instanceof Error ? error.message : error))
    return { entries, incomplete: false }
  }

  // null: the registry has no such server.
  private async get(url: string): Promise<unknown> {
    let response: Response
    let text: string | null
    try {
      response = await this.fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (response.status === 404) { await response.body?.cancel(); return null }
      text = await limitedProviderText(response, MAX_BYTES)
    } catch {
      throw new Rejection('mcp-registry-failed', '连不上 MCP Registry，检查网络后重试')
    }
    if (!response.ok) throw new Rejection('mcp-registry-failed', `MCP Registry 返回 ${response.status}`)
    try {
      return JSON.parse(text ?? '')
    } catch {
      throw new Rejection('mcp-registry-failed', 'MCP Registry 返回的内容无法识别')
    }
  }
}
