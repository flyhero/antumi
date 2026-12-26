import { z } from 'zod'
import { AGENT_CALL_TOOLS, MAX_OPEN_PROPOSALS, PROPOSE_TOOL, Proposal, type ProposalKind, type RpcConnection } from '@antumi/protocol'
import { ProfileCreateInput, RoutineCreateInput } from './mcp-management-tools'
import { mcpInputSchema } from './mcp-schema'

const WHAT: Readonly<Record<ProposalKind, string>> = {
  agent: 'kind 为 agent 提议保存一个智能体，内容写在 agent 里：name 和 agent（外部智能体）必填，capability 默认只读，要改文件的填 develop，instructions 写它的工作指令。',
  routine: `kind 为 routine 提议一条定时任务，内容写在 routine 里：schedule 按 kind 传 hourly(every, minute)、daily/weekdays(time HH:MM)、weekly(days 0=周日, time)、cron(expression 五段)、manual；target 按 kind 传 new(agent 或 auto, projectPaths, text) 或 profile(profileId, into: new|home, projectPaths，home 传 [], text)，text 是每次运行的完整指令，profileId 用 ${AGENT_CALL_TOOLS.list} 查；handoff 可选，跑完把结果移交为任务。`
}
const NAMED: Readonly<Record<ProposalKind, string>> = { agent: '智能体', routine: '定时任务' }

const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], isError })
const issues = (error: z.ZodError) => error.issues.map((issue) => `${issue.path.join('.') || '参数'} ${issue.message}`).join('；')

// What an agent proposes the user make (Proposals), for the kinds its own tools are off for. The
// fields are the management tools' own, so a proposal takes nothing they would not.
export function proposeToolOverCore(withCore: <T>(action: (rpc: RpcConnection) => Promise<T>) => Promise<T>, id: string, kinds: readonly ProposalKind[]) {
  if (kinds.length === 0) return []
  const input = (content: Readonly<Record<ProposalKind, z.ZodType>>) => z.object({
    kind: z.enum(kinds), reason: z.string().trim().min(1).max(1000),
    ...Object.fromEntries(kinds.map((kind) => [kind, kinds.length === 1 ? content[kind] : content[kind].optional()]))
  }).strict()
  const Input = input({ agent: ProfileCreateInput, routine: RoutineCreateInput })
  // Listed without what takes ids an agent has no way to look up here; one given is taken all the same.
  const Listed = input({ agent: ProfileCreateInput.omit({ skills: true, mcpServers: true, callableProfiles: true, callableSquads: true, inheritCodingRules: true }), routine: RoutineCreateInput })
  const named = kinds.map((kind) => NAMED[kind]).join('或')
  const description = `提议给用户建${named}：会话里出现一张卡片，用户点了才会建，点之前什么都不存在。用户想要${named}时用，不要自己主动推销。reason 用一两句话说为什么。${kinds.map((kind) => WHAT[kind]).join('')}用户会看到全部内容，点了就照原样建，所以要写完整。不挡这一轮，结果会作为新消息发给你；同时最多 ${MAX_OPEN_PROPOSALS} 个没处理的，同名的新提议取代旧的。不能修改或删除已有的。`
  return [{
    spec: { name: PROPOSE_TOOL, description, inputSchema: mcpInputSchema(Listed),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
    run: async (raw: Record<string, unknown>) => {
      const args = Input.safeParse(raw)
      if (!args.success) return text(`参数不对，没有提议：${issues(args.error)}`, true)
      const { kind, reason } = args.data
      if (raw[kind] === undefined) return text(`参数不对，没有提议：要建的内容写在 ${kind} 里`, true)
      const proposal = Proposal.safeParse({ kind, reason, fields: raw[kind] })
      if (!proposal.success) return text(`参数不对，没有提议：${issues(proposal.error)}`, true)
      try {
        const { replaced } = await withCore((rpc) => rpc.call('conversations.propose', { id, proposal: proposal.data }))
        return text(`提议已经放进会话${replaced ? '，取代了之前同名的那张' : ''}。现在还没有建任何东西，用户点了才会建；用户看得到卡片，不用告诉他去哪里点。这一轮可以结束了，结果会作为新消息发给你。`)
      } catch (error) {
        return text(`没能提议，什么都没有放进会话：${error instanceof Error ? error.message : String(error)}`, true)
      }
    }
  }]
}
