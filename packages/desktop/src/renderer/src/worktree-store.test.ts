import { describe, expect, it } from 'vitest'
import { createRpcClient, type RpcConnection } from '@antumi/protocol'
import { TEST_HOST } from './test-host'
import type { HostKey } from '../../shared/backend-location'
import { coreOf, registerHost, removeHost } from './hosts'
import { cleanWorktrees, continueSizes, forgetHistory, scanWorktrees, startWorktreeUpdates, useWorktrees } from './worktree-store'

const outside = {
  externalId: '6dc5c83e-4e08-47b8-a75c-6b8b6aac76e0', path: 'C:\\tmp\\external', repo: 'C:\\project', branch: null, taskId: null, planning: false,
  changes: 0, unmerged: null, alone: false, locked: false, touchedAt: 1, size: null, place: 'elsewhere'
}
const measurementId = '8a11b441-6ea5-4511-b830-89f66af90901'
const legacy = {
  id: 'id', path: 'C:\\tmp\\legacy', agent: null, owner: null, sessionId: null, createdAt: 1, endedAt: null,
  blocker: 'history', size: null, counting: false
}

function setup(features: string[], capped = false, host: HostKey = TEST_HOST) {
  const requests: { method: string; params: unknown }[] = []
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame)
    requests.push({ method: request.method, params: request.params })
    const result = request.method === 'worktrees.continue' ? [{ path: outside.path, size: 44, measurementId }] :
      request.method === 'worktrees.list' ? [features.includes('storage-progress')
        ? request.params.after ? { ...outside, path: 'D:/another', size: 4 }
          : { ...outside, measurementId, measurementDeferred: true, counting: false, scanned: 4, nextPath: outside.path } : outside] : request.method === 'worktrees.forgetHistory' ? true : {
      next: request.params.before ? 4 : 9,
      full: capped && !!request.params.scope && !request.params.resume,
      entries: [legacy, { ...legacy, id: 'duplicate', path: 'c:/tmp/external' }], truncated: true
    }
    client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
  })
  const rpc: RpcConnection = { ...client, features, close: () => {}, closed: new Promise(() => {}), home: { windows: true, path: 'C:\\home' } }
  const stop = startWorktreeUpdates(host)
  coreOf(host).setState({ rpc, connection: 'connected' })
  return { requests, stop, rpc, read: useWorktrees.of(host).getState }
}

describe('worktree inventory', () => {
  it('retires parent and checkout together in two subscribers, even during a page read', async () => {
    const other = 'ssh:second'
    registerHost(other)
    const features = ['worktrees', 'external-worktrees', 'agent-temp', 'storage-progress', 'worktree-safe-clean']
    const clients = [setup(features), setup(features, false, other)]
    try {
      const parent = { path: 'C:/tmp', measurementId: outside.externalId }
      const tree = { path: outside.path, measurementId }
      for (const host of [TEST_HOST, other] as const) {
        await scanWorktrees(host)
        const store = useWorktrees.of(host)
        store.setState({ temps: [{ ...store.getState().temps[0]!, ...parent, size: 80 }] })
      }
      const page = scanWorktrees(TEST_HOST, { after: outside.path })
      for (const { rpc } of clients) {
        for (const change of [{ expired: true, deferred: true, size: null }, { size: 99 }]) {
          const sizes = [parent, tree].map((entry) => ({ ...entry, ...change }))
          rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes } }))
        }
      }
      await page
      for (const { read } of clients) {
        for (const row of [read().external[0], read().temps[0]]) expect(row).toMatchObject({ size: null, measurementExpired: true })
      }
      expect(clients.map(({ requests }) => requests.length)).toEqual([3, 2])
    } finally {
      for (const client of clients) client.stop()
      removeHost(other)
    }
  })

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
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, size: 20, unsafe: true, incomplete: false }] } }))
      expect(read().external[0]).toMatchObject({ size: 20 })
      expect(read().external[0]).toMatchObject({ measurementUnsafe: true, measurementIncomplete: false })
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: 'c:/TMP/external', size: 22, unsafe: false }] } }))
      expect(read().external[0]).toMatchObject({ size: 22, measurementUnsafe: false })
      expect(requests).toHaveLength(2)
      await scanWorktrees(TEST_HOST, { project: 'C:\\project' })
      expect(requests[2]?.params).toMatchObject({ project: 'C:\\project', refresh: true })
      await scanWorktrees(TEST_HOST, { before: 9 })
      expect(requests[4]).toEqual({ method: 'worktrees.temps', params: { before: 9 } })
    } finally { stop() }
  })

  it('resumes just the loaded measurement without rewinding pagination or accepting a stale update', async () => {
    const { requests, stop, rpc, read } = setup(['worktrees', 'external-worktrees', 'agent-temp', 'worktree-safe-clean', 'storage-progress'])
    try {
      const scope = 'C:\\tmp'
      await scanWorktrees(TEST_HOST, { scope })
      await scanWorktrees(TEST_HOST, { before: read().next })
      await scanWorktrees(TEST_HOST, { scope, resume: true })
      expect(read().next).toBe(4)
      expect(read().after).toBe(outside.path)
      await scanWorktrees(TEST_HOST, { after: read().after })
      expect(requests.at(-1)?.params).toEqual({ external: true, pageSize: 24, after: outside.path })
      expect(read().after).toBeUndefined()
      expect(read().next).toBe(4)
      expect(read().external).toHaveLength(2)
      expect(read().temps).toHaveLength(2)
      rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, size: 22, measurementId: outside.externalId }] } }))
      expect(read().external[0]?.scanned).toBe(4)
      await continueSizes(TEST_HOST)
      expect(requests.at(-1)).toEqual({ method: 'worktrees.continue', params: { ids: [measurementId] } })
      expect(requests.filter((entry) => entry.method === 'worktrees.list')).toHaveLength(2)
      expect(read().external[0]).toMatchObject({ size: 44, measurementDeferred: false })
      expect(read().external[0]?.protected).toBeUndefined()
    } finally { stop() }
  })

  it('restarts retired measurements in place and prefers a notification over a late continuation', async () => {
    const { requests, stop, rpc, read } = setup(['worktrees', 'external-worktrees', 'agent-temp', 'worktree-safe-clean', 'storage-progress', 'storage-restart'])
    const notify = (size: number | null, expired = false) => rpc.receive(JSON.stringify({
      jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, measurementId, size, expired, deferred: expired }] }
    }))
    try {
      await scanWorktrees(TEST_HOST)
      await scanWorktrees(TEST_HOST, { before: 9 })
      const store = useWorktrees.of(TEST_HOST)
      store.setState({ external: read().external.map((row) => ({ ...row, counting: true })) })
      notify(null, true)
      expect(read().external[0]).toMatchObject({ counting: false, measurementExpired: true })
      await continueSizes(TEST_HOST, read().external[0])
      expect(requests.at(-1)?.method).toBe('worktrees.list')
      expect(read()).toMatchObject({ next: 4, after: outside.path })
      const pending = continueSizes(TEST_HOST)
      notify(88)
      await pending
      expect(read().external[0]).toMatchObject({ size: 88, counting: false })
      const temp = { ...read().temps[0]!, id: measurementId, measurementExpired: true, measurementDeferred: true }
      store.setState({ temps: [...read().temps, temp] })
      await continueSizes(TEST_HOST, temp)
      expect(requests.at(-1)).toEqual({ method: 'worktrees.temps', params: { id: measurementId, refresh: true } })
      expect(read()).toMatchObject({ next: 4, after: outside.path })
      expect(read().temps).toHaveLength(2)
      expect(read().external[0]?.size).toBe(88)
    } finally { stop() }
  })

  it('keeps the retirement notice even when a replacement finishes during pagination', async () => {
    const { stop, read, rpc } = setup(['worktrees', 'external-worktrees', 'agent-temp', 'worktree-safe-clean', 'storage-progress', 'storage-restart'])
    try {
      await scanWorktrees(TEST_HOST)
      const page = scanWorktrees(TEST_HOST, { before: 9 })
      for (const update of [
        { measurementId, expired: true, deferred: true, size: null },
        { measurementId: outside.externalId, size: 99 }
      ]) rpc.receive(JSON.stringify({ jsonrpc: '2.0', method: 'worktrees.changed', params: { sizes: [{ path: outside.path, ...update }] } }))
      await page
      expect(read().external[0]).toMatchObject({ counting: false, measurementExpired: true, size: null })
      expect(read()).toMatchObject({ next: 4, after: outside.path })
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

  it('rechecks just the skipped path without letting history block a valid checkout', async () => {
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
      expect(read().external[0]?.protected).toBeUndefined()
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
