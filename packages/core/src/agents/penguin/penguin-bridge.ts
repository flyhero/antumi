import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ACP_LITERAL_PROMPT } from '../acp/acp-dialect'

// PenguinHarness runs an Agent inside its own local server and serves it over its Agent API (AMSP):
// `POST /agents/:project/:agent/runs` streams one run's records as SSE, a new conversation is named
// by its first `session_meta`, and the conversation continues by the `session_id` the next run
// sends. A tool call the agent's approval mode leaves for an answer waits on the Session's approvals
// resource until the caller allows or denies it. This bridge speaks ACP to Antumi on stdio's other
// side and AMSP here, as the ACP server PenguinHarness does not ship would have, so Antumi's
// generic ACP driver runs it. No process or socket: penguin-bridge-main.ts gives it the connection
// and the stdio.

export type PenguinFetch = (input: string, init?: RequestInit) => Promise<Response>

export type PenguinBridgeOptions = {
  // The Agent API base URL, e.g. http://localhost:7364/api/amsp/v1
  baseUrl: string
  // <projectId>/<agentId>
  agentId: string
  // The key from the Agent's API tab; null for keyless access.
  apiKey: string | null
  send: (frame: unknown) => void
  version?: string
  fetchImpl?: PenguinFetch
}

class AcpError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

const Frame = z.looseObject({ id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional(), error: z.unknown().optional() })
const Opening = z.looseObject({ cwd: z.string().catch(''), mcpServers: z.array(z.unknown()).catch([]), sessionId: z.string().optional() })
const SessionRef = z.looseObject({ sessionId: z.string() })
const PromptBlock = z.looseObject({ type: z.string(), text: z.string().optional(), data: z.string().optional(), mimeType: z.string().optional() })
const Prompt = z.looseObject({ sessionId: z.string(), prompt: z.array(PromptBlock), _meta: z.looseObject({ [ACP_LITERAL_PROMPT]: z.boolean().optional() }).nullish() })
const ModeChange = z.looseObject({ sessionId: z.string(), modeId: z.string() })
const Outcome = z.looseObject({ outcome: z.looseObject({ outcome: z.string(), optionId: z.string().optional() }) })
const ErrorBody = z.looseObject({ error: z.looseObject({ code: z.string().optional(), message: z.string().optional() }) })

const Record = z.looseObject({
  type: z.string(),
  payload: z.looseObject({ type: z.string().optional() }),
  origin: z.array(z.string()).optional()
})

// model_msg payloads this bridge reads; anything else is ignored.
const PartialText = z.looseObject({ type: z.literal('partial_text'), event_type: z.string().optional(), text: z.string().catch('') })
const FullText = z.looseObject({ type: z.literal('text'), role: z.string().optional(), text: z.string().catch('') })
const PartialThinking = z.looseObject({ type: z.literal('partial_thinking'), event_type: z.string().optional(), thinking: z.string().catch('') })
const FullThinking = z.looseObject({ type: z.literal('thinking'), thinking: z.string().catch('') })
const PartialToolCall = z.looseObject({ type: z.literal('partial_tool_call'), event_type: z.string().optional(), name: z.string().catch(''), arguments: z.string().catch(''), tool_call_id: z.string() })
const FullToolCall = z.looseObject({ type: z.literal('tool_call'), name: z.string().catch(''), arguments: z.string().catch(''), tool_call_id: z.string() })
const PartialToolOutput = z.looseObject({ type: z.literal('partial_tool_call_output'), event_type: z.string().optional(), output: z.string().catch(''), tool_call_id: z.string() })
const FullToolOutput = z.looseObject({ type: z.literal('tool_call_output'), output: z.string().catch(''), status: z.string().catch('completed'), tool_call_id: z.string() })

const SessionMeta = z.looseObject({ session_id: z.string(), model_context_window: z.union([z.number(), z.string()]).optional() })
const TokenUsage = z.looseObject({ session: z.looseObject({ total: z.number().catch(0) }).optional() })
const RequestEnd = z.looseObject({ status: z.string(), error_code: z.string().optional(), error_message: z.string().optional(), retry_in_ms: z.number().optional() })
const Abort = z.looseObject({ error_code: z.string().optional(), error_message: z.string().optional() })

const Approvals = z.looseObject({
  approvals: z.array(z.looseObject({
    tool_call: z.looseObject({ name: z.string().catch('tool'), arguments: z.string().catch(''), tool_call_id: z.string() }),
    origin: z.array(z.string()).optional()
  })).catch([])
})

const OPTIONS = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject', kind: 'reject_once', name: 'Reject' }
]

// PenguinHarness tool names mapped to the ACP kinds Antumi shows.
function kindOf(name: string): string {
  const lower = name.toLowerCase()
  if (/(exec|bash|shell|terminal|command|run_code)/.test(lower)) return 'execute'
  if (/(write|edit|patch|create_file|delete)/.test(lower)) return 'edit'
  if (/(read|list|cat|file)/.test(lower)) return 'read'
  if (/(search|grep|glob|find)/.test(lower)) return 'search'
  if (/(fetch|http|web|browse)/.test(lower)) return 'fetch'
  return 'other'
}

function locationsOf(name: string, input: unknown): { path: string }[] {
  if (!input || typeof input !== 'object') return []
  const record = input as Record<string, unknown>
  const file = typeof record.path === 'string' ? record.path : typeof record.file_path === 'string' ? record.file_path : typeof record.filePath === 'string' ? record.filePath : null
  return file && kindOf(name) !== 'execute' ? [{ path: file }] : []
}

function parseArguments(raw: string): unknown {
  try { return JSON.parse(raw) } catch { return raw }
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
})

type ToolCallState = { name: string; output: string }

type Session = {
  id: string
  cwd: string
  amspId: string | null
  contextWindow: number | null
  busy: boolean
  cancelled: boolean
  error: string | null
  // The last streamed message of each kind, so its complete record is not shown twice.
  streamedText: boolean
  streamedThinking: boolean
  toolCalls: Map<string, ToolCallState>
  answered: Set<string>
}

// One SSE event: its name (control frames only), id and joined data lines.
type SseEvent = { event?: string; id?: string; data: string }

function parseSseEvent(block: string): SseEvent | null {
  let event: string | undefined
  let id: string | undefined
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'id') id = value
    else if (field === 'data') data.push(value)
  }
  if (data.length === 0 && event === undefined) return null
  return { event, id, data: data.join('\n') }
}

function httpError(status: number, body: string): string {
  let code: string | undefined
  let message: string | undefined
  try {
    const parsed = ErrorBody.safeParse(JSON.parse(body)).data
    code = parsed?.error.code
    message = parsed?.error.message
  } catch {
    // not JSON: use the body text as is
  }
  if (status === 401) return 'PenguinHarness 拒绝了 API key（401）：请检查环境变量 PENGUIN_AGENT_KEY，并确认 Base URL 用 localhost 而不是 127.0.0.1'
  if (status === 403 && code === 'agent_api_disabled') return 'PenguinHarness 服务器的 Agent API 已关闭（设置 → 服务器 → Agent API）'
  if (status === 404 && code === 'agent_not_found') return 'PenguinHarness 找不到这个 Agent 的 API：请确认 Agent ID，并在它的「API」标签页开启访问'
  return `PenguinHarness 返回 ${status}${code ? ` (${code})` : ''}：${message ?? (body.slice(0, 300) || '请求失败')}`
}

export class PenguinBridge {
  private readonly sessions = new Map<string, Session>()
  private readonly asked = new Map<string, (result: unknown) => void>()
  private permissionSerial = 0

  constructor(private readonly options: PenguinBridgeOptions) {}

  // A frame from Antumi's ACP driver.
  async receive(raw: unknown): Promise<void> {
    const frame = Frame.safeParse(raw).data
    if (!frame) return
    if (frame.method === undefined) {
      if (frame.id !== undefined) this.asked.get(String(frame.id))?.(frame.result ?? null)
      return
    }
    if (frame.id === undefined) {
      if (frame.method === 'session/cancel') await this.cancel(SessionRef.parse(frame.params).sessionId).catch(() => {})
      return
    }
    const id = frame.id
    try {
      this.options.send({ jsonrpc: '2.0', id, result: await this.handle(frame.method, frame.params) })
    } catch (error) {
      this.options.send({ jsonrpc: '2.0', id, error: { code: error instanceof AcpError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } })
    }
  }

  private async handle(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false, promptCapabilities: { image: false, embeddedContext: false } },
          authMethods: [],
          agentInfo: { name: 'antumi-penguin-bridge', version: this.options.version ?? '0' }
        }
      case 'session/new': return this.open(Opening.parse(params))
      case 'session/load': return this.load(Opening.parse(params))
      case 'session/set_mode': {
        ModeChange.parse(params)
        return {}
      }
      case 'session/set_config_option':
        return { configOptions: [] }
      case 'session/prompt': return this.prompt(Prompt.parse(params))
      default: throw new AcpError(-32601, `Method not found: ${method}`)
    }
  }

  private session(id: string): Session {
    const session = this.sessions.get(id)
    if (!session) throw new AcpError(-32602, `Session not found: ${id}`)
    return session
  }

  private open(params: z.infer<typeof Opening>): { sessionId: string } {
    const id = `penguin-${randomUUID()}`
    this.sessions.set(id, this.newSession(id, params.cwd))
    return { sessionId: id }
  }

  private load(params: z.infer<typeof Opening>): Record<string, never> {
    const id = params.sessionId
    if (!id) throw new AcpError(-32602, 'sessionId is required')
    // Only an AMSP Session id (session-…) can be continued.
    if (!id.startsWith('session-')) throw new AcpError(-32602, `Session not found: ${id}`)
    this.sessions.set(id, this.newSession(id, params.cwd, id))
    return {}
  }

  private newSession(id: string, cwd: string, amspId: string | null = null): Session {
    return { id, cwd, amspId, contextWindow: null, busy: false, cancelled: false, error: null, streamedText: false, streamedThinking: false, toolCalls: new Map(), answered: new Set() }
  }

  // The run that answers one prompt: everything it streams becomes session/update notifications,
  // the approvals it waits on become session/request_permission requests, and the prompt resolves
  // once [DONE] closes the run.
  private async prompt(params: z.infer<typeof Prompt>): Promise<{ stopReason: string }> {
    const session = this.session(params.sessionId)
    if (session.busy) throw new AcpError(-32603, 'PenguinHarness 仍在运行这个会话的上一轮')
    const input = params.prompt.flatMap((block) => block.type === 'text' && block.text ? [block.text] : []).join('\n')
    if (!input.trim()) throw new AcpError(-32602, 'Input is required')
    session.busy = true
    session.cancelled = false
    session.error = null
    session.streamedText = false
    session.streamedThinking = false
    session.toolCalls.clear()
    session.answered.clear()
    try {
      const body = { input, ...(session.amspId ? { session_id: session.amspId } : {}) }
      const response = await this.fetch(`/agents/${this.agentPath()}/runs`, { method: 'POST', headers: this.headers(body !== undefined), body: JSON.stringify(body) })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new AcpError(-32603, httpError(response.status, text))
      }
      if (!response.body) throw new AcpError(-32603, 'PenguinHarness 没有返回事件流')
      const controller = new AbortController()
      const polling = this.pollApprovals(session, controller.signal).catch(() => {})
      try {
        await this.readRun(session, response.body)
      } finally {
        controller.abort()
        await polling
      }
      if (session.error) throw new AcpError(-32603, session.error)
      return { stopReason: session.cancelled ? 'cancelled' : 'end_turn' }
    } finally {
      session.busy = false
    }
  }

  private async readRun(session: Session, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false
    try {
      while (!finished) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
        let end: number
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const event = parseSseEvent(block)
          if (!event) continue
          // A named event is a control frame (ping); only unnamed events carry records.
          if (event.event !== undefined) continue
          if (event.data === '[DONE]') { finished = true; break }
          let parsed: unknown
          try { parsed = JSON.parse(event.data) } catch { continue }
          this.record(session, parsed)
        }
      }
    } finally {
      reader.cancel().catch(() => {})
    }
  }

  // One AMSP record of the main conversation (a subagent's, which carries origin, is left out).
  private record(session: Session, raw: unknown): void {
    const record = Record.safeParse(raw).data
    if (!record || record.origin?.length) return
    if (record.type === 'session_meta') {
      const meta = SessionMeta.safeParse(record.payload).data
      if (meta) {
        session.amspId = meta.session_id
        const size = Number(meta.model_context_window)
        if (Number.isFinite(size) && size > 0) session.contextWindow = size
      }
      return
    }
    if (record.type === 'model_msg') {
      this.modelMessage(session, record.payload)
      return
    }
    if (record.type === 'event_msg') this.eventMessage(session, record.payload)
  }

  private modelMessage(session: Session, payload: Record<string, unknown>): void {
    switch (payload.type) {
      case 'partial_text': {
        const part = PartialText.parse(payload)
        if ((part.event_type === 'delta' || part.event_type === 'start') && part.text) {
          session.streamedText = true
          this.update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text } })
        }
        return
      }
      case 'text': {
        const full = FullText.parse(payload)
        if (full.role === 'assistant' && !session.streamedText && full.text) this.update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: full.text } })
        if (full.role === 'assistant') session.streamedText = false
        return
      }
      case 'partial_thinking': {
        const part = PartialThinking.parse(payload)
        if ((part.event_type === 'delta' || part.event_type === 'start') && part.thinking) {
          session.streamedThinking = true
          this.update(session.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: part.thinking } })
        }
        return
      }
      case 'thinking': {
        const full = FullThinking.parse(payload)
        if (!session.streamedThinking && full.thinking) this.update(session.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: full.thinking } })
        session.streamedThinking = false
        return
      }
      case 'partial_tool_call': {
        const part = PartialToolCall.parse(payload)
        if (!session.toolCalls.has(part.tool_call_id)) {
          session.toolCalls.set(part.tool_call_id, { name: part.name, output: '' })
          this.update(session.id, { sessionUpdate: 'tool_call', toolCallId: part.tool_call_id, title: part.name, kind: kindOf(part.name), status: 'pending', locations: [], rawInput: {} })
        }
        return
      }
      case 'tool_call': {
        const call = FullToolCall.parse(payload)
        if (!session.toolCalls.has(call.tool_call_id)) {
          session.toolCalls.set(call.tool_call_id, { name: call.name, output: '' })
          this.update(session.id, { sessionUpdate: 'tool_call', toolCallId: call.tool_call_id, title: call.name, kind: kindOf(call.name), status: 'pending', locations: [], rawInput: {} })
        }
        const args = parseArguments(call.arguments)
        this.update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: call.tool_call_id, status: 'in_progress', title: call.name, kind: kindOf(call.name), rawInput: args, locations: locationsOf(call.name, args) })
        return
      }
      case 'partial_tool_call_output': {
        const part = PartialToolOutput.parse(payload)
        const state = session.toolCalls.get(part.tool_call_id)
        if (!state) return
        if (part.event_type === 'delta' || part.event_type === 'start') {
          state.output += part.output
          if (state.output) this.update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: part.tool_call_id, status: 'in_progress', kind: kindOf(state.name), content: [{ type: 'content', content: { type: 'text', text: state.output } }] })
        }
        return
      }
      case 'tool_call_output': {
        const out = FullToolOutput.parse(payload)
        const state = session.toolCalls.get(out.tool_call_id)
        const name = state?.name ?? 'tool'
        const status = out.status === 'completed' ? 'completed' : 'failed'
        this.update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: out.tool_call_id, status, kind: kindOf(name), title: name, content: [{ type: 'content', content: { type: 'text', text: out.output } }], rawOutput: out.output })
        return
      }
      default: return
    }
  }

  private eventMessage(session: Session, payload: Record<string, unknown>): void {
    switch (payload.type) {
      case 'token_usage': {
        const usage = TokenUsage.safeParse(payload).data
        const used = usage?.session?.total ?? 0
        if (session.contextWindow) this.update(session.id, { sessionUpdate: 'usage_update', used, size: session.contextWindow })
        return
      }
      case 'request_end': {
        const end = RequestEnd.safeParse(payload).data
        if (!end || end.status === 'completed') return
        // A retryable attempt announces its own retry: the run goes on.
        if (end.retry_in_ms !== undefined) return
        if (end.status === 'aborted') return
        session.error = `${end.error_code ? `${end.error_code}: ` : ''}${end.error_message ?? end.status}`
        return
      }
      case 'abort': {
        const abort = Abort.safeParse(payload).data
        session.cancelled = true
        if (abort?.error_message && abort.error_code === 'max_turns') session.error = abort.error_message
        return
      }
      default: return
    }
  }

  // Asks Antumi about every call left waiting on the approvals resource for this run. The
  // approvals resource long-polls: a call appears as soon as it waits, and the loop answers each
  // one once, then goes back to waiting until the run ends.
  private async pollApprovals(session: Session, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      if (!session.amspId) { await sleep(150, signal); continue }
      let response: Response
      try {
        response = await this.fetch(`/sessions/${encodeURIComponent(session.amspId)}/approvals?wait=30`, { method: 'GET', headers: this.headers(), signal })
      } catch {
        if (signal.aborted) return
        await sleep(500, signal)
        continue
      }
      if (!response.ok) { await sleep(500, signal); continue }
      const body = Approvals.safeParse(await response.json().catch(() => null)).data
      for (const item of body?.approvals ?? []) {
        if (item.origin?.length) continue
        const call = item.tool_call
        if (session.answered.has(call.tool_call_id)) continue
        session.answered.add(call.tool_call_id)
        await this.askPermission(session, call, signal)
      }
    }
  }

  private async askPermission(session: Session, call: { name: string; arguments: string; tool_call_id: string }, signal: AbortSignal): Promise<void> {
    const id = `penguin-permission-${++this.permissionSerial}`
    const args = parseArguments(call.arguments)
    const answered = new Promise<unknown>((resolve) => {
      this.asked.set(id, resolve)
      signal.addEventListener('abort', () => resolve(null), { once: true })
    })
    this.options.send({
      jsonrpc: '2.0', id, method: 'session/request_permission', params: {
        sessionId: session.id,
        toolCall: { toolCallId: call.tool_call_id, status: 'pending', title: call.name, rawInput: args, kind: kindOf(call.name), locations: locationsOf(call.name, args) },
        options: OPTIONS
      }
    })
    const outcome = Outcome.safeParse(await answered).data?.outcome
    this.asked.delete(id)
    if (!session.amspId) return
    const allow = outcome?.outcome === 'selected' && (outcome.optionId === 'once' || outcome.optionId === 'always')
    await this.fetch(`/sessions/${encodeURIComponent(session.amspId)}/approvals/${encodeURIComponent(call.tool_call_id)}`, {
      method: 'POST',
      headers: this.headers({ decision: allow ? 'allow' : 'deny' }),
      body: JSON.stringify({ decision: allow ? 'allow' : 'deny' })
    }).catch(() => {})
  }

  private async cancel(id: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) return
    session.cancelled = true
    if (!session.amspId) return
    await this.fetch(`/sessions/${encodeURIComponent(session.amspId)}/abort`, { method: 'POST', headers: this.headers({}), body: '{}' }).catch(() => {})
  }

  private update(sessionId: string, update: Record<string, unknown>): void {
    this.options.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
  }

  private agentPath(): string {
    return this.options.agentId.split('/').map(encodeURIComponent).join('/')
  }

  private headers(body?: unknown): Record<string, string> {
    const headers: Record<string, string> = { accept: 'text/event-stream, application/json' }
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`
    if (body !== undefined) headers['content-type'] = 'application/json'
    return headers
  }

  private fetch(path: string, init: RequestInit): Promise<Response> {
    const base = this.options.baseUrl.replace(/\/+$/, '')
    const impl = this.options.fetchImpl ?? fetch
    return impl(`${base}${path}`, init)
  }
}
