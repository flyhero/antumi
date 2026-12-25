import { parentPort, workerData } from 'node:worker_threads'
import { setGlobalDispatcher } from 'undici'
import { z } from 'zod'
import { ListRequest, listPrices, type ListAnswer } from './list-prices'
import { readProxySettings, systemProxyDispatcher } from './system-proxy'

const MAX_BYTES = 32 * 1024 * 1024

async function read({ url, etag }: ListRequest): Promise<ListAnswer> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000), headers: { 'User-Agent': 'Antumi', ...(etag ? { 'If-None-Match': etag } : {}) } })
  if (response.status === 304) return { unchanged: true }
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error('price list too large')
    chunks.push(chunk)
  }
  const catalog = z.record(z.string(), z.unknown()).parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  const prices = listPrices(catalog, new Date().toISOString().slice(0, 10))
  // JSON, but not the catalog: the list from before is worth more than an empty one.
  if (!prices.length) throw new Error('no prices in the list')
  return { prices, etag: response.headers.get('etag') }
}

// Core routes its fetches by the system's proxy, but a worker thread has a dispatcher of its own.
const proxy = await readProxySettings()
setGlobalDispatcher(systemProxyDispatcher(() => proxy))
parentPort?.postMessage(await read(ListRequest.parse(workerData)))
