import { watchedRpc } from './mcp-request-watch'
import readline from 'node:readline'
import { connectRpc, coreUrl, type PluginToolSpec, type RpcConnection } from '@antumi/protocol'
import { readCoreEndpoint } from '@antumi/protocol/node'
import { channelMcpHandler } from './mcp-channel-tools'
import { askOwnsProcess, processGate } from './mcp-process-gate'
import { serveMcpLines } from './mcp-server'

// The one MCP server an agent is handed for every plugin's tools (mcp-main --tool-set plugins). It
// runs no plugin: core says which tools the conversation has and runs each call, so what is refused
// is refused there. Each call connects anew, as Antumi's own server does, so a core restart between
// calls is harmless, and one the agent gave up on ends with this process.
export async function servePluginTools(home: string | undefined, conversationId: string): Promise<void> {
  const withCore = async <T>(work: (rpc: RpcConnection) => Promise<T>): Promise<T> => {
    const endpoint = await readCoreEndpoint(home)
    if (!endpoint) throw new Error('Antumi core 没有运行')
    const rpc = watchedRpc(await connectRpc(coreUrl(endpoint)))
    try { return await work(rpc) } finally { rpc.close() }
  }
  let known: readonly PluginToolSpec[] = []
  const handle = channelMcpHandler(
    (tool, args) => withCore((rpc) => rpc.call('pluginTools.call', { id: conversationId, tool, arguments: args ?? {} }))
      .catch((error: unknown) => ({ text: `插件工具调用失败：${error instanceof Error ? error.message : String(error)}`, isError: true })),
    undefined,
    async () => {
      try { known = await withCore((rpc) => rpc.call('pluginTools.list', { id: conversationId })) }
      catch (error) { console.error(`antumi mcp: could not list the plugins' tools: ${error instanceof Error ? error.message : String(error)}`) }
      return known
    },
    processGate(() => withCore((rpc) => askOwnsProcess(rpc, conversationId, process.pid))),
    true
  )
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
  await serveMcpLines(lines, handle, (response) => { process.stdout.write(`${JSON.stringify(response)}\n`) })
}
