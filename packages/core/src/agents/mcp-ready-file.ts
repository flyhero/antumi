import { access, mkdir, rm } from 'node:fs/promises'
import { isProcessAlive, readJsonIfExists } from '@antumi/protocol/node'
import { z } from 'zod'
import path from 'node:path'
import type { McpServer } from '../agent-command'
import { probeMcp } from './mcp-liveness'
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

const ReadyProcess = z.object({
  ready: z.literal(true),
  pid: z.number().int().positive().max(2147483647),
  probe: z.string().regex(/^[a-f0-9]{24}$/).optional().catch(undefined)
})

async function readyProcess(file: string) {
  return ReadyProcess.safeParse(await readJsonIfExists(file).catch(() => undefined)).data
}

// Older servers only publish a PID. A live one must miss two challenges for the same
// launch before an idle session may be replaced. Never signal a PID read from disk.
export async function mcpUnavailable(file: string, signal?: AbortSignal): Promise<boolean> {
  const report = await readyProcess(file)
  if (!report || signal?.aborted) return false
  if (!isProcessAlive(report.pid)) return true
  if (!report.probe) return false
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await probeMcp(file, report.probe, signal) !== 'timeout') return false
    const current = await readyProcess(file)
    if (signal?.aborted || current?.pid !== report.pid || current.probe !== report.probe) return false
    if (!isProcessAlive(report.pid)) return true
  }
  return true
}

export async function mcpReadyWithin(file: string, waitMs: number, signal?: AbortSignal): Promise<boolean> {
  const until = Date.now() + waitMs
  while (!signal?.aborted && Date.now() < until) {
    if (await access(file).then(() => true, () => false)) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}
