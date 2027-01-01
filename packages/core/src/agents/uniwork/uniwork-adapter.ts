import type { AgentAdapter } from '../agent-adapter'
import { AcpDriver } from '../acp/acp-driver'
import { detectUniwork, requireUniwork, uniworkCatalog } from './uniwork-cli'
import { uniworkDialect } from './uniwork-dialect'

// 联通元景数字员工（UniWork）自带一份 Hermes Agent 运行时（…\resources\agent-payload\bin\hermes.exe），
// 说的就是 Hermes 的 `hermes acp`：复用 Hermes 的 ACP dialect 和 driver，只把启动路径换成
// UniWork 的运行时。PATH 上的 `hermes` 是 UniWork 的桌面技能 CLI，不能拿来当它。
export const uniwork: AgentAdapter = {
  kind: 'uniwork',
  createDriver: (stageId, options) => new AcpDriver(uniworkDialect, stageId, options),
  // Replaced by the runtime `prepare` finds; this keeps the command valid without a machine check.
  command: () => ({ command: 'hermes', args: ['acp'] }),
  permissionModes: Object.keys(uniworkDialect.modes),
  fallbackMode: 'ask',
  // A session belongs to the folder it started in; its ACP fork takes a session whole (session/fork).
  session: { preassignedId: false, folderBound: true, nativeFork: 'latest' },
  startTimeoutMs: 60_000,
  mcpApproval: 'antumi',
  catalog: uniworkCatalog,
  detect: detectUniwork,
  launch: {
    mcp: (server) => server,
    prepare: async () => ({ command: await requireUniwork() }),
    ready: async () => {}
  },
  turns: { serialized: true, stopAfterCancel: { cancelGraceMs: 3000, termGraceMs: 2000 }, retryByRestart: true, denialAsMessage: true },
  optionsFromState: true,
  discovery: { commands: ['hermes'], applications: {} }
}
