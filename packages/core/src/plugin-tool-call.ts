import {
  antumiToolName, BEFORE_TOOL_TEXT_LIMIT, isCommandTool, MAX_BEFORE_TOOL_PATHS, mcpToolParts, terminalToolName,
  type BeforeToolKind, type ChatItem, type PluginRemark, type PluginToolCall
} from '@antumi/protocol'
import { z } from 'zod'

// Tools that write, move or delete files: Claude Code's and ZCode's names, Codex's, and the kinds
// the ACP agents give.
const EDIT_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'fileChange', 'edit', 'delete', 'move'])

export function toolCallKind(tool: string): BeforeToolKind {
  if (isCommandTool(tool) || antumiToolName(tool) === terminalToolName('run')) return 'command'
  return EDIT_TOOLS.has(tool) ? 'edit' : 'other'
}

const Text = z.string().optional().catch(undefined)
const Input = z.object({ command: Text, file_path: Text, notebook_path: Text, filePath: Text, path: Text })
export type ToolCallFacts = Omit<PluginToolCall, 'conversationId'>

// What a plugin is told of a call, from its name, its title and its input as the agent gave it.
export function toolCallFacts(tool: string, title: string, input: unknown, files: readonly string[] = []): ToolCallFacts {
  const fields = Input.safeParse(input).data
  const named = toolCallKind(tool)
  // An agent's own tool under a name not known here still says what it does by what it is given.
  const kind = named !== 'other' || mcpToolParts(tool, null) ? named : files.length > 0 ? 'edit' : fields?.command !== undefined ? 'command' : 'other'
  const base = { kind, tool: tool.slice(0, 200), title: title.slice(0, 2000) }
  if (kind === 'command') {
    const command = fields?.command ?? (typeof input === 'string' ? input : title)
    return { ...base, command: command.slice(0, BEFORE_TOOL_TEXT_LIMIT), ...(command.length > BEFORE_TOOL_TEXT_LIMIT ? { truncated: true as const } : {}) }
  }
  if (kind === 'other') return base
  const given = [fields?.file_path, fields?.notebook_path, fields?.filePath, fields?.path].filter((each) => each !== undefined && each !== '')
  const paths = [...new Set([...files, ...given])].flatMap((each) => each === undefined ? [] : [each.slice(0, 4096)])
  return { ...base, ...(paths.length ? { paths: paths.slice(0, MAX_BEFORE_TOOL_PATHS) } : {}), ...(paths.length > MAX_BEFORE_TOOL_PATHS ? { truncated: true as const } : {}) }
}

// The same for an approval, whose tool's card holds the whole command and the files where the
// approval's own title has only a first line.
export function approvalToolCall(item: Extract<ChatItem, { kind: 'approval' }>, tool: Extract<ChatItem, { kind: 'tool' }> | null): ToolCallFacts {
  let input: unknown = tool?.input ?? undefined
  // A card shows a command as itself, or a call's input as JSON.
  if (tool?.input?.startsWith('{')) try { input = JSON.parse(tool.input) } catch {}
  return toolCallFacts(item.tool, item.title, input, tool?.diffs.map((diff) => diff.path))
}

// What the agent reads of a plugin's refusal, so it does not take it for the user's.
export function pluginDenial(refusedBy: PluginRemark, title: string): string {
  const what = title.split('\n')[0]?.slice(0, 200) ?? ''
  return `插件「${refusedBy.name}」拒绝了这次操作（${what}），不是用户拒绝的。理由：${refusedBy.text}`
}
