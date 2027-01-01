import { randomUUID } from 'node:crypto'
import type { RpcConnection } from '@antumi/protocol'

// The same silence window as a foreground tool in ChatHost. A suspended computer
// cannot exchange progress, so give it a fresh window after waking.
const QUIET_MS = 30 * 60_000
const UNKNOWN = 'MCP 请求未收到完整响应，执行结果未知。请先核实结果，不要自动重试。'
type Message = Record<string, unknown>
function object(value: unknown): Message | undefined {
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : undefined
}

function silence(expire: () => void) {
  let timer: ReturnType<typeof setTimeout>
  const reset = () => {
    clearTimeout(timer)
    const due = Date.now() + QUIET_MS
    timer = setTimeout(() => {
      if (Date.now() - due >= 60_000) reset()
      else expire()
    }, QUIET_MS)
    timer.unref()
  }
  reset()
  return { reset, stop: () => clearTimeout(timer) }
}

export class McpRequestTimeout extends Error {}

function bounded<T>(operation: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = silence(() => reject(new McpRequestTimeout(UNKNOWN)))
    operation.then(resolve, reject).finally(timer.stop)
  })
}

// Each MCP operation owns its RPC connection. Its existing finally closes that
// connection on rejection. Never submit the operation again or time out a user decision.
export function watchedRpc(rpc: RpcConnection): RpcConnection {
  return {
    ...rpc,
    call(method, params) {
      if (method === 'conversations.askUser' || method === 'conversations.askCaller' || method === 'conversations.propose'
        || method === 'sources.proposeTask' || method.startsWith('browser.')) return rpc.call(method, params)
      return bounded(rpc.call(method, params))
    }
  }
}

type Pending = {
  timer: ReturnType<typeof silence>
  privateToken: boolean
  token: unknown
  progress: number
  questions: Set<unknown>
  abort: () => void
}

// One per external server. An event on one request never extends a sibling's wait.
// The caller gives us only messages that have passed the read-only filter.
export class McpRequestWatch {
  private readonly pending = new Map<unknown, Pending>()
  private readonly expired = new Set<unknown>()

  // line: the message as it arrived, where the caller gave it.
  constructor(private readonly write: (message: Message, line?: string) => void) {}

  agent(message: Message, abort: () => void = () => {}): boolean {
    const { method, id } = message
    if (method === 'notifications/cancelled') {
      const key = object(message.params)?.requestId
      this.retire(key, false)
    }
    if (method === undefined && id !== undefined) {
      for (const request of this.pending.values()) {
        if (request.questions.delete(id) && request.questions.size === 0) request.timer.reset()
      }
    }
    if (typeof method !== 'string' || id === undefined) return true
    if (this.pending.has(id)) return false
    // A reply to the request given up on may still arrive with this id, and would pass for this one's.
    if (this.expired.has(id)) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32600, message: '请求 id 与一个已结束等待的请求重复，未执行操作。' } })
      return false
    }
    const params = object(message.params)
    const meta = object(params?._meta)
    const privateToken = method === 'tools/call' && params !== undefined && meta?.progressToken === undefined
    const token = privateToken ? randomUUID() : meta?.progressToken
    // Ask for progress even if the agent didn't. Do not forward our own tokens to it.
    if (privateToken) message.params = { ...params, _meta: { ...meta, progressToken: token } }
    const timer = silence(() => this.retire(id, true))
    this.pending.set(id, { timer, token, privateToken, progress: -Infinity, questions: new Set(), abort })
    return true
  }

  // HTTP identifies the originating request even for server-initiated questions.
  // On stdio an unscoped question may be for any outstanding call.
  server(message: Message, origin?: unknown, line?: string): void {
    const { method, id } = message
    if (method === undefined && id !== undefined) {
      if (this.expired.delete(id)) return
      // One that matches no request is the agent's to judge: some servers answer 1 with '1', which clients accept.
      this.pending.get(id)?.timer.stop()
      this.pending.delete(id)
    } else if (method === 'notifications/progress') {
      const params = object(message.params)
      const progress = params?.progress
      if (typeof progress === 'number' && Number.isFinite(progress)) {
        for (const [key, request] of this.pending) {
          if (origin !== undefined && key !== origin) continue
          if (request.token == null || params?.progressToken !== request.token) continue
          if (progress > request.progress) {
            request.progress = progress
            if (!request.questions.size) request.timer.reset()
          }
          if (request.privateToken) return
        }
      }
    } else if (id !== undefined && (method === 'elicitation/create' || method === 'sampling/createMessage')) {
      for (const [key, request] of this.pending) {
        if (origin !== undefined && key !== origin) continue
        request.questions.add(id)
        request.timer.stop()
      }
    }
    this.write(message, line)
  }

  // Forget a completed HTTP exchange, including a stream that ended without its result.
  ended(id: unknown): void {
    this.retire(id, true)
    this.expired.delete(id)
  }

  close(): void {
    for (const request of this.pending.values()) request.timer.stop()
    this.pending.clear()
    this.expired.clear()
  }

  private retire(id: unknown, report: boolean): void {
    const request = this.pending.get(id)
    if (!request) return
    request.timer.stop()
    this.pending.delete(id)
    this.expired.add(id)
    request.abort()
    if (report) this.write({ jsonrpc: '2.0', id, error: { code: -32001, message: UNKNOWN } })
  }
}
