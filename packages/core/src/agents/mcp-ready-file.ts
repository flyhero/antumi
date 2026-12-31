import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { isProcessAlive } from '@antumi/protocol/node'
import { z } from 'zod'
import path from 'node:path'
import type { McpServer } from '../agent-command'
import type { AgentStage } from './agent-adapter'

// For an agent that may start without Antumi's MCP server and say nothing of it: the server
// writes this file once the agent has it, and the stage waits for the file before its first
// message. One per stage, under the conversation's own folder.
export function mcpReadyFile(stage: Pick<AgentStage, 'sessionsRoot' | 'conversationId' | 'stageId'>, agent: string): string {
  return path.join(stage.sessionsRoot, stage.conversationId, `${agent}-mcp`, `${stage.stageId}.json`)
}

// The server, told where to report, and kept to what reads in a stage that changes nothing.
// onList: it reports once the agent has listed its tools, not once it has connected.
export function mcpServerReporting(server: McpServer, file: string, planOnly: boolean, onList = false): McpServer {
  return { ...server, args: [...server.args, '--ready-file', file, ...(onList ? ['--ready-on-list'] : []), ...(planOnly ? ['--plan-only'] : [])] }
}

// A file left by an earlier start of the stage would read as this one's.
export async function clearMcpReadyFile(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await rm(file, { force: true })
}

const ReadyProcess = z.object({ ready: z.literal(true), pid: z.number().int().positive().max(2147483647) })

// An old stage need not have recorded a PID. Only a known process that has exited is
// evidence of a disconnect. This check never signals or stops the reported process.
export async function mcpProcessGone(file: string): Promise<boolean> {
  try {
    const report = ReadyProcess.safeParse(JSON.parse(await readFile(file, 'utf8')))
    return report.success && !isProcessAlive(report.data.pid)
  } catch {
    return false
  }
}

export async function mcpReadyWithin(file: string, waitMs: number, signal?: AbortSignal): Promise<boolean> {
  const until = Date.now() + waitMs
  while (!signal?.aborted && Date.now() < until) {
    if (await access(file).then(() => true, () => false)) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}
