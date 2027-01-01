import { describe, expect, it } from 'vitest'
import { createRpcClient, type RpcConnection } from '@antumi/protocol'
import { testCore, TEST_HOST } from './test-host'
import { cleanWorktrees, forgetHistory, scanWorktrees, startWorktreeUpdates, useWorktrees } from './worktree-store'

const outside = {
  externalId: '6dc5c83e-4e08-47b8-a75c-6b8b6aac76e0', path: 'C:\\tmp\\external', repo: 'C:\\project', branch: null, taskId: null, planning: false,
  changes: 0, unmerged: null, alone: false, locked: false, touchedAt: 1, size: null, place: 'elsewhere'
}
const legacy = {
  id: 'id', path: 'C:\\tmp\\legacy', agent: null, owner: null, sessionId: null, createdAt: 1, endedAt: null,
  blocker: 'history', size: null, counting: false
}

function setup(features: string[], capped = false) {
  const requests: { method: string; params: unknown }[] = []
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame)
    requests.push({ method: request.method, params: request.params })
    const result = request.method === 'worktrees.list' ? [outside] : request.method === 'worktrees.forgetHistory' ? true : {
      full: capped && !!request.params.scope && !request.params.resume,
      entries: [legacy, { ...legacy, id: 'duplicate', path: 'c:/tmp/external' }], truncated: true
    }
    client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
  })
  const rpc: RpcConnection = { ...client, features, close: () => {}, closed: new Promise(() => {}), home: { windows: true, path: 'C:\\home' } }
  const stop = startWorktreeUpdates(TEST_HOST)
  testCore.setState({ rpc, connection: 'connected' })
  return { requests, stop, rpc, read: useWorktrees.of(TEST_HOST).getState }
}

describe('worktree inventory', () => {
  it('loads on demand, deduplicates registered paths and applies sizing without another Git call', async () => {
    const { requests, stop, rpc, read } = setup(['worktrees', 'external-worktrees', 'agent-temp', 'worktree-safe-clean'])
    try {
      expect(read().list).toBeNull()
      expect(requests).toEqual([])
      await scanWorktrees(TEST_HOST, { scope: 'C:\\tmp' })
      expect(requests).toEqual([
        { method: 'worktrees.list', params: { external: true } },
        { method: 'worktrees.temps', params: { scope: 'C:\\tmp' } }
      ])
      expect(read()).toMatchObject({ list: [], external: [outside], truncated: true })
      expect(read().temps[0]).toMatchObject(legacy)
      expect(read().temps[1]?.blocker).toBe('history')
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, size: 20, unsafe: true }] } }))
      expect(read().external[0]).toMatchObject({ size: 20, protected: 'worktree-unsafe' })
      expect(read().external[0]?.measurementUnsafe).toBe(true)
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: 'c:/TMP/external', size: 22, unsafe: false }] } }))
      expect(read().external[0]).toMatchObject({ size: 22, measurementUnsafe: false, protected: 'worktree-unsafe' })
      expect(requests).toHaveLength(2)
      await scanWorktrees(TEST_HOST, { project: 'C:\\project' })
      expect(requests[2]?.params).toMatchObject({ project: 'C:\\project', refresh: true })
      await scanWorktrees(TEST_HOST, { before: 9 })
      expect(requests[4]).toEqual({ method: 'worktrees.temps', params: { before: 9 } })
    } finally { stop() }
  })

  it('retains discovery independently of the registry after forgetting an entry at capacity', async () => {
    const { requests, stop, read } = setup(['worktrees', 'external-worktrees', 'agent-temp', 'worktree-safe-clean'], true)
    try {
      const scope = 'C:\\tmp'
      await scanWorktrees(TEST_HOST, { scope })
      expect(read()).toMatchObject({ scope, truncated: true, full: true })
      await scanWorktrees(TEST_HOST, { before: 9 })
      expect(read().full).toBe(true)
      await forgetHistory(TEST_HOST, outside.externalId)
      await scanWorktrees(TEST_HOST)
      expect(read()).toMatchObject({ scope, truncated: true, full: false })
      await scanWorktrees(TEST_HOST, { scope: read().scope, resume: true })
      expect(requests.at(-1)).toEqual({ method: 'worktrees.temps', params: { scope, resume: true } })
    } finally { stop() }
  })

  it('rechecks just the skipped path without dropping registry or duplicate protection', async () => {
    const { requests, stop, rpc, read } = setup(['worktrees', 'external-worktrees', 'agent-temp', 'worktree-safe-clean'])
    try {
      await scanWorktrees(TEST_HOST)
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, size: null, deferred: true }] } }))
      expect(read().external[0]).toMatchObject({ measurementDeferred: true, measurementUnsafe: false })
      const checking = scanWorktrees(TEST_HOST, { recheck: read().external[0] })
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, size: null, deferred: true }] } }))
      await checking
      expect(requests.slice(2)).toEqual([{ method: 'worktrees.list', params: { paths: [outside.path], project: outside.repo, external: true, refresh: true } }])
      expect(read().temps).toHaveLength(2)
      expect(read().external[0]?.measurementDeferred).not.toBe(true)
      expect(read().external[0]?.protected).toBe('worktree-unsafe')
    } finally { stop() }
  })

  it('does not send new methods or settings to an older core', async () => {
    const { requests, stop, read } = setup(['worktrees'])
    try {
      await scanWorktrees(TEST_HOST, { project: 'C:\\project' })
      expect(read().external[0]?.protected).toBe('worktree-unsafe')
      expect(await cleanWorktrees(TEST_HOST, [outside.path], false, outside.externalId)).toBeNull()
      expect(requests).toEqual([{ method: 'worktrees.list', params: {} }])
    } finally { stop() }
  })
})
