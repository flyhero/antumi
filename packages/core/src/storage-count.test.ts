import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { AgentTemp } from '@antumi/protocol'
import { directoryIdentity } from './directory-identity'
import { StorageCounts } from './storage-count'

it('continues a paged count across single-entry budgets and counts only wholly internal links once', async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'counts-')))
  const counts = new StorageCounts(() => {}, Date.now)
  try {
    const dir = path.join(base, 'temp')
    mkdirSync(dir)
    mkdirSync(path.join(dir, 'nested'))
    writeFileSync(path.join(dir, 'a'), Buffer.alloc(65536))
    linkSync(path.join(dir, 'a'), path.join(dir, 'nested', 'b'))
    writeFileSync(path.join(base, 'outside'), Buffer.alloc(65536))
    linkSync(path.join(base, 'outside'), path.join(dir, 'shared'))
    const row = AgentTemp.parse({ id: 'id', path: dir, agent: null, owner: null, sessionId: null,
      createdAt: 1, endedAt: null, blocker: 'history', size: null })
    const batch = new Set<string>()
    counts.request(row, (await directoryIdentity(dir))!, 10000, false, batch)
    for (let scanned = 1; scanned <= 4; scanned++) {
      const [update] = await counts.run(batch, 1, scanned > 1)
      expect(update).toMatchObject({ scanned, size: null, deferred: true, measurementId: row.measurementId })
    }
    const [done] = await counts.run(batch, 1, true)
    expect(done?.size).toBe(65536)
    expect(await counts.run(batch, 1, true)).toEqual([])
  } finally {
    await counts.close()
    rmSync(base, { recursive: true })
  }
})
