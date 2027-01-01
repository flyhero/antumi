import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { antumiPaths, planLaunch } from '@antumi/protocol/node'
import { CredentialStore } from './credential-store'
import { jsonLines, rewritten } from './json-lines'
import { McpRequestWatch } from './mcp-request-watch'
import { McpHttpSession } from './mcp-http'
import { renewSignIn } from './mcp-oauth'
import { ReadOnlyToolFilter } from './mcp-read-only-filter'
import { McpServerStore, type ResolvedMcpServer } from './mcp-servers'
import { pluginEnvironment } from './plugin-process'
import { GEMINI_RELAY_ENV } from './agents/antigravity/gemini-relay-env'
import { PROVIDER_KEY_ENV, PROVIDER_MARK_ENV } from './provider-launch'

// What an agent starts in place of one of the user's MCP servers (mcp-main --run): it reads the
// server and its secrets from Antumi's files, so neither the agent's configuration, its command line
// nor Antumi's logs ever hold them. A command is started with its env added and its stdio
// relayed line by line; an address is reached over HTTP, this process carrying the messages.
// readOnly: the agent sees and calls only the server's read-only tools (see ReadOnlyToolFilter).
export async function runUserMcp(home: string, name: string, readOnly = false): Promise<void> {
  const paths = antumiPaths(home)
  const credentials = new CredentialStore(paths.credentials)
  await credentials.load()
  const store = new McpServerStore(paths.mcpServers, credentials)
  await store.load()
  const server = store.resolve(name)
  if (!server) throw new Error(`Antumi 里没有名为 ${name} 的 MCP 服务器`)
  const filter = readOnly ? new ReadOnlyToolFilter() : null
  if (server.transport.type === 'stdio') await runCommand(server.transport, filter, server.pluginId !== undefined)
  else await bridge(server, async () => { const fresh = new CredentialStore(paths.credentials); await fresh.load(); return fresh }, filter)
}

const writeLine = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`)

function jsonObject(line: string): Record<string, unknown> | null {
  try {
    const message: unknown = JSON.parse(line)
    return message && typeof message === 'object' && !Array.isArray(message) ? Object.fromEntries(Object.entries(message)) : null
  } catch {
    return null
  }
}

// One line from the agent as a message, or null for one that is not a JSON-RPC message.
function agentMessage(line: string): Record<string, unknown> | null {
  const message = jsonObject(line)
  if (!message) console.error('antumi mcp: 收到的不是 JSON-RPC 消息，已忽略')
  return message
}

// What the user's server starts with of this launcher's environment. ELECTRON_RUN_AS_NODE is set
// where the launcher runs as Antumi's bundled Node, which the server is not; UV_THREADPOOL_SIZE is
// the launcher's own cap (mcp-command.ts), not the server's. An agent on a model provider passes
// its environment on, the provider's key with it, which the server is not given; nor where ZCode's
// file with the key is (zcode-provider.ts).
export function serverEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { ELECTRON_RUN_AS_NODE: _ours, UV_THREADPOOL_SIZE: _threads, ...rest } = env
  if (!rest[PROVIDER_MARK_ENV]) return rest
  for (const name of Object.values(GEMINI_RELAY_ENV)) delete rest[name]
  const {
    [PROVIDER_KEY_ENV]: _key, [PROVIDER_MARK_ENV]: _mark, ANTHROPIC_AUTH_TOKEN: _token, ANTHROPIC_API_KEY: _apiKey,
    OPENAI_API_KEY: _openaiKey, OPENCODE_GO_API_KEY: _goKey, OPENCODE_ZEN_API_KEY: _zenKey, GOOGLE_API_KEY: _googleKey,
    GEMINI_API_KEY: _geminiKey, GOOGLE_GEMINI_BASE_URL: _geminiUrl,
    ZCODE_DATA_BASE_DIR: _data, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: _providers, ZCODE_CLI_CREDENTIALS_FILE: _credentials,
    ...clean
  } = rest
  return clean
}

function runCommand(transport: Extract<ResolvedMcpServer['transport'], { type: 'stdio' }>, filter: ReadOnlyToolFilter | null, fromPlugin: boolean): Promise<void> {
  // A plugin's script gets what its backend would with no variables declared (docs/PLUGINS.md), not
  // the agent's environment, which holds the user's keys.
  const env = fromPlugin ? pluginEnvironment([], process.env) : serverEnv(process.env)
  const cwd = transport.cwd ?? process.cwd()
  const launch = planLaunch(transport.command, transport.args, cwd, { ...env, ...transport.env })
  const child = spawn(launch.file, launch.args, { cwd, env: launch.env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  if (child.stdin && child.stdout) {
    relay(child.stdin, child.stdout, filter)
    // Once the server is gone and its last words passed on, so is this end: the agent sees it exit.
    child.on('close', () => process.stdin.destroy())
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal))
  return new Promise((resolve, reject) => {
    child.on('error', (error) => reject(new Error(`启动不了 ${transport.command}：${error.message}`)))
    child.on('exit', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0)
      resolve()
    })
  })
}

// Carries a command's messages line by line. A line nothing here changes goes on exactly as it came:
// parsed and written again, a number JavaScript cannot hold would come out as another one. With a
// filter, anything that is not one message (a batch, a stray line) does not reach the server, so
// nothing gets past the filter that way.
function relay(input: Writable, output: Readable, filter: ReadOnlyToolFilter | null): void {
  const requests = new McpRequestWatch((message, line) => {
    const passed = filter ? filter.fromServer(message) : message
    if (line !== undefined && passed === message) process.stdout.write(`${line}\n`)
    else writeLine(passed)
  })
  output.on('error', () => {})
  input.on('error', () => {})
  void (async () => {
    for await (const line of jsonLines(process.stdin)) {
      const message = filter ? agentMessage(line) : jsonObject(line)
      if (!message) {
        if (!filter) input.write(`${line}\n`)
        continue
      }
      const passed = filter ? filter.fromAgent(message) : { forward: message }
      if ('reply' in passed) writeLine(passed.reply)
      if (!('forward' in passed)) continue
      const { forward } = passed
      const asked = forward.params
      // A quiet command may still be doing useful work. Leave it alone, and discard
      // its late response. Explicit client cancellations still pass through.
      if (!requests.agent(forward)) continue
      const added = forward.params !== asked && forward.params && typeof forward.params === 'object' && '_meta' in forward.params ? forward.params._meta : undefined
      // Behind a filter the line is always written anew: of a key said twice, the server might read the one the filter did not.
      input.write(`${filter || added !== undefined ? rewritten(line, added) : line}\n`)
    }
    input.end()
  })()
  void (async () => {
    for await (const line of jsonLines(output)) {
      const message = jsonObject(line)
      if (message) requests.server(message, undefined, line)
      else process.stdout.write(`${line}\n`)
    }
    requests.close()
  })()
}

// The agent's side is newline-delimited JSON-RPC on stdio, as for any command; each message goes
// out as a request of its own, so a slow tool call holds up nothing else. loadCredentials: the
// credential file as it is now, to renew the server's sign-in from.
async function bridge(server: ResolvedMcpServer, loadCredentials: () => Promise<CredentialStore>, filter: ReadOnlyToolFilter | null): Promise<void> {
  const transport = server.transport
  if (transport.type !== 'http') return
  // The sign-in's token goes as the bearer token. Refused, it is renewed from the refresh token where the sign-in is kept; this
  // process is not the only one to use that file, so it is read again before it is written.
  let auth = transport.auth
  // Requests run side by side and meet the refusal together; a refresh token that is used once is gone, so they share one renewal.
  let renewing: Promise<boolean> | null = null
  const session = new McpHttpSession(transport.url, () => ({ ...transport.headers, ...(auth ? { Authorization: `Bearer ${auth.access}` } : {}) }), fetch, () => {
    const refused = auth?.access
    if (!refused) return Promise.resolve(false)
    renewing ??= renewSignIn(loadCredentials, server.name, refused)
      .then((renewed) => { if (renewed) auth = renewed; return renewed !== null })
      .finally(() => { renewing = null })
    return renewing
  })
  const write = (message: Record<string, unknown>) => writeLine(filter ? filter.fromServer(message) : message)
  const requests = new McpRequestWatch(write)
  const inFlight = new Set<Promise<void>>()
  for await (const line of jsonLines(process.stdin)) {
    const message = agentMessage(line)
    if (!message) continue
    const passed = filter ? filter.fromAgent(message) : { forward: message }
    if ('reply' in passed) {
      writeLine(passed.reply)
      continue
    }
    if (!('forward' in passed)) continue
    const sent = sendHttp(session, requests, passed.forward).catch((error: unknown) => {
      if (passed.forward.id === undefined) console.error(`antumi mcp: ${error instanceof Error ? error.message : String(error)}`)
    })
    inFlight.add(sent)
    void sent.finally(() => inFlight.delete(sent))
  }
  await Promise.all(inFlight)
  await session.close()
}

// The POST and its response body share one signal. A broken body or a response
// stream with no final result must also release the agent's pending request.
export async function sendHttp(session: McpHttpSession, requests: McpRequestWatch, message: Record<string, unknown>): Promise<void> {
  const controller = new AbortController()
  const id = typeof message.method === 'string' ? message.id : undefined
  if (!requests.agent(message, () => controller.abort())) return
  const signal = id === undefined ? AbortSignal.timeout(60_000) : controller.signal
  try {
    const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    const exchange = session.send(message, (reply) => {
      if (signal.aborted) return
      requests.server(reply, id)
      if (id !== undefined && reply.id === id && reply.method === undefined && ('result' in reply || 'error' in reply)) controller.abort()
    }, signal)
    await Promise.race([exchange, stopped])
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    if (id !== undefined) requests.ended(id)
  }
}
