import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PROTOCOL_VERSION, isRpcMethod, rpcSchemas } from '@antumi/protocol'
import { removeCoreEndpoint, writeCoreEndpoint } from '@antumi/protocol/node'
import { pluginToolsMcpServer } from './antumi-mcp-server'
import { OUTSIDE_AGENT_REFUSAL } from './mcp-process-gate'
import { Rejection } from './rejection'
import { startRpcServer, type RpcHandlers, type RpcServer } from './rpc-server'

const CHAT = randomUUID()
const tool = (name: string, readOnly = true) => ({ name, title: 'Find', description: 'Finds an issue', inputSchema: { type: 'object' }, readOnly })

// The server as an agent starts it, against core's real RPC server with only what it asks answered.
let home: string
let server: RpcServer
let child: ChildProcessWithoutNullStreams
let owns: boolean
let called: { id: string; tool: string; arguments: unknown }[]
let answers: AsyncIterator<string>
let finishSlow: () => void
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'antumi-mcp-plugin-tools-'))
  owns = true
  called = []
  const slow = new Promise<void>((resolve) => { finishSlow = resolve })
  const answered: Partial<RpcHandlers> = {
    'system.hello': () => ({ protocolVersion: PROTOCOL_VERSION, serverVersion: 'test', features: ['plugin-tools', 'agent-process-check'] }),
    'conversations.ownsProcess': () => ({ owns }),
    'pluginTools.list': ({ id }) => id === CHAT ? [tool('acme_tracker-find'), tool('acme_tracker-add', false)] : [],
    'pluginTools.call': async (params) => {
      called.push(params)
      if (params.tool.endsWith('-add')) throw new Rejection('plugins-unavailable', '当前 core 不支持插件')
      if (params.arguments.slow) await slow
      return { text: `found ${JSON.stringify(params.arguments)}`, isError: false }
    }
  }
  const handlers = Object.fromEntries(Object.keys(rpcSchemas).filter(isRpcMethod).map((method) => [method, answered[method] ?? (() => { throw new Rejection('not-in-test') })])) as RpcHandlers
  server = await startRpcServer({ port: 0, token: 't', handlers })
  await writeCoreEndpoint({ port: server.port, token: 't', pid: process.pid, protocolVersion: PROTOCOL_VERSION }, home)
  const launch = pluginToolsMcpServer(home, CHAT)
  if (launch.type !== 'stdio') throw new Error('not stdio')
  child = spawn(launch.command, launch.args, { env: { ...process.env, ...launch.env } })
  answers = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]()
})
afterEach(async () => { child.kill(); await server.close(); await rm(home, { recursive: true, force: true }) })

const send = (id: number, method: string, params: object = {}) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) }
const next = async (): Promise<{ id: number; result?: unknown; error?: unknown }> => JSON.parse(String((await answers.next()).value))
const ask = (id: number, method: string, params?: object) => { send(id, method, params); return next() }

it('lists the conversation\'s tools and carries each call to core, side by side', async () => {
  expect(await ask(1, 'initialize', { protocolVersion: '2025-06-18' })).toMatchObject({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })
  expect(await ask(2, 'tools/list')).toMatchObject({ result: { tools: [{ name: 'acme_tracker-find', description: 'Finds an issue', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }, { name: 'acme_tracker-add', annotations: { readOnlyHint: false } }, { name: 'antumi_pending_result' }] } })
  send(3, 'tools/call', { name: 'acme_tracker-find', arguments: { slow: true } })
  send(4, 'tools/call', { name: 'acme_tracker-find', arguments: { key: 'A-1' } })
  expect(await next()).toMatchObject({ id: 4, result: { content: [{ type: 'text', text: 'found {"key":"A-1"}' }], isError: false } })
  finishSlow()
  expect(await next()).toMatchObject({ id: 3 })
  expect(called).toContainEqual({ id: CHAT, tool: 'acme_tracker-find', arguments: { slow: true } })
  expect(await ask(5, 'tools/call', { name: 'acme_tracker-add' })).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('当前 core 不支持插件') }] } })
  // One not listed is core's to refuse: it may have come back since.
  await ask(6, 'tools/call', { name: 'other_tracker-find' })
  expect(called.at(-1)?.tool).toBe('other_tracker-find')
}, 30_000)

it('calls nothing from outside its conversation\'s agent, and says so when core is gone', async () => {
  owns = false
  expect(await ask(1, 'tools/list')).toMatchObject({ result: { tools: [{ name: 'acme_tracker-find' }, {}, { name: 'antumi_pending_result' }] } })
  expect(await ask(2, 'tools/call', { name: 'acme_tracker-find' })).toMatchObject({ result: { isError: true, content: [{ text: OUTSIDE_AGENT_REFUSAL }] } })
  expect(called).toEqual([])
  await removeCoreEndpoint(process.pid, home)
  expect(await ask(3, 'tools/list')).toMatchObject({ result: { tools: [{ name: 'acme_tracker-find' }, {}, { name: 'antumi_pending_result' }] } })
}, 30_000)
