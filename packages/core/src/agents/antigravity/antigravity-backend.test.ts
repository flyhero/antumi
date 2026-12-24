import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { clearAgyCliProbeCache, detectAgyCli } from './antigravity-backend'

describe('detectAgyCli', () => {
  let root: string | undefined
  afterEach(() => {
    clearAgyCliProbeCache()
    if (root) rmSync(root, { recursive: true, force: true })
    root = undefined
  })

  it('keeps a failed probe for a short while, then tries again after the cache is cleared', async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'agy-probe-'))
    const countFile = path.join(root, 'count')
    const binary = path.join(root, 'agy')
    writeFileSync(countFile, '')
    writeFileSync(binary, `#!/bin/sh\necho probe >> "${countFile}"\nexit 1\n`)
    chmodSync(binary, 0o755)
    const pathEnv = root
    const first = await detectAgyCli(pathEnv, 'darwin')
    expect(first).toMatchObject({ version: null, supportsAcp: false })
    const afterFirst = readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length
    expect(afterFirst).toBeGreaterThan(0)
    await detectAgyCli(pathEnv, 'darwin')
    expect(readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length).toBe(afterFirst)
    clearAgyCliProbeCache()
    await detectAgyCli(pathEnv, 'darwin')
    expect(readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length).toBe(afterFirst * 2)
  })
})
