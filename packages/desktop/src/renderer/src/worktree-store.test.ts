import { describe, expect, it } from 'vitest'
import { createRpcClient, type RpcConnection } from '@antumi/protocol'
import { testCore, TEST_HOST } from './test-host'
import { scanWorktrees, startWorktreeUpdates, useWorktrees } from './worktree-store'

const outside = {
  path: 'C:\\tmp\\external', repo: 'C:\\project', branch: null, taskId: null, planning: false,
  changes: 0, unmerged: null, alone: false, locked: false, touchedAt: 1, size: null, place: 'elsewhere'
}
const legacy = {
  id: 'id', path: 'C:\\tmp\\legacy', agent: null, owner: null, sessionId: null, createdAt: 1, endedAt: null,
  blocker: 'history', size: null, counting: false
}

function setup(features: string[]) {
  const requests: { method: string; params: unknown }[] = []
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame)
    requests.push({ method: request.method, params: request.params })
    const result = request.method === 'worktrees.list' ? [outside] : {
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
    const { requests, stop, rpc, read } = setup(['worktrees', 'external-worktrees', 'agent-temp'])
    try {
      expect(read().list).toBeNull()
      expect(requests).toEqual([])
      await scanWorktrees(TEST_HOST, { scope: 'C:\\tmp' })
      expect(requests).toEqual([
        { method: 'worktrees.list', params: { external: true } },
        { method: 'worktrees.temps', params: { scope: 'C:\\tmp' } }
      ])
      expect(read()).toMatchObject({ list: [], external: [outside], temps: [legacy], truncated: true })
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, size: 20, unsafe: true }] } }))
      expect(read().external[0]).toMatchObject({ size: 20, protected: 'worktree-unsafe' })
      expect(requests).toHaveLength(2)
    } finally { stop() }
  })

  it('does not send new methods or settings to an older core', async () => {
    const { requests, stop } = setup(['worktrees'])
    try {
      await scanWorktrees(TEST_HOST, { project: 'C:\\project' })
      expect(requests).toEqual([{ method: 'worktrees.list', params: {} }])
    } finally { stop() }
  })
})
