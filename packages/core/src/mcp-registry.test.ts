import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { McpRegistry } from './mcp-registry'
import { MCP_LISTINGS } from './mcp-registry-listings'
import type { McpListing } from './mcp-registry-entry'

let dir = ''
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-registry-')) })
afterEach(() => rm(dir, { recursive: true, force: true }))

const LISTINGS: McpListing[] = [
  { id: 'com.a/mcp', category: 'data', zh: '查询数据库' },
  { id: 'io.github.b/tool', category: 'search', zh: '联网', keywords: ['搜索'] }
]
const server = (name: string) => ({ server: { name, description: 'Does things', version: '1', remotes: [{ type: 'streamable-http', url: `https://${name.split('/')[1]}.example/${name.length}` }] } })

function registry(answer: (url: URL) => unknown, now = { at: 1000 }) {
  const asked: URL[] = []
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input))
    asked.push(url)
    const body = answer(url)
    return body instanceof Response ? body : Response.json(body)
  }
  return { asked, now, open: (listings = LISTINGS) => new McpRegistry(path.join(dir, 'kept.json'), fetchImpl, () => now.at, listings) }
}
const named = (url: URL) => decodeURIComponent(url.pathname.split('/').at(-3) ?? '')

describe('McpRegistry', () => {
  it('reads the listed servers once a day, over restarts too', async () => {
    const { asked, now, open } = registry((url) => server(named(url)))
    expect((await open().discover()).entries.map((entry) => entry.id)).toEqual(['com.a/mcp', 'io.github.b/tool'])
    await open().discover()
    expect(asked).toHaveLength(2)
    now.at += 25 * 60 * 60 * 1000
    await open().discover()
    expect(asked).toHaveLength(4)
  })

  it('asks again once the list changes', async () => {
    const { asked, open } = registry((url) => server(named(url)))
    await open().discover()
    await open([...LISTINGS, { id: 'com.c/mcp', category: 'data', zh: '' }]).discover()
    expect(asked).toHaveLength(5)
  })

  it('keeps a server it could not read from before, and says so; one withdrawn goes', async () => {
    let down = false
    const { now, open } = registry((url) => {
      if (down && named(url) === 'com.a/mcp') return new Response('', { status: 503 })
      return down ? new Response('', { status: 404 }) : server(named(url))
    })
    await open().discover()
    down = true
    now.at += 25 * 60 * 60 * 1000
    const again = await open().discover()
    expect(again).toMatchObject({ incomplete: true, entries: [{ id: 'com.a/mcp' }] })
    expect(again.entries).toHaveLength(1)
  })

  it('refuses with a stable reason when nothing can be read', async () => {
    const { open } = registry(() => { throw new Error('offline') })
    await expect(open().discover()).rejects.toMatchObject({ reason: 'mcp-registry-failed' })
    await expect(open().search('weather')).rejects.toMatchObject({ reason: 'mcp-registry-failed' })
  })

  it('searches the registry, the listed servers that match first and once', async () => {
    const { asked, open } = registry((url) => url.searchParams.has('search')
      ? { servers: [server('com.z/tool'), server('io.github.b/tool'), { server: { name: 'com.q/sse', version: '1' } }], metadata: { nextCursor: 'next' } }
      : server(named(url)))
    const kept = open()
    const first = await kept.search('tool')
    expect(first.entries.map((entry) => [entry.id, entry.official])).toEqual([['io.github.b/tool', true], ['com.z/tool', false]])
    expect(first).toMatchObject({ unsupported: 1, nextCursor: 'next' })
    await kept.search('tool', first.nextCursor ?? '')
    expect(asked.at(-1)?.searchParams.get('cursor')).toBe('next')
  })

  it('finds listed servers by Chinese and by text too short for the registry, without asking it', async () => {
    const { asked, open } = registry((url) => server(named(url)))
    const kept = open()
    expect((await kept.search('搜索')).entries.map((entry) => entry.id)).toEqual(['io.github.b/tool'])
    expect(asked.every((url) => !url.searchParams.has('search'))).toBe(true)
    // Not the io.github every other name begins with.
    expect((await kept.search('io')).entries).toEqual([])
  })
})

it('lists each server once, under a name of its own', () => {
  expect(new Set(MCP_LISTINGS.map((listing) => listing.id)).size).toBe(MCP_LISTINGS.length)
  expect(new Set(MCP_LISTINGS.map((listing) => listing.name)).size).toBe(MCP_LISTINGS.length)
})
