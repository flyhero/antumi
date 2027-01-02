import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { writePrivateJson } from '@antumi/protocol/node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as health from './mcp-liveness'
import { mcpUnavailable } from './mcp-ready-file'

describe('MCP event loop', () => {
  let dir: string
  let file: string
  const report = { ready: true, pid: process.pid, probe: 'a'.repeat(24) }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'antumi-probe-'))
    file = path.join(dir, 'stage.json')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('answers concurrent challenges independently and leaves only the stage marker', async () => {
    const server = health.watchMcpProbes(file)
    try {
      await server.ready()
      const marker = JSON.parse(await readFile(file, 'utf8'))
      expect(marker.probe).toMatch(/^[a-f0-9]{24}$/)
      expect(await Promise.all([health.probeMcp(file, marker.probe), health.probeMcp(file, marker.probe)])).toEqual(['responsive', 'responsive'])
      expect(await mcpUnavailable(file)).toBe(false)
    } finally { await server.close() }
    expect(await readdir(dir)).toEqual(['stage.json'])
  })

  // A watched directory is reported seconds late on a busy Mac, and a watched file misses what
  // is written while its watch is set anew.
  it('answers every one of many challenges well within the wait', async () => {
    const server = health.watchMcpProbes(file)
    try {
      await server.ready()
      const { probe } = JSON.parse(await readFile(file, 'utf8'))
      for (let round = 0; round < 20; round++) {
        const results = await Promise.all(Array.from({ length: 5 }, () => health.probeMcp(file, probe, undefined, 1_000)))
        expect(results).toEqual(Array(5).fill('responsive'))
      }
    } finally { await server.close() }
  })

  it('ignores a live server from an earlier launch and stops waiting when cancelled', async () => {
    const old = health.watchMcpProbes(file)
    const controller = new AbortController()
    const challenges = `${file}.${report.probe}.ping`
    try {
      // The newer server's files are there, and nobody answers on them.
      await writeFile(challenges, '')
      await writeFile(`${file}.${report.probe}.pong`, '')
      await writePrivateJson(file, report)
      expect(await health.probeMcp(file, report.probe, undefined, 80)).toBe('timeout')
      const checking = health.probeMcp(file, report.probe, controller.signal)
      await vi.waitFor(async () => expect((await readFile(challenges, 'utf8')).trim().split('\n')).toHaveLength(2))
      controller.abort()
      expect(await checking).toBe('unknown')
    } finally { await old.close() }
  })

  it('treats missing storage and old, malformed or unreadable markers as inconclusive', async () => {
    const probe = vi.spyOn(health, 'probeMcp')
    expect(await mcpUnavailable(file)).toBe(false)
    for (const marker of [{ ready: true, pid: process.pid }, { ...report, probe: '../another' }, { ...report, pid: 0 }]) {
      await writePrivateJson(file, marker)
      expect(await mcpUnavailable(file)).toBe(false)
    }
    expect(probe).not.toHaveBeenCalled()
    expect(await health.probeMcp(path.join(dir, 'missing', 'marker'), report.probe)).toBe('unknown')
  })

  it('requires two unanswered challenges from one live process', async () => {
    await writePrivateJson(file, report)
    const probe = vi.spyOn(health, 'probeMcp').mockResolvedValue('timeout')
    expect(await mcpUnavailable(file)).toBe(true)
    expect(probe).toHaveBeenCalledTimes(2)
    probe.mockResolvedValueOnce('timeout').mockResolvedValueOnce('responsive')
    expect(await mcpUnavailable(file)).toBe(false)
    probe.mockResolvedValueOnce('unknown')
    expect(await mcpUnavailable(file)).toBe(false)
    expect(probe).toHaveBeenCalledTimes(5)
  })

  it('abandons a stale result when a new instance publishes readiness mid-probe', async () => {
    await writePrivateJson(file, report)
    const probe = vi.spyOn(health, 'probeMcp').mockImplementation(async () => {
      await writePrivateJson(file, { ...report, probe: 'b'.repeat(24) })
      return 'timeout'
    })
    expect(await mcpUnavailable(file)).toBe(false)
    expect(probe).toHaveBeenCalledOnce()
  })
})
