import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatItem } from '@antumi/protocol'
import { ChatStageSnapshot, type StageSummary } from './chat-stage-snapshot'

const ITEMS: ChatItem[] = [
  { id: 'u:1', stageId: 'stage-1', revision: 1, at: 100, kind: 'user', text: 'hello', images: [] },
  { id: 'a:1', stageId: 'stage-1', revision: 1, at: 200, kind: 'assistant', text: 'hi', streaming: false }
]
const SUMMARY: StageSummary = { items: ITEMS, messageIds: new Set(['u:1']), unfinishedTurn: false }

describe('ChatStageSnapshot', () => {
  let root: string
  let log: string
  let snapshot: ChatStageSnapshot
  const of = (build: string | null = 'build-1') => ChatStageSnapshot.of(root, 'conv', 'stage-1', build)

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'antumi-stage-snapshot-'))
    log = path.join(root, 'conv', 'stages', 'stage-1.jsonl')
    const made = of()
    if (!made) throw new Error('expected a snapshot')
    snapshot = made
    mkdirSync(path.dirname(log), { recursive: true })
    writeFileSync(log, '{"dir":"exit","at":1,"code":0,"stderr":""}\n')
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('round-trips what opening a stage needs', () => {
    expect(snapshot.read(log)).toBeNull()
    snapshot.write(log, SUMMARY)
    expect(snapshot.read(log)).toEqual(SUMMARY)
    expect(snapshot.file).toBe(path.join(root, 'conv', 'stages', 'stage-1.items.json'))
    expect(readdirSync(path.dirname(snapshot.file)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('falls back when the log grows', () => {
    snapshot.write(log, SUMMARY)
    writeFileSync(log, '{"dir":"exit","at":1,"code":0,"stderr":""}\n{"dir":"note","at":2,"level":"info","text":"later"}\n')
    expect(snapshot.read(log)).toBeNull()
  })

  it('falls back when only the mtime changes', () => {
    snapshot.write(log, SUMMARY)
    const later = new Date(Date.now() + 120_000)
    utimesSync(log, later, later)
    expect(snapshot.read(log)).toBeNull()
  })

  it('falls back on a snapshot another build wrote', () => {
    of('build-2')?.write(log, SUMMARY)
    expect(snapshot.read(log)).toBeNull()
  })

  it('keeps none from source, where no build is set', () => {
    expect(of(null)).toBeNull()
    expect(ChatStageSnapshot.of(root, 'conv', 'stage-1')).toBeNull()
  })

  it('falls back on a corrupt snapshot', () => {
    writeFileSync(snapshot.file, '{"version":2,"items":[]}')
    expect(snapshot.read(log)).toBeNull()
    writeFileSync(snapshot.file, 'not json')
    expect(snapshot.read(log)).toBeNull()
  })

  it('writes nothing, and throws nothing, without a log', () => {
    rmSync(log)
    snapshot.write(log, SUMMARY)
    expect(readdirSync(path.dirname(snapshot.file))).toEqual([])
  })
})
