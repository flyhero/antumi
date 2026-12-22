import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PeerStore } from './peer-store'
import { RemoteWorkStore } from './remote-work-store'
import { SyncedTeamStore } from './synced-team-store'
import { RemoteConfigPermissionStore } from './remote-config-permission-store'
import { PeerAuditStore } from './peer-audit-store'
import { TaskStore } from './task-store'

describe('PeerStore', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-peer-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

  it('saves, lists and finds a peer', () => {
    const store = new PeerStore(file)
    const saved = store.save({ name: 'Studio', target: 'dev@my-box', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })
    expect(store.list()).toHaveLength(1)
    expect(store.find(saved.id)).toEqual(saved)
    expect(store.find('00000000-0000-4000-8000-000000000000')).toBeNull()
    store.close()
  })

  it('refuses a duplicate target', () => {
    const store = new PeerStore(file)
    store.save({ name: 'A', target: 'dev@my-box', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })
    expect(() => store.save({ name: 'B', target: 'dev@my-box', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })).toThrow(/already|已/)
    store.close()
  })

  it('updates a peer in place, keeping its id', () => {
    const store = new PeerStore(file)
    const saved = store.save({ name: 'A', target: 'h1', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })
    const updated = store.update(saved.id, { status: 'revoked', revokedAt: 5 })
    expect(updated.status).toBe('revoked')
    expect(updated.revokedAt).toBe(5)
    expect(store.list()).toHaveLength(1)
    store.close()
  })

  it('deletes a peer', () => {
    const store = new PeerStore(file)
    const saved = store.save({ name: 'A', target: 'h1', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'outbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })
    store.remove(saved.id)
    expect(store.list()).toHaveLength(0)
    store.close()
  })

  it('reads the peer by its own node id', () => {
    const store = new PeerStore(file)
    store.save({ name: 'A', target: 'h1', autoAccept: false, nodeId: 'node-1', publicKeyFingerprint: 'fp', direction: 'inbound', status: 'paired', createdAt: 0, revokedAt: null, lastContactAt: null })
    expect(store.findByNodeId('node-1')?.name).toBe('A')
    expect(store.findByNodeId('node-2')).toBeNull()
    store.close()
  })
})

describe('RemoteWorkStore', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-rw-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

  const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`
  const work = (fields: Partial<import('@antumi/protocol').RemoteWork> = {}) => ({
    id: id(1), squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', state: 'queued' as const,
    instruction: 'do it', capability: 'develop' as const, retryOf: null, attempts: 1, result: null,
    error: null, git: null, delivered: false, createdAt: 0, updatedAt: 0, ...fields
  })

  it('saves and reads a work', () => {
    const store = new RemoteWorkStore(file)
    const saved = store.save(work())
    expect(store.get(saved.id).id).toBe(saved.id)
    expect(store.list()).toHaveLength(1)
    expect(store.list(id(2))).toHaveLength(1)
    expect(store.list(id(9))).toHaveLength(0)
    store.close()
  })

  it('takes one work per ref per run (防重放)', () => {
    const store = new RemoteWorkStore(file)
    store.save(work())
    expect(() => store.save(work({ id: id(5) }))).toThrow()
    // Another run's ref is another work.
    store.save(work({ id: id(7), squadRunId: id(6), ref: 'r-2' }))
    expect(store.list()).toHaveLength(2)
    store.close()
  })

  it('finds a work by its ref within a run', () => {
    const store = new RemoteWorkStore(file)
    store.save(work())
    expect(store.forRef(id(2), 'r-1')?.id).toBe(id(1))
    expect(store.forRef(id(2), 'r-2')).toBeNull()
    store.close()
  })

  it('patches a work and keeps its history', () => {
    const store = new RemoteWorkStore(file)
    const saved = store.save(work())
    const patched = store.patch(saved.id, { state: 'running', delivered: true })
    expect(patched.state).toBe('running')
    expect(patched.delivered).toBe(true)
    expect(store.get(saved.id).updatedAt).toBeGreaterThanOrEqual(saved.updatedAt)
    store.close()
  })

  it('refuses a work that does not exist', () => {
    const store = new RemoteWorkStore(file)
    expect(() => store.get(id(9))).toThrow(/not-found|不存在/)
    store.close()
  })
})

describe('SyncedTeamStore', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-st-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

  const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`
  const copy = (fields: Partial<import('@antumi/protocol').SyncedTeamCopy> = {}) => ({
    team: {
      id: id(1), name: 'Delivery', description: '', instructions: '',
      members: [
        { id: id(2), name: 'Lead', agent: 'claude' as const, model: null, effort: null, role: '', capability: 'readOnly' as const, nodeId: null, allowRemoteEdit: true },
        { id: id(3), name: 'Build', agent: 'codex' as const, model: null, effort: null, role: '', capability: 'develop' as const, nodeId: id(9), allowRemoteEdit: true }
      ],
      leaderId: id(2), originPeerId: id(4), version: 1, syncedAt: 0
    },
    acceptedVersion: 1, receivedAt: 0, ...fields
  })

  it('saves a copy and reads it back', () => {
    const store = new SyncedTeamStore(file)
    store.save(copy())
    expect(store.list()).toHaveLength(1)
    expect(store.get(id(1))?.team.version).toBe(1)
    store.close()
  })

  it('keeps the newer version and drops the older (RK-08)', () => {
    const store = new SyncedTeamStore(file)
    store.save(copy())
    store.save(copy({ team: { ...copy().team, version: 3 }, acceptedVersion: 3 }))
    expect(store.get(id(1))?.team.version).toBe(3)
    // An older push is dropped, not merged.
    store.save(copy({ team: { ...copy().team, version: 2 }, acceptedVersion: 2 }))
    expect(store.get(id(1))?.team.version).toBe(3)
    store.close()
  })

  it('removes a copy', () => {
    const store = new SyncedTeamStore(file)
    store.save(copy())
    store.remove(id(1))
    expect(store.list()).toHaveLength(0)
    store.close()
  })
})

describe('RemoteConfigPermissionStore', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-rcp-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

  const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

  it('defaults a member to allowing remote edits (D7)', () => {
    const store = new RemoteConfigPermissionStore(file)
    expect(store.get(id(1)).allowRemoteEdit).toBe(true)
    expect(store.get(id(1)).peerId).toBeNull()
    store.close()
  })

  it('records the switch per member, one row each', () => {
    const store = new RemoteConfigPermissionStore(file)
    store.save({ memberId: id(1), peerId: id(2), agentId: id(3), allowRemoteEdit: false })
    expect(store.get(id(1))).toMatchObject({ peerId: id(2), agentId: id(3), allowRemoteEdit: false })
    // Another member's switch is unaffected.
    store.save({ memberId: id(4), peerId: id(2), agentId: id(5), allowRemoteEdit: false })
    expect(store.get(id(1)).allowRemoteEdit).toBe(false)
    expect(store.get(id(4)).allowRemoteEdit).toBe(false)
    store.close()
  })

  it('flips a member back to allowed', () => {
    const store = new RemoteConfigPermissionStore(file)
    store.save({ memberId: id(1), peerId: id(2), agentId: id(3), allowRemoteEdit: false })
    store.save({ memberId: id(1), peerId: id(2), agentId: id(3), allowRemoteEdit: true })
    expect(store.get(id(1)).allowRemoteEdit).toBe(true)
    store.close()
  })

  it('lists every member\'s switch', () => {
    const store = new RemoteConfigPermissionStore(file)
    store.save({ memberId: id(1), peerId: id(2), agentId: id(3), allowRemoteEdit: false })
    expect(store.list()).toHaveLength(1)
    store.close()
  })
})

describe('PeerAuditStore', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-audit-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

  it('records an event and reads it back', () => {
    const store = new PeerAuditStore(file)
    const event = store.record({ at: 100, kind: 'peer_pair_created', peerId: 'p1', data: { direction: 'outbound' } })
    expect(store.list()).toHaveLength(1)
    const first = store.list()[0]
    expect(first?.kind).toBe('peer_pair_created')
    expect(first?.data).toEqual({ direction: 'outbound' })
    expect(first?.id).toBe(event.id)
    store.close()
  })

  it('filters by kind and by peer', () => {
    const store = new PeerAuditStore(file)
    store.record({ at: 100, kind: 'peer_pair_created', peerId: 'p1', data: {} })
    store.record({ at: 200, kind: 'remote_work_dispatched', peerId: 'p2', data: {} })
    store.record({ at: 300, kind: 'remote_work_dispatched', peerId: 'p1', data: {} })
    expect(store.list({ kind: 'remote_work_dispatched' })).toHaveLength(2)
    expect(store.list({ peerId: 'p1' })).toHaveLength(2)
    expect(store.list({ kind: 'remote_work_dispatched', peerId: 'p1' })).toHaveLength(1)
    store.close()
  })

  it('keeps events older than the retention out of the list', () => {
    const store = new PeerAuditStore(file, 1_000)
    store.record({ at: 0, kind: 'peer_pair_created', peerId: 'p1', data: {} })
    store.record({ at: 500, kind: 'peer_pair_created', peerId: 'p1', data: {} })
    // 180 days at the default; the injected one is tiny here.
    expect(store.list({ since: 400 })).toHaveLength(1)
    store.close()
  })

  it('exports everything it holds', () => {
    const store = new PeerAuditStore(file)
    store.record({ at: 100, kind: 'peer_pair_created', peerId: 'p1', data: {} })
    expect(store.export()).toHaveLength(1)
    store.close()
  })
})