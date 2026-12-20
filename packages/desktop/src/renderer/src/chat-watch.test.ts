import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createRpcClient } from '@antumi/protocol'
import { olderChatParams, useChat } from './chat-state'
import { holdChat, useFailedChatWatches } from './chat-watch'

// A client whose core answers a watch with an empty page, and remembers what it was asked.
function fakeRpc(features: string[] = [], page: object = { items: [], before: null }) {
  const calls: string[] = []
  const params: unknown[] = []
  const client = createRpcClient((frame) => {
    const request = z.object({ id: z.number(), method: z.string(), params: z.unknown() }).parse(JSON.parse(frame))
    calls.push(request.method)
    params.push(request.params)
    const result = request.method === 'conversations.watchChat' ? page : { ok: true }
    queueMicrotask(() => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result })))
  })
  return { calls, params, features, call: client.call }
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('holding a chat', () => {
  it('lets holders fall back to local messages on failure until the last one leaves', async () => {
    const rpc = { features: [], call: async () => { throw new Error('unavailable') } }
    const first = holdChat(rpc, 'failed')
    const second = holdChat(rpc, 'failed')
    await settled()
    first()
    expect(useFailedChatWatches.getState().has('failed')).toBe(true)
    second()
    expect(useFailedChatWatches.getState().has('failed')).toBe(false)
  })

  it('ignores a late watch failure after reopening the same chat', async () => {
    const previous = holdChat({ features: [], call: async () => { throw new Error('unavailable') } }, 'reopened')
    previous()
    const release = holdChat(fakeRpc(), 'reopened')
    await settled()
    expect(useFailedChatWatches.getState().has('reopened')).toBe(false)
    release()
  })

  it('watches it once for every holder, and lets go only when the last one does', async () => {
    const rpc = fakeRpc()
    const first = holdChat(rpc, 'c1')
    const second = holdChat(rpc, 'c1')
    await settled()
    expect(rpc.calls).toEqual(['conversations.watchChat'])
    expect(useChat.getState().c1).toBeDefined()
    first()
    first()
    expect(rpc.calls).toEqual(['conversations.watchChat'])
    expect(useChat.getState().c1).toBeDefined()
    second()
    expect(rpc.calls).toEqual(['conversations.watchChat', 'conversations.unwatchChat'])
    expect(useChat.getState().c1).toBeUndefined()
  })

  it('keeps the page for a holder that came while the first fetch was out, though the first let go', async () => {
    const rpc = fakeRpc()
    const first = holdChat(rpc, 'c2')
    const second = holdChat(rpc, 'c2')
    first()
    await settled()
    expect(useChat.getState().c2).toBeDefined()
    second()
  })

  it('opens on the newest items where core can page through a stage it cuts short', async () => {
    const stage = '7b0f2c1e-8c55-4c47-9b8f-3d8a1c2e9f10'
    const rpc = fakeRpc(['chat-page-resume'], { items: [], before: null, truncated: true, resume: { stage, item: 'u:a/b' } })
    const release = holdChat(rpc, 'c3')
    await settled()
    expect(rpc.params[0]).toEqual({ id: 'c3', limit: 300 })
    const cursor = useChat.getState().c3?.before
    expect(cursor).toBe(`${stage}/u:a/b`)
    expect(olderChatParams(cursor!)).toEqual({ before: stage, beforeItem: 'u:a/b' })
    expect(olderChatParams(stage)).toEqual({ before: stage })
    release()
  })

  it('takes whole stages from a core that cannot page through one', async () => {
    const rpc = fakeRpc()
    const release = holdChat(rpc, 'c4')
    await settled()
    expect(rpc.params[0]).toEqual({ id: 'c4' })
    release()
  })
})
