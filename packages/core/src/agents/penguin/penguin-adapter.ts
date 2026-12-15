import type { AgentAdapter } from '../agent-adapter'
import { AcpDriver } from '../acp/acp-driver'
import { penguinBridgeCommand } from '../../penguin-bridge-command'
import { penguinDialect } from './penguin-dialect'
import { detectPenguin } from './penguin-cli'

// Antumi speaks ACP with a bridge of its own (penguin-bridge-main.ts) that drives the Agent API
// (AMSP) of the PenguinHarness server running on this computer. The Agent keeps its own model,
// workspace, skills and MCP servers; the bridge continues the conversation by the AMSP Session id
// its first stream names. A process does not survive a conversation's idle stop, so a resumed
// conversation goes on through a handoff (nativeResume false).
export const penguin: AgentAdapter = {
  kind: 'penguin',
  createDriver: (stageId, options) => new AcpDriver(penguinDialect, stageId, options),
  command: () => {
    const bridge = penguinBridgeCommand()
    return { command: bridge.command, args: bridge.args, env: { ...bridge.env } }
  },
  permissionModes: Object.keys(penguinDialect.modes),
  fallbackMode: 'ask',
  session: { preassignedId: false, folderBound: true, nativeFork: 'none', nativeResume: false },
  startTimeoutMs: 30_000,
  mcpApproval: 'antumi',
  detect: detectPenguin,
  discovery: { commands: ['penguin'], applications: {} }
}
