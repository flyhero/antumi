import type { ChatItem, ToolCall, TurnEnd, UsageLimit } from './chat'

// The chat's words, as the Android app puts them (packages/mobile/src/chat-text.ts and
// tool-labels.ts), in Chinese only for now.

const TOOL_NAMES: Record<string, string> = {
  Bash: '命令', commandExecution: '命令', Monitor: '监视', Read: '读取', imageView: '查看图片', imageGeneration: '生成图片',
  Write: '写入', Edit: '编辑', MultiEdit: '编辑', NotebookEdit: '编辑笔记本', fileChange: '修改文件', mcpToolCall: 'MCP 工具',
  Grep: '搜索', Glob: '查找文件', WebFetch: '读取网页', WebSearch: '搜索网页', webSearch: '搜索网页', Task: '子 Agent', Agent: '子 Agent',
  spawnAgent: '子 Agent', TodoWrite: '待办', ExitPlanMode: '计划', browser_host: '打开网站',
  read: '读取', search: '搜索', fetch: '读取网页', delete: '删除文件', move: '移动文件', think: '思考'
}

// Antumi's own tools, by the name after its MCP server.
const ANTUMI_TOOLS: Record<string, string> = {
  show_preview: '预览', browser_bookmarks: '查找收藏', user_todo_list: '查看待办', user_todo_add: '记下待办', user_todo_check: '勾掉待办',
  history_list: '查看 Antumi 记录', history_read: '读取 Antumi 记录', terminal_run: '在终端运行', terminal_read: '读终端', terminal_stop: '停终端',
  browser_navigate: '打开页面', browser_snapshot: '页面快照', browser_screenshot: '截图', browser_click: '点击', browser_type: '输入',
  browser_press: '按键', browser_hover: '悬停', browser_scroll: '滚动', browser_select: '选择', browser_wait: '等待', browser_tabs: '标签页',
  browser_console: '控制台', browser_upload: '上传文件', browser_downloads: '查看下载'
}

const MCP_TOOL = /^mcp__(.+?)__(.+)$/

function antumiToolName(name: string): string | null {
  if (name.startsWith('mcp__antumi__')) return name.slice('mcp__antumi__'.length)
  if (name.startsWith('antumi.')) return name.slice('antumi.'.length)
  return null
}

export function toolLabel(tool: ToolCall): string {
  if (tool.name === 'antumi_terminal_run') return '在终端运行'
  const own = antumiToolName(tool.name)
  if (own !== null && ANTUMI_TOOLS[own] !== undefined) return ANTUMI_TOOLS[own]
  const known = TOOL_NAMES[tool.name]
  if (known !== undefined) return known
  if (tool.displayName !== null) return tool.displayServer !== null ? `${tool.displayServer} · ${tool.displayName}` : tool.displayName
  const mcp = MCP_TOOL.exec(tool.name)
  if (mcp !== null && mcp[1] !== undefined && mcp[2] !== undefined) return `${mcp[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')} · ${mcp[2]}`
  return tool.name
}

function isCommandTool(name: string): boolean {
  return name === 'Bash' || name === 'Monitor' || name === 'commandExecution'
}

// A nonzero exit is a result, not proof that the command could not run.
export function toolStatus(tool: ToolCall): string {
  if (!isCommandTool(tool.name) || tool.status === 'running' || tool.status === 'denied' || tool.status === 'interrupted') return tool.status
  if (tool.execution !== null) return tool.execution === 'completed' ? 'done' : 'failed'
  return tool.status
}

export function exitCode(tool: ToolCall): number | null {
  return isCommandTool(tool.name) ? tool.exitCode : null
}

export function isSubagent(name: string): boolean {
  return name === 'Task' || name === 'Agent' || name === 'spawnAgent'
}

export function diffCounts(tool: ToolCall): string | null {
  if (tool.diffs.length === 0) return null
  let added = 0
  let removed = 0
  for (const diff of tool.diffs) {
    for (const line of diff.patch.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++
      else if (line.startsWith('-') && !line.startsWith('---')) removed++
    }
  }
  return `+${added} −${removed}`
}

const RUN_KIND: Record<string, string> = {
  Read: 'read', read: 'read', Grep: 'search', Glob: 'search', WebSearch: 'search', webSearch: 'search', search: 'search',
  Bash: 'command', commandExecution: 'command', WebFetch: 'fetch', fetch: 'fetch'
}
const RUN_WORDS: Record<string, string> = {
  read: '读取 {count} 个文件', search: '搜索 {count} 次', command: '运行 {count} 个命令', fetch: '读取 {count} 个网页', browser: '浏览器操作 {count} 次'
}

// What a run of calls did, counted by kind in the order each kind first came up.
export function runSummary(tools: ToolCall[]): string {
  const order: string[] = []
  const counts = new Map<string, number>()
  const labels = new Map<string, string>()
  for (const tool of tools) {
    const own = antumiToolName(tool.name)
    const known = RUN_KIND[tool.name] ?? (own !== null && own.startsWith('browser_') ? 'browser' : undefined)
    const kind = known ?? `tool:${tool.name}`
    if (!counts.has(kind)) {
      order.push(kind)
      labels.set(kind, known === undefined ? toolLabel(tool) : '')
    }
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return order.map((kind: string) => {
    const count = String(counts.get(kind) ?? 0)
    const words = RUN_WORDS[kind]
    return words !== undefined ? words.replace('{count}', count) : `${labels.get(kind) ?? ''} ${count} 次`
  }).join('，')
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`
  if (count < 1000000) return `${Math.round(count / 1000)}k`
  return `${(count / 1000000).toFixed(1)}M`
}

export function workedFor(durationMs: number): string {
  const seconds = Math.max(1, Math.round(durationMs / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return seconds % 60 !== 0 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 !== 0 ? `${hours} 小时 ${minutes % 60} 分` : `${hours} 小时`
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

// A moment as a clock reads it, with the date when it is not today.
export function clock(at: number, now: number): string {
  const date = new Date(at)
  const minutes = String(date.getMinutes())
  const time = `${date.getHours()}:${minutes.length < 2 ? '0' + minutes : minutes}`
  return sameDay(date, new Date(now)) ? time : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
}

// Claude Code once said when a usage limit lifts only as epoch seconds after a bar.
export function readableNotice(text: string, now: number): string {
  return text.replace(/Claude AI usage limit reached\|(\d{10})/g, (_match: string, seconds: string) => {
    return `Claude 的用量到了上限，${clock(Number(seconds) * 1000, now)} 恢复`
  })
}

// How a turn ended, how long it ran and what it took.
export function turnText(turn: TurnEnd, now: number): string {
  let tokens = ''
  if (turn.total !== null) tokens = ` · 总 ${formatTokens(turn.total)} tokens`
  else if (turn.input !== null && turn.output !== null) tokens = ` · ↑ ${formatTokens(turn.input)} ↓ ${formatTokens(turn.output)}`
  const took = (turn.durationMs !== null ? ` · ${workedFor(turn.durationMs)}` : '') + tokens
  const why = !turn.resumed ? '' : turn.resumedBy === 'command' ? '后台命令结束后继续，' : turn.resumedBy === 'subagent' ? '子 Agent 回来后继续，' : '自动继续，'
  const error = turn.error !== null && turn.error.length > 0 ? `：${readableNotice(turn.error, now)}` : ''
  if (turn.state === 'completed') return `${why}完成${took}`
  return `${why}${turn.state === 'interrupted' ? '已中断' : '失败'}${took}${error}`
}

export function usageLimitText(limit: UsageLimit, now: number): string {
  if (limit.status === 'retrying') return '额度已用完 · 正在继续…'
  if (limit.status === 'continued') return limit.continuedAt === null ? '额度已用完 · 已继续' : `额度已用完 · 已于${clock(limit.continuedAt, now)} 继续`
  if (limit.status === 'waiting' && limit.autoContinue && limit.continueAt !== null) return `额度已用完 · 将在${clock(limit.continueAt, now)} 自动继续`
  if (limit.resetsAt !== null && limit.resetsAt <= now) return '额度已恢复'
  return limit.resetsAt === null ? '额度已用完' : `额度已用完 · ${clock(limit.resetsAt, now)} 恢复`
}

export function decisionText(decision: string): string {
  return decision === 'allow' ? '允许' : decision === 'allowForSession' ? '本会话都允许' : '拒绝'
}

export function resolutionText(resolution: string | null): string {
  if (resolution === null) return '等你'
  return resolution === 'allowed' ? '已允许' : resolution === 'allowedForSession' ? '本会话都允许' : resolution === 'denied' ? '已拒绝' : resolution === 'answered' ? '已回答' : '已取消'
}

const PLAN_TOOLS = ['ExitPlanMode', 'plan', 'cursor/create_plan']

export function isPlanApproval(item: ChatItem): boolean {
  return item.approval !== null && PLAN_TOOLS.indexOf(item.approval.tool) >= 0
}

// The notice either agent leaves where its context was compacted, drawn as a divider.
export const CONTEXT_COMPACTED = '对话上下文已压缩'

const MODE_NAMES: Record<string, Record<string, string>> = {
  claude: { ask: '逐项确认', acceptEdits: '自动接受编辑', plan: '规划', auto: '自动判断', bypass: '全部放行' },
  codex: { ask: '逐项确认', acceptEdits: '自动', plan: '规划', readOnly: '只读', bypass: '全部放行' },
  cursor: { ask: 'Agent', plan: 'Plan', readOnly: 'Ask' },
  opencode: { ask: 'Build', acceptEdits: '自动', plan: 'Plan', readOnly: '只读', bypass: '全部放行' },
  pi: { ask: '默认', acceptEdits: '自动', plan: '规划', readOnly: '只读', bypass: '全部放行' },
  dsh: { ask: '默认', acceptEdits: '自动', plan: '规划', readOnly: '只读', bypass: '全部放行' },
  antigravity: { ask: '逐项确认', acceptEdits: '自动接受编辑', auto: '自动判断', plan: '规划', bypass: '全部放行' },
  zcode: { ask: '修改前询问', acceptEdits: '自由编辑', plan: '规划', auto: '自主', readOnly: '只读', bypass: '全部放行' },
  kimi: { ask: 'Default', plan: 'Plan', auto: 'Auto', bypass: 'YOLO' },
  gemini: { ask: 'Default', acceptEdits: 'Auto Edit', plan: 'Plan', bypass: 'YOLO' },
  codebuddy: { ask: '每次询问', acceptEdits: '自动接受编辑', plan: '规划', auto: '自动审查', bypass: '全部放行' },
  codearts: { ask: 'Build', acceptEdits: '自动', plan: '规划', readOnly: '只读', bypass: '全部放行' }
}

// A mode the agent names that Antumi has no name for shows as the agent says it.
export function modeName(agent: string, mode: string): string {
  const names = MODE_NAMES[agent]
  return names !== undefined && names[mode] !== undefined ? names[mode] : mode
}
