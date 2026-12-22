import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { generateNodeIdentity, nodeFingerprint, readNodeIdentity, writeNodeIdentity } from './node-identity'

// A node's own identity (docs/PRD 跨主机智能体团队, FR-01): one id and one fingerprint per home
// folder, stable across restarts, generated on first ask and never rewritten once written.
describe('node identity', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-nodeid-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('reads null from a home with no identity yet', () => {
    expect(readNodeIdentity(dir)).toBeNull()
  })

  it('writes and reads back the same identity', () => {
    const written = writeNodeIdentity(dir, { nodeId: '11111111-1111-4111-8111-111111111111', publicKeyFingerprint: 'fp-a' })
    expect(written.nodeId).toBe('11111111-1111-4111-8111-111111111111')
    expect(written.publicKeyFingerprint).toBe('fp-a')
    expect(readNodeIdentity(dir)).toEqual(written)
  })

  it('keeps the first identity written, never overwrites it', () => {
    const first = writeNodeIdentity(dir, { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' })
    writeNodeIdentity(dir, { nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    expect(readNodeIdentity(dir)).toEqual(first)
  })

  it('reads null from garbage, not throwing', () => {
    writeNodeIdentity(dir, { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' })
    writeFileSync(path.join(dir, 'node.json'), 'not json', 'utf8')
    expect(readNodeIdentity(dir)).toBeNull()
  })

  it('derives a fresh identity when asked for one', () => {
    const identity = generateNodeIdentity()
    expect(identity.nodeId).toMatch(/^[0-9a-f-]{36}$/)
    expect(identity.publicKeyFingerprint).toBeTruthy()
    // Two fresh identities never collide.
    expect(generateNodeIdentity().nodeId).not.toBe(identity.nodeId)
  })

  it('derives the same fingerprint from the same node id', () => {
    const a = nodeFingerprint('node-a')
    const b = nodeFingerprint('node-a')
    expect(a).toBe(b)
    expect(a).not.toBe(nodeFingerprint('node-b'))
  })
})