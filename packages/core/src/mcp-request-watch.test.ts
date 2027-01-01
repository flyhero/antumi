import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRpcClient } from '@antumi/protocol'
import { McpRequestWatch, watchedRpc } from './mcp-request-watch'
import { McpHttpSession } from './mcp-http'
import { processGate } from './mcp-process-gate'
import { sendHttp } from './user-mcp-launch'

const minute = 60_000
const advance = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * minute)
const call = (id: string | number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'write', arguments: {}, _meta: { progressToken: id } } })
const reply = (id: string | number) => ({ jsonrpc: '2.0', id, result: {} })
const progress = (progressToken: string | number, progress: number) => ({ method: 'notifications/progress', params: { progressToken, progress } })
const timedOut = (id: string | number) => expect.objectContaining({ id, error: expect.objectContaining({ code: -32001, message: expect.stringContaining('执行结果未知') }) })

describe('independent MCP requests', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('only extends an advancing progress token, even for ids with the same spelling', async () => {
    const write = vi.fn()
    const cancel = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    watch.agent(call(1), cancel)
    watch.agent(call('1'), cancel)
    await advance(20)
    watch.server(progress(1, 1))
    await advance(11)
    expect(write).toHaveBeenLastCalledWith(timedOut('1'))
    expect(cancel).toHaveBeenCalledTimes(1)
    watch.server(reply('1'))
    expect(write).toHaveBeenCalledTimes(2)
    watch.server(progress(1, 1))
    await advance(19)
    expect(write).toHaveBeenLastCalledWith(timedOut(1))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('answers a request that reuses an id given up on, rather than leaving it unanswered', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    watch.agent(call(1))
    await advance(30)
    expect(watch.agent(call(1))).toBe(false)
    expect(write).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: 1, error: expect.objectContaining({ code: -32600 }) })
  })

  it('can request progress on behalf of an agent and finish a long call exactly once', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    const request = { ...call(3), params: { name: 'render', _meta: { other: 1 } } }
    watch.agent(request, vi.fn())
    const meta = Object.fromEntries(Object.entries(request.params._meta))
    expect(meta).toMatchObject({ other: 1, progressToken: expect.any(String) })
    for (let i = 0; i < 4; i++) {
      await advance(25)
      watch.server(progress(String(meta.progressToken), i))
    }
    watch.server(reply(3))
    await advance(60)
    expect(write).toHaveBeenCalledExactlyOnceWith(reply(3))
  })

  it('suspends a request waiting for user input and respects explicit cancellation', async () => {
    const write = vi.fn()
    const abort = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    watch.agent(call(1), abort)
    watch.agent(call(2), abort)
    watch.server({ id: 4, method: 'elicitation/create' }, 1)
    await advance(65)
    expect(write).toHaveBeenLastCalledWith(timedOut(2))
    watch.agent(reply(4), abort)
    await advance(29)
    watch.agent({ method: 'notifications/cancelled', params: { requestId: 1 } }, abort)
    expect(abort).toHaveBeenCalledTimes(2)
    watch.server(reply(1))
    await advance(60)
    expect(write).toHaveBeenCalledTimes(2)
  })

  it('gives a suspended computer a fresh window', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    watch.agent(call(7), vi.fn())
    vi.setSystemTime(Date.now() + 60 * minute)
    await advance(31)
    expect(write).not.toHaveBeenCalled()
    watch.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts just the stalled HTTP exchange, ignores late replies and reuses the session', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    const posted: unknown[] = []
    let first: AbortSignal | null | undefined
    let late!: (response: Response) => void
    const session = new McpHttpSession('http://test', {}, async (_, init) => {
      const doc = JSON.parse(String(init?.body))
      posted.push(doc.id)
      if (doc.method === 'initialize') return Response.json(reply(0), { headers: { 'mcp-session-id': 'same' } })
      expect(new Headers(init?.headers).get('mcp-session-id')).toBe('same')
      if (doc.id === 1) {
        first = init?.signal
        return new Promise((resolve) => { late = resolve })
      }
      return Response.json(reply(doc.id))
    })
    await sendHttp(session, watch, { id: 0, method: 'initialize' })
    const stuck = sendHttp(session, watch, call(1))
    await sendHttp(session, watch, call(2))
    await advance(30)
    await stuck
    expect(first?.aborted).toBe(true)
    late(Response.json(reply(1), { headers: { 'mcp-session-id': 'stale' } }))
    await advance(1)
    await sendHttp(session, watch, call(3))
    expect(posted).toEqual([0, 1, 2, 3])
    expect(write.mock.calls.flat()).toEqual([reply(0), reply(2), timedOut(1), reply(3)])
  })

  it('releases an open SSE stream and reports missing or broken results once', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    const session = new McpHttpSession('http://test', {}, async (_, init) => {
      const { id } = JSON.parse(String(init?.body))
      if (id === 2) return new Response('', { status: 200 })
      if (id === 3) return new Response('{')
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify(progress(1, 1))+'\n\n'))
        init?.signal?.addEventListener('abort', () => controller.close())
      } }), { headers: { 'content-type': 'text/event-stream' } })
    })
    const stuck = sendHttp(session, watch, call(1))
    await advance(31)
    await stuck
    await sendHttp(session, watch, call(2))
    await expect(sendHttp(session, watch, call(3))).rejects.toThrow()
    expect(write.mock.calls.flat()).toEqual([progress(1, 1), timedOut(1), timedOut(2), timedOut(3)])
  })

  it('does not let a timed out ownership check authorize the tool', async () => {
    const rpc = watchedRpc({ ...createRpcClient(vi.fn()), close: vi.fn(), closed: Promise.resolve(), features: [] })
    const gate = processGate(async () => (await rpc.call('conversations.ownsProcess', { id: 'chat', pid: 1 })).owns)
    const refusal = gate()
    await advance(30)
    expect(await refusal).toContain('未执行操作')
  })

  it('bounds a missing core reply without failing an independent call or replaying it', async () => {
    const send = vi.fn()
    const rpc = watchedRpc({ ...createRpcClient(send), close: vi.fn(), closed: Promise.resolve(), features: [] })
    const failure = expect(rpc.call('todos.list', { id: 'chat' })).rejects.toThrow('执行结果未知')
    await advance(29)
    const second = rpc.call('conversations.list', {})
    await advance(2)
    await failure
    rpc.receive(JSON.stringify({ jsonrpc: '2.0', id: 2, result: [] }))
    expect(await second).toEqual([])
    expect(send).toHaveBeenCalledTimes(2)
  })
})
