import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRpcClient } from '@antumi/protocol'
import { McpRequestWatch, watchedRpc } from './mcp-request-watch'
import { DeferredResults, resultTool } from './mcp-deferred'
import { McpHttpSession } from './mcp-http'
import { processGate } from './mcp-process-gate'
import { sendHttp } from './user-mcp-launch'

const minute = 60_000
const advance = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * minute)
const call = (id: string | number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'write', arguments: {}, _meta: { progressToken: id } } })
const reply = (id: string | number) => ({ jsonrpc: '2.0', id, result: {} })
const progress = (progressToken: string | number, progress: number) => ({ method: 'notifications/progress', params: { progressToken, progress } })
const receiptOf = (value: unknown) => {
  const found = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.exec(JSON.stringify(value))
  expect(found?.[0]).toBeTruthy()
  return found?.[0]
}
const check = (id: number, receipt: unknown) => ({ id, method: 'tools/call', params: { name: resultTool.name, arguments: { receipt } } })
const deferred = (id: number | string) => expect.objectContaining({ id, result: expect.objectContaining({ isError: false }) })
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
    expect(write).toHaveBeenLastCalledWith(deferred('1'))
    expect(cancel).not.toHaveBeenCalled()
    watch.server(reply('1'))
    expect(write).toHaveBeenCalledTimes(2)
    watch.server(progress(1, 1))
    await advance(19)
    expect(write).toHaveBeenLastCalledWith(deferred(1))
    watch.close()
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
    expect(write).toHaveBeenLastCalledWith(deferred(2))
    watch.agent(reply(4), abort)
    await advance(29)
    watch.agent({ method: 'notifications/cancelled', params: { requestId: 1 } }, abort)
    expect(abort).toHaveBeenCalledTimes(1)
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

  it('retains a quiet HTTP exchange, returns its exact result once queried and reuses the session', async () => {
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
    expect(first?.aborted).toBe(false)
    const receipt = receiptOf(write.mock.lastCall)
    await sendHttp(session, watch, check(4, receipt))
    await sendHttp(session, watch, call(5))
    const other = { ...call(3), params: { name: 'other' } }
    await sendHttp(session, watch, other)
    const result = { content: [{ type: 'text', text: 'complete' }] }
    late(Response.json({ id: 1, result }))
    await stuck
    await sendHttp(session, watch, check(6, receipt))
    expect(posted).toEqual([0, 1, 2, 3])
    expect(write.mock.calls.flat()).toEqual([reply(0), reply(2), deferred(1), deferred(4), deferred(5), reply(3), { jsonrpc: '2.0', id: 6, result }])
    watch.close()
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
    await sendHttp(session, watch, { ...call(2), params: { name: 'empty' } })
    await expect(sendHttp(session, watch, { ...call(3), params: { name: 'broken' } })).rejects.toThrow()
    watch.disconnect()
    await stuck
    expect(write.mock.calls.flat()).toEqual([progress(1, 1), deferred(1), timedOut(2), timedOut(3)])
    watch.close()
  })

  it('keeps a silent stdio result even hours later and never submits the receipt or a duplicate', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    const args = { a: 1, b: 2 }
    const action = (id: number, values: object) => ({ id, method: 'tools/call', params: { name: 'mutate', arguments: values } })
    expect(watch.agent(action(1, args))).toBe(true)
    await advance(300)
    expect(write).toHaveBeenCalledTimes(1)
    const receipt = receiptOf(write.mock.lastCall)
    expect(watch.agent(action(2, { b: 2, a: 1 }))).toBe(false)
    expect(receiptOf(write.mock.lastCall)).toBe(receipt)
    const line = '{"id":1,"result":{"big":9007199254740993}}'
    watch.server(JSON.parse(line), undefined, line)
    expect(write).toHaveBeenCalledTimes(2)
    expect(watch.agent(action(3, args))).toBe(false)
    expect(watch.agent(check(4, receipt))).toBe(false)
    expect(JSON.stringify(write.mock.lastCall)).toContain('9007199254740993')
    expect(watch.agent(check(5, receipt))).toBe(false)
    expect(JSON.stringify(write.mock.lastCall)).toContain('9007199254740993')
    const other = new McpRequestWatch((message) => write(message))
    expect(other.agent(check(6, receipt))).toBe(false)
    expect(write.mock.lastCall?.[0].result.isError).toBe(true)
    await advance(61)
    expect(watch.agent(check(7, receipt))).toBe(false)
    expect(write.mock.lastCall?.[0].result.isError).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retains the original core connection past the foreground wait', async () => {
    const send = vi.fn()
    const rpc = watchedRpc({ ...createRpcClient(send), close: vi.fn(), closed: Promise.resolve(), features: [] })
    const results = new DeferredResults()
    const start = vi.fn(async () => ({ output: await rpc.call('conversations.list', {}) }))
    const job = results.run('list', {}, start)
    await advance(31)
    const receipt = receiptOf(await job)
    expect(receiptOf(await results.run('list', {}, start))).toBe(receipt)
    expect(start).toHaveBeenCalledTimes(1)
    await advance(300)
    rpc.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }))
    await advance(1)
    expect(await results.run(resultTool.name, { receipt }, start)).toEqual({ output: [] })
    expect(start).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    results.close()
  })

  it('leaves a name collision intact and never forwards the local query', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    const remote = { name: resultTool.name }
    watch.agent({ id: 0, method: 'tools/list' })
    watch.server({ id: 0, result: { tools: [remote] } })
    const name = resultTool.name + '_'
    expect(write.mock.lastCall?.[0].result.tools).toEqual([remote, { ...resultTool, name }])
    expect(watch.agent({ id: 1, method: 'tools/call', params: { name } })).toBe(false)
    expect(watch.agent({ id: 2, method: 'tools/call', params: remote })).toBe(true)
    watch.close()
  })

  it('keeps a lost response unknown and does not keep an unbounded backlog', async () => {
    const write = vi.fn()
    const watch = new McpRequestWatch((message) => write(message))
    for (let i = 0; i < 17; i++) watch.agent({ ...call(i), params: { name: 'job' + i } })
    await advance(30)
    expect(write.mock.calls[16]?.[0]).toEqual(timedOut(16))
    const receipt = receiptOf(write.mock.calls[0])
    watch.ended(0)
    expect(write).toHaveBeenCalledTimes(17)
    expect(watch.agent(check(18, receipt))).toBe(false)
    expect(write.mock.lastCall?.[0].result.isError).toBe(true)
    watch.close()
    expect(vi.getTimerCount()).toBe(0)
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
