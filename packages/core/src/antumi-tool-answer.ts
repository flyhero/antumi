import { BROWSER_UPLOAD_TOOL, MANAGEMENT_TOOLS, PULL_REQUEST_TOOLS, antumiToolName, deviceToolName, isAntumiRequest, isPlanApproval, terminalToolName, type ChatItem } from '@antumi/protocol'
import type { AgentAdapter } from './agents/agent-adapter'
import type { ChatAnswer } from './chat-driver'

// Antumi's tools that reach past it, left to the agent's mode as its own shell and network tools
// are: a shell command, a pull request on the code host, a skill fetched from outside, an app run or
// an address opened in an emulator, a file of this computer given to a page (agent-uploads).
const PAST_ANTUMI = new Set<string>([terminalToolName('run'), PULL_REQUEST_TOOLS.create, MANAGEMENT_TOOLS.skillInstall, deviceToolName('app'), BROWSER_UPLOAD_TOOL])

export function antumiAllowsTool(tool: string): boolean {
  const name = antumiToolName(tool)
  return name !== null && !PAST_ANTUMI.has(name)
}

// An agent asking to call one of Antumi's own tools is allowed for the user: the tool acts inside
// Antumi, which asks the user itself where that is theirs to settle (the site a page opens, through
// a request of its own). Null for anything else: another tool, a plan, a request of Antumi's, one
// already answered, and the tools in PAST_ANTUMI. For an agent Antumi asks for (mcpApproval), an
// upload is allowed here too: Antumi's own card follows, naming the site and the real files, and
// the user would otherwise answer twice.
export function antumiToolAnswer(item: ChatItem, mcpApproval: AgentAdapter['mcpApproval']): ChatAnswer | null {
  if (item.kind !== 'approval' || item.resolution !== null || isPlanApproval(item) || isAntumiRequest(item.requestId)) return null
  const askedAgain = mcpApproval === 'antumi' && antumiToolName(item.tool) === BROWSER_UPLOAD_TOOL
  if (!askedAgain && !antumiAllowsTool(item.tool)) return null
  const choice = item.choices?.find((each) => each.decision === 'allow')
  return { decision: 'allow', ...(choice ? { choice: choice.id } : {}) }
}
