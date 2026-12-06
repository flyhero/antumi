import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { antumiToolName, ChatItem, CONTEXT_COMPACTED } from '@antumi/protocol'
import type { ChatStageOptions } from '../../chat-driver'
import { OpenCodeAcp } from './opencode-acp'
import { buildGoalContinuationPrompt, buildGoalKickoffPrompt, parseGoalVerdict } from './opencode-goal'
import { placeMessage } from './opencode-rewind'
import { parseChatRecord } from '../../chat-log'

// Frames as OpenCode 2.1's ACP (packages/cli/src/acp) sends them: capabilities named by objects,
// its primary agents, models and effort as session config options, and tool calls with a name.
const OPTIONS: ChatStageOptions = { cwd: '/work/repo', extraDirs: ['/work/other'], resume: null, mcp: { command: 'node', args: ['mcp.mjs'] } }
const INITIALIZED = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    mcpCapabilities: { http: true, sse: false },
    promptCapabilities: { embeddedContext: true, image: true },
    sessionCapabilities: { additionalDirectories: {}, close: {}, delete: {}, fork: {}, list: {}, resume: {} },
    _meta: { 'opencode/child-session-updates': true }
  },
  authMethods: [{ id: 'opencode-login', name: 'Login with opencode', description: 'Run `opencode auth login` in the terminal' }],
  agentInfo: { name: 'OpenCode', version: '2.1.1' }
}
const config = (model = 'anthropic/claude-sonnet-5-5', mode = 'build') => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'anthropic/claude-sonnet-5-5', name: 'anthropic/Claude Sonnet 5.5' }, { value: 'openai/gpt-6', name: 'openai/GPT-6' }] },
  ...(model.startsWith('anthropic/') ? [{ id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [{ value: 'high', name: 'High' }, { value: 'default', name: 'Default' }] }] : []),
  { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }, { value: 'antumi-readonly', name: 'antumi-readonly' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] }
]
const Request = z.looseObject({ id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.unknown().optional() })
const receive = (driver: OpenCodeAcp, frame: unknown, at = 2) => driver.apply({ dir: 'in', at, frame })
const due = (driver: OpenCodeAcp) => {
  const frames = driver.due()
  frames.forEach((frame) => driver.apply({ dir: 'out', at: 1, frame }))
  return frames.map((frame) => Request.parse(frame))
}
const update = (driver: OpenCodeAcp, content: unknown) => receive(driver, { method: 'session/update', params: { sessionId: 'ses_1', update: content } })
const items = <K extends ChatItem['kind']>(driver: OpenCodeAcp, kind: K) => driver.items.list().filter((item): item is Extract<ChatItem, { kind: K }> => item.kind === kind)

function opened(options: ChatStageOptions = OPTIONS, initialized: unknown = INITIALIZED, driver = new OpenCodeAcp('stage', options)): OpenCodeAcp {
  due(driver)
  receive(driver, { id: 'opencode-init', result: initialized })
  expect(due(driver).map((frame) => frame.method)).toEqual(['authenticate'])
  receive(driver, { id: 'opencode-auth', result: {} })
  const [session] = due(driver)
  // Antumi's own MCP server rides in its config instead (opencodeConfig), where Code Mode can be off.
  expect(session).toMatchObject({ method: 'session/new', params: { cwd: '/work/repo', additionalDirectories: ['/work/other'], mcpServers: [] } })
  receive(driver, { id: 'opencode-session', result: { sessionId: 'ses_1', configOptions: config() } })
  return driver
}

describe('OpenCode over ACP', () => {
  it('opens a session with its login and extra folders, and reads its config', () => {
    const driver = opened()
    expect(driver.ready()).toBe(true)
    expect(driver.failure()).toBeNull()
    expect(driver.providerSessionId()).toBe('ses_1')
    expect(items(driver, 'state').at(-1)).toMatchObject({
      permissionMode: 'ask',
      permissionModes: ['ask', 'plan', 'readOnly'],
      model: 'anthropic/claude-sonnet-5-5',
      effort: 'default',
      models: [expect.objectContaining({ id: 'anthropic/claude-sonnet-5-5', efforts: ['high', 'default'] }), expect.objectContaining({ id: 'openai/gpt-6' })]
    })
  })

  it('switches mode, model and effort through its config options', () => {
    const driver = opened()
    expect(Request.parse(driver.setOption('permissionMode', 'readOnly')[0])).toMatchObject({ method: 'session/set_config_option', params: { configId: 'mode', value: 'antumi-readonly' } })
    expect(Request.parse(driver.setOption('effort', 'high')[0])).toMatchObject({ method: 'session/set_config_option', params: { configId: 'effort', value: 'high' } })
    const [model] = driver.setOption('model', 'openai/gpt-6')
    driver.apply({ dir: 'out', at: 3, frame: model })
    expect(Request.parse(model)).toMatchObject({ method: 'session/set_config_option', params: { configId: 'model', value: 'openai/gpt-6' } })
    // The new model has no effort levels: the previous one's level goes with it.
    receive(driver, { id: Request.parse(model).id, result: { configOptions: config('openai/gpt-6') } })
    expect(items(driver, 'state').at(-1)).toMatchObject({ model: 'openai/gpt-6', effort: null })
  })

  it('starts a read-only stage in the agent Antumi adds for it', () => {
    const driver = new OpenCodeAcp('stage', { ...OPTIONS, readOnly: true, preferred: { permissionMode: 'readOnly' } })
    due(driver)
    receive(driver, { id: 'opencode-init', result: INITIALIZED })
    due(driver)
    receive(driver, { id: 'opencode-auth', result: {} })
    due(driver)
    receive(driver, { id: 'opencode-session', result: { sessionId: 'ses_1', configOptions: config() } })
    const [initial] = due(driver)
    expect(initial).toMatchObject({ method: 'session/set_config_option', params: { configId: 'mode', value: 'antumi-readonly' } })
    receive(driver, { id: initial!.id, result: { configOptions: config(undefined, 'antumi-readonly') } })
    expect(driver.ready()).toBe(true)
    expect(items(driver, 'state').at(-1)).toMatchObject({ permissionMode: 'readOnly', permissionModes: ['readOnly'] })
  })

  it('runs a turn: shell by its kind, Antumi\'s tools by Antumi\'s names, others by their own', () => {
    const driver = opened()
    const message = driver.send('show me')
    driver.apply({ dir: 'out', at: 3, frame: message.logged })

    update(driver, { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'shell', title: 'pnpm test', kind: 'execute', status: 'pending', rawInput: { command: 'pnpm test' } })
    receive(driver, { id: 4, method: 'session/request_permission', params: { sessionId: 'ses_1', toolCall: { toolCallId: 'call_1', name: 'shell', title: 'pnpm test', kind: 'execute', status: 'pending' }, options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'always', kind: 'allow_always', name: 'Always allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] } })
    const [approval] = items(driver, 'approval')
    expect(approval).toMatchObject({ tool: 'commandExecution', choices: [expect.objectContaining({ id: 'once', decision: 'allow' }), expect.objectContaining({ id: 'always', decision: 'allowForSession' }), expect.objectContaining({ id: 'reject', decision: 'deny' })] })
    driver.respond(approval!.requestId, { decision: 'allow', choice: 'always' }).forEach((frame) => driver.apply({ dir: 'out', at: 4, frame }))
    update(driver, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'in_progress', kind: 'execute', title: 'pnpm test' })
    update(driver, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', rawOutput: {} })

    update(driver, { sessionUpdate: 'tool_call', toolCallId: 'call_2', name: 'antumi_show_preview', title: 'antumi_show_preview', kind: 'other', status: 'pending', rawInput: { path: '/work/repo/out.png' } })
    update(driver, { sessionUpdate: 'tool_call_update', toolCallId: 'call_2', status: 'in_progress', kind: 'other' })
    update(driver, { sessionUpdate: 'tool_call', toolCallId: 'call_3', name: 'todowrite', title: 'todowrite', kind: 'other', status: 'pending', rawInput: {} })
    update(driver, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
    receive(driver, { id: 'opencode-prompt-1', result: { stopReason: 'end_turn' } })

    const tools = items(driver, 'tool')
    expect(tools.map((tool) => tool.name)).toEqual(['commandExecution', 'antumi.show_preview', 'todowrite'])
    expect(antumiToolName(tools[1]!.name)).toBe('show_preview')
    expect(items(driver, 'turn')[0]).toMatchObject({ state: 'completed', error: null })
  })

  it('resumes a session by loading it, where OpenCode answers with its config alone', () => {
    const driver = new OpenCodeAcp('stage', { ...OPTIONS, resume: 'ses_1' })
    due(driver)
    receive(driver, { id: 'opencode-init', result: INITIALIZED })
    due(driver)
    receive(driver, { id: 'opencode-auth', result: {} })
    expect(due(driver)).toEqual([expect.objectContaining({ method: 'session/load', params: expect.objectContaining({ sessionId: 'ses_1' }) })])
    receive(driver, { id: 'opencode-session', result: { configOptions: config() } })
    expect(driver.ready()).toBe(true)
    expect(driver.providerSessionId()).toBe('ses_1')
  })

  const compaction = (status: string, messageId: string, extra: object = {}) => ({ sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status, messageId, reason: 'manual', ...extra } } })

  it('shows a compaction going on, then a divider once, and a failure the user did not cause', () => {
    const driver = opened()
    driver.apply({ dir: 'out', at: 3, frame: driver.send('/compact').logged })
    update(driver, compaction('started', 'msg_1'))
    expect(items(driver, 'state').at(-1)).toMatchObject({ activity: '正在压缩上下文' })
    update(driver, compaction('completed', 'msg_1'))
    update(driver, compaction('completed', 'msg_1'))
    expect(items(driver, 'state').at(-1)).toMatchObject({ activity: null })
    expect(items(driver, 'notice')).toEqual([expect.objectContaining({ id: 'compact:msg_1', level: 'info', text: CONTEXT_COMPACTED })])

    update(driver, compaction('started', 'msg_2'))
    update(driver, compaction('failed', 'msg_2', { error: { type: 'aborted', message: 'The operation was aborted.' } }))
    update(driver, compaction('started', 'msg_3'))
    update(driver, compaction('failed', 'msg_3', { error: { type: 'compaction.interrupted', message: 'interrupted' } }))
    expect(items(driver, 'notice')).toHaveLength(1)
    expect(items(driver, 'state').at(-1)).toMatchObject({ activity: null })
    update(driver, compaction('started', 'msg_4'))
    update(driver, compaction('failed', 'msg_4', { error: { type: 'provider', message: 'context window exceeded' } }))
    expect(items(driver, 'notice').at(-1)).toMatchObject({ level: 'warning', text: expect.stringContaining('context window exceeded') })

    // Whatever else is going on, the turn's end clears it.
    update(driver, compaction('started', 'msg_5'))
    receive(driver, { id: 'opencode-prompt-1', result: { stopReason: 'cancelled' } })
    expect(items(driver, 'state').at(-1)).toMatchObject({ activity: null })
  })

  it('leaves the compactions a loaded session replays out of the chat and its log', () => {
    const driver = new OpenCodeAcp('stage', { ...OPTIONS, resume: 'ses_1' })
    due(driver)
    receive(driver, { id: 'opencode-init', result: INITIALIZED })
    due(driver)
    receive(driver, { id: 'opencode-auth', result: {} })
    due(driver)
    const replayed = { method: 'session/update', params: { sessionId: 'ses_1', update: compaction('completed', 'msg_old') } }
    expect(driver.logged(replayed)).toBeNull()
    receive(driver, replayed)
    receive(driver, { id: 'opencode-session', result: { configOptions: config() } })
    expect(items(driver, 'notice')).toEqual([])
    expect(driver.logged(replayed)).toEqual(replayed)
  })

  // Recorded from OpenCode 2.1.1 (fixtures/opencode-recordings.md).
  const replay = (file: string, options: ChatStageOptions) => {
    const records = readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8').trim().split('\n').map(parseChatRecord)
    expect(records.flatMap((record, index) => record ? [] : [index])).toEqual([])
    const driver = new OpenCodeAcp('stage', options)
    records.forEach((record) => { if (record) driver.apply(record) })
    for (const item of driver.items.list()) expect(ChatItem.safeParse(item).success).toBe(true)
    expect(driver.due()).toEqual([])
    return driver
  }

  it('replays a real session: Antumi\'s preview, browser and terminal tools by Antumi\'s names, its own ask answered', () => {
    const driver = replay('opencode-session.jsonl', { ...OPTIONS, extraDirs: [] })
    expect(items(driver, 'turn').map((turn) => turn.state)).toEqual(['completed', 'completed', 'completed'])
    // Its answer's tokens, the cache counted as input; the free model costs nothing.
    expect(items(driver, 'turn')[0]).toMatchObject({ usage: { input: 15232 + 27136, output: 475 }, metering: { reportedCostUsd: 0 } })
    const tools = items(driver, 'tool').map((tool) => tool.name)
    expect(tools).toEqual(expect.arrayContaining(['fileChange', 'antumi.show_preview', 'antumi.browser_navigate', 'antumi.browser_screenshot', 'antumi.terminal_run', 'antumi.terminal_read']))
    expect(tools.filter((name) => name === 'execute')).toEqual([])
    expect(items(driver, 'approval').find((approval) => approval.tool === 'antumi_terminal_run' || approval.tool === 'antumi.terminal_run')).toMatchObject({ resolution: 'allowed' })
  })

  it('replays a real resume: the loaded session goes on under its id', () => {
    const driver = replay('opencode-resume.jsonl', { ...OPTIONS, extraDirs: [], resume: 'ses_0001' })
    expect(driver.providerSessionId()).toBe('ses_0001')
    expect(items(driver, 'turn').at(-1)).toMatchObject({ state: 'completed', usage: { input: expect.any(Number), output: expect.any(Number) } })
  })
  it('takes no message into a running turn before 2.3, and steers it with _session/steering once initialize offers it', () => {
    const old = opened()
    old.apply({ dir: 'out', at: 3, frame: old.send('work').logged })
    expect(old.canSteer()).toBe(false)
    expect(() => old.steer('more')).toThrow()

    const driver = opened(OPTIONS, { ...INITIALIZED, agentInfo: { name: 'OpenCode', version: '2.3.0' }, _meta: { steering: { supported: true } } })
    driver.apply({ dir: 'out', at: 3, frame: driver.send('work').logged })
    expect(driver.canSteer()).toBe(true)
    const steer = Request.parse(driver.steer('skip the docs').logged)
    expect(steer).toMatchObject({ method: '_session/steering', params: { sessionId: 'ses_1', prompt: [{ type: 'text', text: 'skip the docs' }], _meta: { steering: { idleBehavior: 'promptRequired' } } } })
    driver.apply({ dir: 'out', at: 4, frame: steer, ref: 'docs' })
    receive(driver, { id: steer.id, result: { outcome: 'injected' } })
    expect(items(driver, 'user').at(-1)).toMatchObject({ id: 'u:docs', text: 'skip the docs', steer: true })

    const late = Request.parse(driver.steer('and lint').logged)
    driver.apply({ dir: 'out', at: 5, frame: late, ref: 'lint' })
    receive(driver, { id: late.id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } })
    expect(items(driver, 'state').at(-1)?.queue).toMatchObject([{ ref: 'lint', text: 'and lint' }])
  })

  it('places each message between the replies around it, by the ids its chunks carry, the same when rebuilt from its log', () => {
    const records: Parameters<OpenCodeAcp['apply']>[0][] = []
    const logged = new OpenCodeAcp('stage', OPTIONS)
    const applied = logged.apply.bind(logged)
    logged.apply = (record) => { records.push(record); applied(record) }
    const driver = opened(OPTIONS, { ...INITIALIZED, agentInfo: { name: 'OpenCode', version: '2.3.0' }, _meta: { steering: { supported: true } } }, logged)
    const apply = (record: Parameters<OpenCodeAcp['apply']>[0]) => driver.apply(record)
    const chunk = (sessionUpdate: string, messageId: string) => apply({ dir: 'in', at: 2, frame: { method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate, messageId, content: { type: 'text', text: 'x' } } } } })
    const turn = (ref: string, text: string) => apply({ dir: 'out', at: 3, frame: driver.send(text).logged, ref })
    const done = (n: number) => apply({ dir: 'in', at: 4, frame: { id: `opencode-prompt-${n}`, result: { stopReason: 'end_turn' } } })

    turn('a', 'first')
    chunk('agent_thought_chunk', 'msg_02:reasoning:0')
    chunk('agent_message_chunk', 'msg_02')
    done(1)
    // Stopped before any reply, then sent again under its ref: it keeps where it first went.
    turn('b', 'second')
    apply({ dir: 'in', at: 4, frame: { id: 'opencode-prompt-2', result: { stopReason: 'cancelled' } } })
    apply({ dir: 'out', at: 3, frame: driver.send('second').logged, ref: 'b' })
    chunk('agent_message_chunk', 'msg_05')
    // Taken into the turn while its reply is still going: placed after that reply, not before it.
    const steer = Request.parse(driver.steer('also this').logged)
    apply({ dir: 'out', at: 4, frame: steer, ref: 'c' })
    apply({ dir: 'in', at: 4, frame: { id: steer.id, result: { outcome: 'injected' } } })
    chunk('agent_message_chunk', 'msg_05')
    chunk('agent_message_chunk', 'msg_07')
    done(3)

    expect(driver.rewindTarget('a')).toEqual({ text: 'first', after: null, reply: 'msg_02' })
    expect(driver.rewindTarget('b')).toEqual({ text: 'second', after: 'msg_02', reply: 'msg_05' })
    expect(driver.rewindTarget('c')).toEqual({ text: 'also this', after: 'msg_05', reply: 'msg_07' })
    expect(driver.rewindTarget('nope')).toBeNull()

    const rebuilt = new OpenCodeAcp('stage', OPTIONS)
    for (const record of records) rebuilt.apply(record)
    expect(['a', 'b', 'c'].map((ref) => rebuilt.rewindTarget(ref))).toEqual(['a', 'b', 'c'].map((ref) => driver.rewindTarget(ref)))
  })

  it('enriches /goal in available_commands_update and retains /goal when OpenCode omits it', () => {
    const driver = opened()
    update(driver, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'compact', description: 'Compact context' }
      ]
    })
    expect(items(driver, 'state').at(-1)?.commands).toEqual([
      { name: 'compact', description: 'Compact context', argumentHint: null, argumentMode: 'none', kind: 'command' },
      { name: 'goal', description: '持续自主执行直到达成目标，或查看、暂停、继续、清除当前目标', argumentHint: '<目标> | status | pause | resume | clear', argumentMode: 'any', requiresArgument: true, kind: 'command' }
    ])
    update(driver, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'compact', description: 'Compact context' },
        { name: 'goal', description: 'keep working until an objective is met [pause|resume|clear]' }
      ]
    })
    expect(items(driver, 'state').at(-1)?.commands).toEqual([
      { name: 'compact', description: 'Compact context', argumentHint: null, argumentMode: 'none', kind: 'command' },
      { name: 'goal', description: 'keep working until an objective is met [pause|resume|clear]', argumentHint: '<目标> | status | pause | resume | clear', argumentMode: 'any', requiresArgument: true, kind: 'command' }
    ])
  })

  it('drives /goal across multiple rounds on a third-party provider, isolates judge forks, and replays deterministically', () => {
    const providerModels = [
      { id: 'antumi-gateway/deepseek-chat', label: 'DeepSeek Chat', description: null, efforts: [], isDefault: true },
      { id: 'antumi-gateway/qwen-coder', label: 'Qwen Coder', description: null, efforts: [], isDefault: false }
    ]
    const providerConfig = (model = 'antumi-gateway/deepseek-chat', mode = 'build') => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'antumi-gateway/deepseek-chat', name: 'Gateway / DeepSeek Chat' },
          { value: 'antumi-gateway/qwen-coder', name: 'Gateway / Qwen Coder' },
          { value: 'anthropic/claude-sonnet-5-5', name: 'Anthropic / Claude Sonnet 5.5' }
        ]
      },
      {
        id: 'mode',
        name: 'Session Mode',
        category: 'mode',
        type: 'select',
        currentValue: mode,
        options: [
          { value: 'build', name: 'Build' },
          { value: 'plan', name: 'Plan' },
          { value: 'antumi-readonly', name: 'antumi-readonly' },
          { value: 'antumi-goal-review', name: 'antumi-goal-review' }
        ]
      }
    ]

    const records: Parameters<OpenCodeAcp['apply']>[0][] = []
    const tracked = new OpenCodeAcp('stage', { ...OPTIONS, instructions: 'Always verify with tests.', providerModels })
    const rawApply = tracked.apply.bind(tracked)
    tracked.apply = (record) => { records.push(record); rawApply(record) }

    due(tracked)
    receive(tracked, { id: 'opencode-init', result: { ...INITIALIZED, agentInfo: { name: 'OpenCode', version: '2.4.4' }, _meta: { steering: { supported: true } } } })
    due(tracked)
    receive(tracked, { id: 'opencode-auth', result: {} })
    due(tracked)
    receive(tracked, { id: 'opencode-session', result: { sessionId: 'ses_1', configOptions: providerConfig('antumi-gateway/qwen-coder') } })

    const outgoing = tracked.send('/goal "修复登录按钮并运行单测"')
    const wirePrompt = z.object({ params: z.object({ prompt: z.array(z.object({ text: z.string() })) }) }).parse(outgoing.wire)
    expect(wirePrompt.params.prompt[0]?.text).toContain('Always verify with tests.')
    expect(wirePrompt.params.prompt[0]?.text).toContain('<untrusted_objective>\n修复登录按钮并运行单测\n</untrusted_objective>')
    expect(wirePrompt.params.prompt[0]?.text.trimStart().startsWith('/goal')).toBe(false)

    tracked.apply({ dir: 'out', at: 10, frame: outgoing.logged, ref: 'goal-1' })
    expect(items(tracked, 'user')[0]).toMatchObject({ id: 'u:goal-1', text: '/goal "修复登录按钮并运行单测"' })
    expect(items(tracked, 'state').at(-1)?.activity).toBe('正在执行目标（第 1/50 轮）')

    // Round 1: edits code, ends turn -> triggers forked read-only reviewer check.
    update(tracked, { sessionUpdate: 'agent_message_chunk', messageId: 'msg_r1', content: { type: 'text', text: 'Updated LoginButton.tsx.' } })
    update(tracked, { sessionUpdate: 'tool_call', toolCallId: 'call_edit', name: 'edit', title: 'LoginButton.tsx', kind: 'edit', status: 'completed', rawInput: { path: '/work/repo/LoginButton.tsx' } })
    receive(tracked, { id: 'opencode-prompt-1', result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 40 } } }, 11)
    expect(tracked.activity()).toBe('running')
    expect(items(tracked, 'state').at(-1)?.activity).toBe('正在检查目标完成情况')

    const [fork1] = due(tracked)
    expect(fork1).toEqual({
      jsonrpc: '2.0',
      id: fork1!.id,
      method: 'session/new',
      params: { cwd: '/work/repo', mcpServers: [] }
    })
    // Simulate review session defaulting to another model and build mode: driver syncs third-party model + antumi-goal-review before judging.
    receive(tracked, { id: fork1!.id, result: { sessionId: 'ses_judge_1', configOptions: providerConfig('antumi-gateway/deepseek-chat', 'build') } }, 12)

    const [cfgModel] = due(tracked)
    expect(cfgModel).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_judge_1', configId: 'model', value: 'antumi-gateway/qwen-coder' } })
    receive(tracked, { id: cfgModel!.id, result: { configOptions: providerConfig('antumi-gateway/qwen-coder', 'build') } }, 13)
    expect(items(tracked, 'state').at(-1)?.model).toBe('antumi-gateway/qwen-coder')

    const [cfgMode] = due(tracked)
    expect(cfgMode).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_judge_1', configId: 'mode', value: 'antumi-goal-review' } })
    receive(tracked, { id: cfgMode!.id, result: { configOptions: providerConfig('antumi-gateway/qwen-coder', 'antumi-goal-review') } }, 14)
    // Main session mode stays ask ('build'), unaffected by the temporary judge fork's read-only config.
    expect(items(tracked, 'state').at(-1)?.permissionMode).toBe('ask')

    const [judge1] = due(tracked)
    expect(judge1).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_judge_1' } })
    const judge1Text = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(judge1!.params).prompt[0]?.text ?? ''
    expect(judge1Text).toContain('<untrusted_conversation_evidence>')
    expect(judge1Text).toContain('Updated LoginButton.tsx.')
    expect(judge1Text).toContain('LoginButton.tsx')
    receive(tracked, {
      method: 'session/update',
      params: {
        sessionId: 'ses_judge_1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"continue","reason":"尚未运行单元测试","next_step":"运行 pnpm test"}' } }
      }
    }, 15)
    receive(tracked, { id: judge1!.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } } }, 16)

    // Fork deletion + Round 2 continuation are emitted together without creating a second user bubble.
    const round2Frames = due(tracked)
    expect(round2Frames.map((frame) => frame.method)).toEqual(['session/delete', 'session/prompt'])
    expect(round2Frames[0]).toMatchObject({ params: { sessionId: 'ses_judge_1' } })
    expect(round2Frames[1]).toMatchObject({ params: { sessionId: 'ses_1', prompt: [{ text: expect.stringContaining('Next step: 运行 pnpm test') }] } })
    receive(tracked, { id: round2Frames[0]!.id, result: {} }, 17)
    expect(items(tracked, 'user')).toHaveLength(1)
    expect(items(tracked, 'state').at(-1)?.activity).toBe('正在执行目标（第 2/50 轮）')

    // Round 2: runs tests, finishes -> judge answers "done".
    update(tracked, { sessionUpdate: 'tool_call', toolCallId: 'call_test', name: 'shell', title: 'pnpm test', kind: 'execute', status: 'completed', rawInput: { command: 'pnpm test' } })
    update(tracked, { sessionUpdate: 'agent_message_chunk', messageId: 'msg_r2', content: { type: 'text', text: 'All tests passed.' } })
    receive(tracked, { id: round2Frames[1]!.id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30 } } }, 18)

    const [fork2] = due(tracked)
    receive(tracked, { id: fork2!.id, result: { sessionId: 'ses_judge_2', configOptions: providerConfig('antumi-gateway/qwen-coder', 'antumi-goal-review') } }, 19)
    const [judge2] = due(tracked)
    receive(tracked, {
      method: 'session/update',
      params: {
        sessionId: 'ses_judge_2',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"登录按钮已修复且单测通过"}' } }
      }
    }, 20)
    receive(tracked, { id: judge2!.id, result: { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 15 } } }, 21)
    const [del2] = due(tracked)
    expect(del2).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_judge_2' } })
    receive(tracked, { id: del2!.id, result: {} }, 22)

    expect(tracked.activity()).toBe('idle')
    expect(items(tracked, 'turn')).toEqual([
      expect.objectContaining({
        state: 'completed',
        error: null,
        usage: { input: 390, output: 105 }
      })
    ])
    expect(items(tracked, 'assistant').map((item) => item.text)).toEqual(['Updated LoginButton.tsx.', 'All tests passed.'])
    expect(items(tracked, 'notice')).toContainEqual(expect.objectContaining({ level: 'info', text: '目标已达成：登录按钮已修复且单测通过' }))

    // Deterministic replay from ChatLog records.
    const replayed = new OpenCodeAcp('stage', { ...OPTIONS, instructions: 'Always verify with tests.', providerModels })
    for (const record of records) replayed.apply(record)
    expect(replayed.due()).toEqual([])
    expect(items(replayed, 'turn')).toEqual(items(tracked, 'turn'))
    expect(replayed.rewindTarget('goal-1')).toEqual(tracked.rewindTarget('goal-1'))
    expect(replayed.rewindTarget('goal-1')).toMatchObject({ text: '/goal "修复登录按钮并运行单测"', after: null, reply: 'msg_r1' })
  })

  it('supports /goal status, pause, resume, clear, interrupt during judge, and objective length validation without breaking /compact', () => {
    const records: Parameters<OpenCodeAcp['apply']>[0][] = []
    const base = new OpenCodeAcp('stage', OPTIONS)
    const rawApply = base.apply.bind(base)
    base.apply = (record) => { records.push(record); rawApply(record) }
    const driver = opened(OPTIONS, { ...INITIALIZED, agentInfo: { name: 'OpenCode', version: '2.4.4' }, _meta: { steering: { supported: true } } }, base)

    // Bare /goal when no goal is set uses no-op authenticate on wire and displays usage.
    const status0 = driver.send('/goal')
    expect(Request.parse(status0.wire)).toMatchObject({ method: 'authenticate' })
    driver.apply({ dir: 'out', at: 3, frame: status0.logged, ref: 'g0' })
    receive(driver, { id: Request.parse(status0.logged).id, result: {} }, 4)
    expect(items(driver, 'assistant').at(-1)?.text).toContain('用法：/goal <目标> | status | pause | resume | clear')

    // Over-limit objective fails cleanly without invoking an LLM prompt.
    const tooLong = driver.send(`/goal ${'x'.repeat(4001)}`)
    expect(Request.parse(tooLong.wire)).toMatchObject({ method: 'authenticate' })
    driver.apply({ dir: 'out', at: 5, frame: tooLong.logged, ref: 'g-long' })
    receive(driver, { id: Request.parse(tooLong.logged).id, result: {} }, 6)
    expect(items(driver, 'turn').at(-1)).toMatchObject({ state: 'failed', error: expect.stringContaining('4000') })

    // Start /goal, then interrupt while judge is in flight -> cancels judge fork, deletes fork, and pauses goal.
    const start = driver.send('/goal 迁移数据库脚本')
    driver.apply({ dir: 'out', at: 7, frame: start.logged, ref: 'g1' })
    update(driver, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Step 1 done.' } })
    receive(driver, { id: Request.parse(start.logged).id, result: { stopReason: 'end_turn' } }, 8)
    const [fork] = due(driver)
    receive(driver, { id: fork!.id, result: { sessionId: 'ses_judge_int', configOptions: config(undefined, 'antumi-goal-review') } }, 9)
    const [judge] = due(driver)
    expect(judge).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_judge_int' } })

    const cancelFrames = driver.interrupt()
    cancelFrames.forEach((frame) => driver.apply({ dir: 'out', at: 10, frame }))
    expect(cancelFrames).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'ses_judge_int' } })
    receive(driver, {
      method: 'session/update',
      params: {
        sessionId: 'ses_judge_int',
        update: { sessionUpdate: 'usage_update', used: 90, size: 200000, cost: { amount: 0.05, currency: 'USD' } }
      }
    }, 10)
    receive(driver, { id: judge!.id, result: { stopReason: 'cancelled', usage: { inputTokens: 80, outputTokens: 10 } } }, 10)
    const [delInterrupted] = due(driver)
    expect(delInterrupted).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_judge_int' } })
    receive(driver, { id: delInterrupted!.id, result: {} }, 11)
    expect(items(driver, 'turn').at(-1)).toMatchObject({
      state: 'interrupted',
      usage: { input: 80, output: 10 },
      metering: { reportedCostUsd: 0.05 }
    })

    // Resume the paused goal -> continues and completes when judge says done.
    const resume = driver.send('/goal resume')
    expect(z.object({ params: z.object({ prompt: z.array(z.object({ text: z.string() })) }) }).parse(resume.wire).params.prompt[0]?.text).toContain('The user resumed the goal.')
    driver.apply({ dir: 'out', at: 12, frame: resume.logged, ref: 'g-resume' })
    update(driver, { sessionUpdate: 'tool_call', toolCallId: 'call_mig', name: 'shell', title: 'migrate', kind: 'execute', status: 'completed', rawInput: { command: 'pnpm migrate' } })
    update(driver, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Migration verified.' } })
    receive(driver, { id: Request.parse(resume.logged).id, result: { stopReason: 'end_turn' } }, 13)
    const [forkResume] = due(driver)
    receive(driver, { id: forkResume!.id, result: { sessionId: 'ses_judge_done', configOptions: config(undefined, 'antumi-goal-review') } }, 14)
    const [judgeResume] = due(driver)
    receive(driver, {
      method: 'session/update',
      params: {
        sessionId: 'ses_judge_done',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"迁移完成"}' } }
      }
    }, 15)
    receive(driver, { id: judgeResume!.id, result: { stopReason: 'end_turn' } }, 16)
    const [delResume] = due(driver)
    receive(driver, { id: delResume!.id, result: {} }, 17)
    expect(items(driver, 'turn').at(-1)).toMatchObject({ state: 'completed' })

    // Clear completed goal, and ensure /compact still passes straight through untouched.
    const clear = driver.send('/goal clear')
    driver.apply({ dir: 'out', at: 18, frame: clear.logged, ref: 'g-clear' })
    receive(driver, { id: Request.parse(clear.logged).id, result: {} }, 19)
    expect(items(driver, 'assistant').at(-1)?.text).toContain('已清除目标：迁移数据库脚本')

    const compact = driver.send('/compact')
    expect(Request.parse(compact.wire)).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_1', prompt: [{ type: 'text', text: '/compact' }] } })

    const replayed = new OpenCodeAcp('stage', OPTIONS)
    for (const record of records) replayed.apply(record)
    expect(replayed.due()).toEqual([])
    expect(items(replayed, 'turn')).toEqual(items(driver, 'turn'))
  })

  it('excludes local /goal control commands from rewind placement, ignores legacy pre-fix logs, and merges judge USD cost', () => {
    const driver = opened()

    // Pre-fix legacy log entry (no antumi/opencodeGoal metadata) does NOT activate goal or fork.
    const legacyPrompt = { jsonrpc: '2.0', id: 'opencode-prompt-1', method: 'session/prompt', params: { sessionId: 'ses_1', prompt: [{ type: 'text', text: '/goal legacy' }] } }
    driver.apply({ dir: 'out', at: 1, frame: legacyPrompt, ref: 'legacy-ref' })
    receive(driver, { id: 'opencode-prompt-1', result: { stopReason: 'end_turn' } }, 2)
    expect(driver.activity()).toBe('idle')
    expect(driver.due()).toEqual([])

    // Local /goal status command leaves rewindTarget null so a subsequent prompt never maps /goal to its provider message.
    const status = driver.send('/goal')
    driver.apply({ dir: 'out', at: 3, frame: status.logged, ref: 'status-ref' })
    receive(driver, { id: Request.parse(status.logged).id, result: {} }, 4)
    expect(driver.rewindTarget('status-ref')).toBeNull()

    const normal = driver.send('fix bug')
    driver.apply({ dir: 'out', at: 5, frame: normal.logged, ref: 'normal-ref' })
    update(driver, { sessionUpdate: 'agent_message_chunk', messageId: 'msg_04', content: { type: 'text', text: 'fixed' } })
    receive(driver, { id: Request.parse(normal.logged).id, result: { stopReason: 'end_turn' } }, 6)
    expect(driver.rewindTarget('normal-ref')).toEqual({ text: 'fix bug', after: null, reply: 'msg_04' })

    // Main turn + judge fork USD costs combine cleanly when not on a third-party provider.
    const start = driver.send('/goal verify cost')
    driver.apply({ dir: 'out', at: 7, frame: start.logged, ref: 'cost-ref' })
    update(driver, { sessionUpdate: 'usage_update', used: 500, size: 200000, cost: { amount: 0.2, currency: 'USD' } })
    receive(driver, { id: Request.parse(start.logged).id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } }, 8)
    const [fork] = due(driver)
    receive(driver, { id: fork!.id, result: { sessionId: 'ses_cost_fork', configOptions: config(undefined, 'antumi-goal-review') } }, 9)
    const [judge] = due(driver)
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_cost_fork', update: { sessionUpdate: 'usage_update', used: 600, size: 200000, cost: { amount: 0.3, currency: 'USD' } } } }, 10)
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_cost_fork', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"ok"}' } } } }, 10)
    receive(driver, { id: judge!.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } }, 11)
    const [del] = due(driver)
    // Transient delete failure retries once, then cleans up.
    receive(driver, { id: del!.id, error: { code: -32000, message: 'database is locked' } }, 12)
    const [delRetry] = due(driver)
    expect(delRetry).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_cost_fork' } })
    receive(driver, { id: delRetry!.id, result: {} }, 13)
    expect(driver.due()).toEqual([])
    expect(items(driver, 'turn').at(-1)).toMatchObject({
      state: 'completed',
      usage: { input: 150, output: 30 },
      metering: { reportedCostUsd: 0.5 }
    })
  })

  it('refuses unconfigured review forks, settles mid-fork /goal clear steers, accepts round-boundary steers, and deletes late forks', () => {
    const driver = opened(OPTIONS, { ...INITIALIZED, _meta: { steering: { supported: true } } })

    // 1. Fork config rejection pauses goal and deletes fork without invoking judge prompt.
    const start1 = driver.send('/goal check config')
    driver.apply({ dir: 'out', at: 1, frame: start1.logged, ref: 'g-cfg' })
    receive(driver, { id: Request.parse(start1.logged).id, result: { stopReason: 'end_turn' } }, 2)
    const [fork1] = due(driver)
    receive(driver, { id: fork1!.id, result: { sessionId: 'ses_bad_cfg', configOptions: config('anthropic/claude-sonnet-5-5', 'build') } }, 3)
    const [modeCfg] = due(driver)
    expect(modeCfg).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_bad_cfg', configId: 'mode', value: 'antumi-goal-review' } })
    receive(driver, { id: modeCfg!.id, error: { code: -32602, message: 'mode rejected' } }, 4)
    const [delBadCfg] = due(driver)
    expect(delBadCfg).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_bad_cfg' } })
    receive(driver, { id: delBadCfg!.id, result: {} }, 5)
    expect(driver.activity()).toBe('idle')
    expect(items(driver, 'notice').at(-1)?.text).toContain('无法配置审查分支')

    // 2. Interrupt while session/fork is in flight deletes the late-arriving fork session.
    const resume1 = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 6, frame: resume1.logged, ref: 'g-res1' })
    receive(driver, { id: Request.parse(resume1.logged).id, result: { stopReason: 'end_turn' } }, 7)
    const [fork2] = due(driver)
    driver.interrupt().forEach((frame) => driver.apply({ dir: 'out', at: 8, frame }))
    expect(driver.activity()).toBe('idle')
    receive(driver, { id: fork2!.id, result: { sessionId: 'ses_late_int', configOptions: config(undefined, 'antumi-goal-review') } }, 9)
    const [delLateInt] = due(driver)
    expect(delLateInt).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_late_int' } })
    receive(driver, { id: delLateInt!.id, result: {} }, 10)

    // 3. Steer /goal clear while session/fork is in flight settles turn to idle and deletes late fork.
    const resume2 = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 11, frame: resume2.logged, ref: 'g-res2' })
    receive(driver, { id: Request.parse(resume2.logged).id, result: { stopReason: 'end_turn' } }, 12)
    const [fork3] = due(driver)
    const clearSteer = driver.steer('/goal clear')
    expect(Request.parse(clearSteer.wire)).toMatchObject({ method: 'authenticate' })
    driver.apply({ dir: 'out', at: 13, frame: clearSteer.logged, ref: 'steer-clear' })
    receive(driver, { id: Request.parse(clearSteer.logged).id, result: {} }, 14)
    expect(driver.activity()).toBe('idle')
    expect(driver.rewindTarget('steer-clear')).toBeNull()
    receive(driver, { id: fork3!.id, result: { sessionId: 'ses_late_clear', configOptions: config(undefined, 'antumi-goal-review') } }, 15)
    const [delLateClear] = due(driver)
    expect(delLateClear).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_late_clear' } })
    receive(driver, { id: delLateClear!.id, result: {} }, 16)

    // 4. Normal user steer during review round boundary cancels review fork and continues on main session.
    const start2 = driver.send('/goal add feature')
    driver.apply({ dir: 'out', at: 17, frame: start2.logged, ref: 'g-steer' })
    receive(driver, { id: Request.parse(start2.logged).id, result: { stopReason: 'end_turn' } }, 18)
    const [fork4] = due(driver)
    receive(driver, { id: fork4!.id, result: { sessionId: 'ses_steer_fork', configOptions: config(undefined, 'antumi-goal-review') } }, 19)
    const userSteer = driver.steer('不要修改 README.md')
    driver.apply({ dir: 'out', at: 20, frame: userSteer.logged, ref: 'u-steer' })
    receive(driver, { id: Request.parse(userSteer.logged).id, result: {} }, 21)
    const roundFrames = due(driver)
    expect(roundFrames).toContainEqual(expect.objectContaining({ method: 'session/delete', params: { sessionId: 'ses_steer_fork' } }))
    const cont = roundFrames.find((frame) => frame.method === 'session/prompt')
    expect(cont).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_1' } })
    expect(z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(cont!.params).prompt[0]?.text).toMatch(/\n\n不要修改 README\.md$/)
  })

  it('requires explicit fork config confirmation, isolates foreign cancels, binds late steers & judge usage to their turn, and deletes malformed orphan forks', () => {
    const providerModels = [
      { id: 'vendor/a', label: 'Vendor A', description: null, efforts: [], isDefault: true },
      { id: 'vendor/b', label: 'Vendor B', description: null, efforts: [], isDefault: false }
    ]
    const makeCfg = (model: string, mode: string) => [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'build' }, { value: 'antumi-readonly', name: 'antumi-readonly' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] },
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'vendor/a', name: 'Vendor A' }, { value: 'vendor/b', name: 'Vendor B' }] }
    ]
    const driver = new OpenCodeAcp('stage', { ...OPTIONS, providerModels })
    due(driver)
    receive(driver, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(driver)
    receive(driver, { id: 'opencode-auth', result: {} })
    due(driver)
    receive(driver, { id: 'opencode-session', result: { sessionId: 'ses_1', configOptions: makeCfg('vendor/a', 'build') } })

    // 1a. session/set_config_option returning {} (missing configOptions confirmation) deletes fork and pauses goal without judging.
    const s1 = driver.send('/goal verify strict fork config')
    driver.apply({ dir: 'out', at: 1, frame: s1.logged, ref: 't-cfg1' })
    receive(driver, { id: Request.parse(s1.logged).id, result: { stopReason: 'end_turn' } }, 2)
    const [forkA] = due(driver)
    receive(driver, { id: forkA!.id, result: { sessionId: 'ses_empty_cfg', configOptions: makeCfg('vendor/a', 'build') } }, 3)
    const [setModeA] = due(driver)
    expect(setModeA).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_empty_cfg', configId: 'mode', value: 'antumi-goal-review' } })
    receive(driver, { id: setModeA!.id, result: {} }, 4)
    const afterEmptyCfg = due(driver)
    expect(afterEmptyCfg).toEqual([expect.objectContaining({ method: 'session/delete', params: { sessionId: 'ses_empty_cfg' } })])
    receive(driver, { id: afterEmptyCfg[0]!.id, result: {} }, 5)
    expect(driver.activity()).toBe('idle')

    // 1b. Multi-step fork config where mode confirmation silently reverts model back to vendor/b deletes fork and pauses goal.
    const s2 = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 6, frame: s2.logged, ref: 't-cfg2' })
    receive(driver, { id: Request.parse(s2.logged).id, result: { stopReason: 'end_turn' } }, 7)
    const [forkB] = due(driver)
    receive(driver, { id: forkB!.id, result: { sessionId: 'ses_revert_cfg', configOptions: makeCfg('vendor/b', 'build') } }, 8)
    const [setModelB] = due(driver)
    expect(setModelB).toMatchObject({ method: 'session/set_config_option', params: { configId: 'model', value: 'vendor/a' } })
    receive(driver, { id: setModelB!.id, result: { configOptions: makeCfg('vendor/a', 'build') } }, 9)
    const [setModeB] = due(driver)
    expect(setModeB).toMatchObject({ method: 'session/set_config_option', params: { configId: 'mode', value: 'antumi-goal-review' } })
    receive(driver, { id: setModeB!.id, result: { configOptions: makeCfg('vendor/b', 'antumi-goal-review') } }, 10)
    const afterRevertCfg = due(driver)
    expect(afterRevertCfg).toEqual([expect.objectContaining({ method: 'session/delete', params: { sessionId: 'ses_revert_cfg' } })])
    receive(driver, { id: afterRevertCfg[0]!.id, result: {} }, 11)
    expect(driver.activity()).toBe('idle')

    // 2. Orphan fork returning malformed configOptions ({ sessionId: 'orphan', configOptions: {} }) is still deleted.
    const s3 = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 12, frame: s3.logged, ref: 't-orphan' })
    receive(driver, { id: Request.parse(s3.logged).id, result: { stopReason: 'end_turn' } }, 13)
    const [forkOrphan] = due(driver)
    driver.interrupt().forEach((frame) => driver.apply({ dir: 'out', at: 14, frame }))
    receive(driver, { id: forkOrphan!.id, result: { sessionId: 'ses_malformed_orphan', configOptions: {} } }, 15)
    const [delOrphan] = due(driver)
    expect(delOrphan).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_malformed_orphan' } })
    receive(driver, { id: delOrphan!.id, result: {} }, 16)

    // 3. Steer while judge is in-flight cancels ONLY the fork (not marking main turn interrupted or repeating cancel),
    // and late abandoned judge tokens/cost arriving during a later unrelated message stay on the goal turn!
    const s4 = driver.send('/goal build auth')
    driver.apply({ dir: 'out', at: 17, frame: s4.logged, ref: 't-goal-live' })
    receive(driver, { id: Request.parse(s4.logged).id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } }, 18)
    const [forkLive] = due(driver)
    receive(driver, { id: forkLive!.id, result: { sessionId: 'ses_judge_abandoned', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 19)
    const [judgeAbandoned] = due(driver)
    expect(judgeAbandoned).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_judge_abandoned' } })

    // Steer while judgeAbandoned is in flight!
    const midJudgeSteer = driver.steer('补充边界校验')
    driver.apply({ dir: 'out', at: 20, frame: midJudgeSteer.logged, ref: 'mid-judge-steer' })
    receive(driver, { id: Request.parse(midJudgeSteer.logged).id, result: {} }, 21)

    const steerFrames = driver.due()
    for (const f of steerFrames) driver.apply({ dir: 'out', at: 22, frame: f })
    expect(steerFrames).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'ses_judge_abandoned' } })
    const delAbandonedEarly = steerFrames.map((f) => Request.safeParse(f)).find((r) => r.success && r.data.method === 'session/delete')?.data
    expect(delAbandonedEarly).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_judge_abandoned' } })
    receive(driver, { id: delAbandonedEarly!.id, result: {} }, 22)
    const contPrompt = steerFrames.map((f) => Request.safeParse(f)).find((r) => r.success && r.data.method === 'session/prompt')?.data
    expect(contPrompt).toBeDefined()
    // Cancel notification was consumed once and does NOT reappear on subsequent due() calls.
    expect(driver.due()).toEqual([])

    // Main session finishes Round 2, new judge says "done" BEFORE judgeAbandoned's cancel response arrives!
    receive(driver, { id: contPrompt!.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } }, 23)
    const [forkDone] = due(driver)
    receive(driver, { id: forkDone!.id, result: { sessionId: 'ses_judge_done2', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 24)
    const [judgeDone2] = due(driver)
    receive(driver, {
      method: 'session/update',
      params: { sessionId: 'ses_judge_done2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"完成"}' } } }
    }, 25)
    // Also send a late steer whose authenticate response will arrive AFTER judgeDone2 finishes the turn!
    const lateSteer = driver.steer('迟到的补充')
    driver.apply({ dir: 'out', at: 26, frame: lateSteer.logged, ref: 'late-steer-ref' })
    receive(driver, { id: judgeDone2!.id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 5 } } }, 27)
    const [delDone2] = due(driver)
    receive(driver, { id: delDone2!.id, result: {} }, 28)

    // Main goal turn completed cleanly (NOT marked interrupted by ses_judge_abandoned's foreign cancel!).
    expect(driver.activity()).toBe('idle')
    expect(driver.items.get('turn:t-goal-live')).toMatchObject({ state: 'completed', usage: { input: 180, output: 35 } })

    // Late steer authenticate response arrives now while driver is idle -> queued for next turn, NO detached prompt emitted!
    receive(driver, { id: Request.parse(lateSteer.logged).id, result: {} }, 29)
    expect(driver.due()).toEqual([])
    expect(driver.queuedToSend()).toMatchObject({ text: '迟到的补充', ref: 'late-steer-ref' })
    driver.apply({ dir: 'queue', at: 29, ref: 'late-steer-ref', text: null })

    // Clear goal, then send unrelated normal message (9 in / 2 out) while judgeAbandoned (60 in / 5 out) arrives late!
    const clearCmd = driver.send('/goal clear')
    driver.apply({ dir: 'out', at: 30, frame: clearCmd.logged, ref: 'clear-after' })
    receive(driver, { id: Request.parse(clearCmd.logged).id, result: {} }, 31)
    expect(items(driver, 'assistant').at(-1)?.text).toContain('已清除目标')

    const unrelated = driver.send('普通无关问题')
    driver.apply({ dir: 'out', at: 32, frame: unrelated.logged, ref: 'unrelated-turn' })
    receive(driver, { id: judgeAbandoned!.id, result: { stopReason: 'cancelled', usage: { inputTokens: 60, outputTokens: 5 } } }, 33)
    expect(driver.due()).toEqual([])
    receive(driver, { id: Request.parse(unrelated.logged).id, result: { stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 2 } } }, 35)

    // Unrelated turn has ONLY 9/2, while original goal turn absorbed the 60/5 from its abandoned judge (180+60=240, 35+5=40)!
    expect(driver.items.get('turn:unrelated-turn')).toMatchObject({ state: 'completed', usage: { input: 9, output: 2 } })
    expect(driver.items.get('turn:t-goal-live')).toMatchObject({ state: 'completed', usage: { input: 240, output: 40 } })

    // 4. Image steer during review round boundary hands off through ChatQueue without base64 in due(), and continues goal on send().
    const s5 = driver.send('/goal 视觉改版')
    driver.apply({ dir: 'out', at: 36, frame: s5.logged, ref: 't-img-goal' })
    receive(driver, { id: Request.parse(s5.logged).id, result: { stopReason: 'end_turn' } }, 37)
    const [forkImg] = due(driver)
    receive(driver, { id: forkImg!.id, result: { sessionId: 'ses_img_fork', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 38)
    const fakeImg = { id: 'att_1', width: 10, height: 10, mime: 'image/png' as const, path: '/tmp/att_1.png', read: () => Buffer.from('png-bytes') }
    const imgSteer = driver.steer('参考这张截图', [fakeImg])
    driver.apply({ dir: 'out', at: 39, frame: imgSteer.logged, ref: 'img-steer-ref', images: [{ id: 'att_1', width: 10, height: 10 }] })
    receive(driver, { id: Request.parse(imgSteer.logged).id, result: {} }, 40)
    const [delImgFork] = due(driver)
    expect(delImgFork).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_img_fork' } })
    receive(driver, { id: delImgFork!.id, result: {} }, 41)
    expect(driver.activity()).toBe('idle')
    expect(driver.queuedToSend()).toMatchObject({ text: '参考这张截图', ref: 'img-steer-ref', images: [{ id: 'att_1', width: 10, height: 10 }] })
    const sentQueued = driver.send('参考这张截图', [fakeImg])
    expect(JSON.stringify(sentQueued.logged)).not.toContain(Buffer.from('png-bytes').toString('base64'))
    expect(JSON.stringify(sentQueued.wire)).toContain('Address the user message below while continuing toward the goal.')
  })

  it('rejects plan-only or model-unconfirmed forks, preserves same-batch steers, enforces maxRounds on text & image steers, attributes late USD cost, and keeps /compact verbatim during active /goal', () => {
    const driver = opened(OPTIONS, { ...INITIALIZED, _meta: { steering: { supported: true } } })

    // 1. Fork offering only 'plan' (without strictly read-only 'antumi-readonly') is rejected and deleted immediately.
    const gPlan = driver.send('/goal test strict readonly')
    driver.apply({ dir: 'out', at: 1, frame: gPlan.logged, ref: 'r-plan' })
    receive(driver, { id: Request.parse(gPlan.logged).id, result: { stopReason: 'end_turn' } }, 2)
    const [fPlan] = due(driver)
    receive(driver, {
      id: fPlan!.id,
      result: {
        sessionId: 'ses_plan_only',
        configOptions: [
          { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'antumi-readonly', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }, { value: 'antumi-readonly', name: 'antumi-readonly' }] },
          { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'anthropic/claude-sonnet-5-5', options: [{ value: 'anthropic/claude-sonnet-5-5', name: 'Sonnet' }] }
        ]
      }
    }, 3)
    const [delPlan] = due(driver)
    expect(delPlan).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_plan_only' } })
    receive(driver, { id: delPlan!.id, result: {} }, 4)
    expect(driver.activity()).toBe('idle')

    // 2. Same-batch confirmation of two text round-steers keeps the first in continue and queues the second without overwriting.
    const gBatch = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 5, frame: gBatch.logged, ref: 'r-batch' })
    update(driver, { sessionUpdate: 'usage_update', used: 100, size: 200000, cost: { amount: 0.1, currency: 'USD' } })
    receive(driver, { id: Request.parse(gBatch.logged).id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } } }, 6)
    const [fBatch] = due(driver)
    receive(driver, { id: fBatch!.id, result: { sessionId: 'ses_batch_judge', configOptions: config(undefined, 'antumi-goal-review') } }, 7)
    const [jBatch] = due(driver)

    const st1 = driver.steer('第一条插话')
    driver.apply({ dir: 'out', at: 8, frame: st1.logged, ref: 'st-1' })
    const st2 = driver.steer('第二条插话')
    driver.apply({ dir: 'out', at: 8, frame: st2.logged, ref: 'st-2' })
    // Both authenticate confirmations arrive in the SAME batch before due() is pumped!
    receive(driver, { id: Request.parse(st1.logged).id, result: {} }, 9)
    receive(driver, { id: Request.parse(st2.logged).id, result: {} }, 9)

    const batchOut = due(driver)
    const batchPrompt = batchOut.find((f) => f.method === 'session/prompt')
    expect(z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(batchPrompt!.params).prompt[0]?.text).toContain('第一条插话')
    const delBatchJudge = batchOut.find((f) => f.method === 'session/delete')
    expect(delBatchJudge).toMatchObject({ params: { sessionId: 'ses_batch_judge' } })
    receive(driver, { id: delBatchJudge!.id, result: {} }, 10)

    // Round-boundary /compact steer sends '/compact' starting at byte 0 (NOT wrapped in continuation text!).
    receive(driver, { id: batchPrompt!.id, result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } } }, 11)
    const [fCompact] = due(driver)
    receive(driver, { id: fCompact!.id, result: { sessionId: 'ses_compact_fork', configOptions: config(undefined, 'antumi-goal-review') } }, 12)
    const compactSteer = driver.steer('/compact')
    driver.apply({ dir: 'out', at: 13, frame: compactSteer.logged, ref: 'st-compact' })
    receive(driver, { id: Request.parse(compactSteer.logged).id, result: {} }, 14)
    const compactFrames = due(driver)
    const delCompactFork = compactFrames.find((f) => f.method === 'session/delete')
    receive(driver, { id: delCompactFork!.id, result: {} }, 15)
    const compactPrompt = compactFrames.find((f) => f.method === 'session/prompt')
    expect(compactPrompt).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_1', prompt: [{ type: 'text', text: '/compact' }] } })

    // Strict image steer during review boundary is cleanly refused without queueing.
    receive(driver, { id: compactPrompt!.id, result: { stopReason: 'end_turn' } }, 16)
    const [fStrict] = due(driver)
    receive(driver, { id: fStrict!.id, result: { sessionId: 'ses_strict_img', configOptions: config(undefined, 'antumi-goal-review') } }, 17)
    const fakeImg = { id: 'att_s', width: 8, height: 8, mime: 'image/png' as const, path: '/tmp/s.png', read: () => Buffer.from('img') }
    const strictImg = driver.steer('严格带图插话', [fakeImg])
    driver.apply({ dir: 'out', at: 18, frame: strictImg.logged, ref: 'strict-img-ref', images: [{ id: 'att_s', width: 8, height: 8 }], strict: true })
    receive(driver, { id: Request.parse(strictImg.logged).id, result: {} }, 19)
    const [delStrictFork] = due(driver)
    receive(driver, { id: delStrictFork!.id, result: {} }, 20)
    expect(items(driver, 'notice').some((n) => n.id === 'steer-refused:strict-img-ref')).toBe(true)

    // Second same-batch steer ('第二条插话') was preserved in queue! Dequeue it and check late usage_update ($0.25) on r-batch!
    expect(driver.queuedToSend()).toMatchObject({ text: '第二条插话', ref: 'st-2' })
    driver.apply({ dir: 'queue', at: 21, ref: 'st-2', text: null })

    // Idle /compact while goal is still active also sends '/compact' verbatim at byte 0!
    const idleCompact = driver.send('/compact')
    expect(Request.parse(idleCompact.wire)).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_1', prompt: [{ type: 'text', text: '/compact' }] } })

    // Clear goal, run unrelated turn ($0.02, 5/1), while jBatch arrives late with usage_update ($0.25) + 40/8 tokens!
    const clr = driver.send('/goal clear')
    driver.apply({ dir: 'out', at: 22, frame: clr.logged, ref: 'clr-batch' })
    receive(driver, { id: Request.parse(clr.logged).id, result: {} }, 23)

    const unrel = driver.send('无关消息')
    driver.apply({ dir: 'out', at: 24, frame: unrel.logged, ref: 'unrel-cost' })
    receive(driver, {
      method: 'session/update',
      params: { sessionId: 'ses_batch_judge', update: { sessionUpdate: 'usage_update', used: 200, size: 200000, cost: { amount: 0.25, currency: 'USD' } } }
    }, 25)
    receive(driver, { id: jBatch!.id, result: { stopReason: 'cancelled', usage: { inputTokens: 40, outputTokens: 8 } } }, 25)
    update(driver, { sessionUpdate: 'usage_update', used: 300, size: 200000, cost: { amount: 0.12, currency: 'USD' } })
    receive(driver, { id: Request.parse(unrel.logged).id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } } }, 26)

    expect(driver.items.get('turn:unrel-cost')).toMatchObject({ usage: { input: 5, output: 1 }, metering: { reportedCostUsd: 0.02 } })
    expect(driver.items.get('turn:r-batch')).toMatchObject({ usage: { input: 75, output: 18 }, metering: { reportedCostUsd: 0.35 } })

    // 3. Max-rounds (rounds === maxRounds) boundary pauses goal on image steer and sends queued user message as plain prompt (not Round 51).
    driver.apply({
      dir: 'driver',
      at: 27,
      state: { id: 'goal:max', objective: '触顶测试', status: 'paused', rounds: 0, maxRounds: 1, stalls: 0 }
    })
    const gMax = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 28, frame: gMax.logged, ref: 'r-max' })
    receive(driver, { id: Request.parse(gMax.logged).id, result: { stopReason: 'end_turn' } }, 29)
    const [fMax] = due(driver)
    receive(driver, { id: fMax!.id, result: { sessionId: 'ses_max_fork', configOptions: config(undefined, 'antumi-goal-review') } }, 30)
    const maxImgSteer = driver.steer('第 1 轮上限后的带图消息', [fakeImg])
    driver.apply({ dir: 'out', at: 31, frame: maxImgSteer.logged, ref: 'max-img-ref', images: [{ id: 'att_s', width: 8, height: 8 }] })
    receive(driver, { id: Request.parse(maxImgSteer.logged).id, result: {} }, 32)
    const [delMaxFork] = due(driver)
    receive(driver, { id: delMaxFork!.id, result: {} }, 33)
    expect(driver.activity()).toBe('idle')
    expect(driver.queuedToSend()).toMatchObject({ text: '第 1 轮上限后的带图消息', ref: 'max-img-ref' })
    const plainAfterMax = driver.send('第 1 轮上限后的带图消息', [fakeImg])
    expect(JSON.stringify(plainAfterMax.wire)).not.toContain('Continue working toward the active goal.')
    expect(Request.parse(plainAfterMax.wire)).toMatchObject({
      method: 'session/prompt',
      params: {
        sessionId: 'ses_1',
        prompt: [
          { type: 'text', text: expect.stringMatching(/第 1 轮上限后的带图消息$/) },
          { type: 'image', mimeType: 'image/png', data: Buffer.from('img').toString('base64') }
        ]
      }
    })
  })

  it('guards providerModels allowlist & fork config drift, preserves text+image batch steers, replays maxRounds send() deterministically, credits unresponded & incremental usage_update costs, and preserves stalls across /compact', () => {
    const providerModels = [{ id: 'vendor/a', label: 'Vendor A', description: null, efforts: [], isDefault: true }]
    const makeBothModels = (model: string, mode: string) => [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'build' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] },
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'vendor/a', name: 'A' }, { value: 'vendor/b', name: 'B' }] }
    ]
    const pDriver = new OpenCodeAcp('stage', { ...OPTIONS, providerModels })
    due(pDriver)
    receive(pDriver, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(pDriver)
    receive(pDriver, { id: 'opencode-auth', result: {} })
    due(pDriver)
    // 1a. Already on disallowed 'vendor/b' BEFORE send('/goal ...'): blocked upfront via authenticate without calling vendor/b!
    receive(pDriver, { id: 'opencode-session', result: { sessionId: 'ses_p', configOptions: makeBothModels('vendor/b', 'build') } })
    const psBlocked = pDriver.send('/goal disallowed model upfront test')
    expect(Request.parse(psBlocked.wire)).toMatchObject({ method: 'authenticate' })
    pDriver.apply({ dir: 'out', at: 1, frame: psBlocked.logged, ref: 'p-0' })
    receive(pDriver, { id: Request.parse(psBlocked.wire).id, result: {} }, 2)
    expect(items(pDriver, 'turn').at(-1)).toMatchObject({ state: 'failed' })
    expect(Reflect.get(pDriver, 'goal')).toMatchObject({ status: 'paused' })

    // 1b. Starts on allowed 'vendor/a', then mid-turn switches to disallowed 'vendor/b': review fork is rejected & deleted!
    receive(pDriver, { method: 'session/update', params: { sessionId: 'ses_p', update: { sessionUpdate: 'config_option_update', configOptions: makeBothModels('vendor/a', 'build') } } }, 2)
    const ps1 = pDriver.send('/goal disallowed model test')
    pDriver.apply({ dir: 'out', at: 3, frame: ps1.logged, ref: 'p-1' })
    receive(pDriver, { method: 'session/update', params: { sessionId: 'ses_p', update: { sessionUpdate: 'config_option_update', configOptions: makeBothModels('vendor/b', 'build') } } }, 3)
    receive(pDriver, { id: Request.parse(ps1.logged).id, result: { stopReason: 'end_turn' } }, 4)
    const [pFork1] = due(pDriver)
    receive(pDriver, { id: pFork1!.id, result: { sessionId: 'ses_disallowed', configOptions: makeBothModels('vendor/b', 'antumi-goal-review') } }, 4)
    const [pDel1] = due(pDriver)
    expect(pDel1).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_disallowed' } })
    receive(pDriver, { id: pDel1!.id, result: {} }, 4)
    expect(pDriver.activity()).toBe('idle')

    // Fork session/update drifting mode from antumi-readonly -> build before due() sends judge pauses & deletes fork!
    const records: Parameters<OpenCodeAcp['apply']>[0][] = []
    const base = new OpenCodeAcp('stage', OPTIONS)
    const rawApply = base.apply.bind(base)
    base.apply = (rec) => { records.push(rec); rawApply(rec) }
    const driver = opened(OPTIONS, { ...INITIALIZED, _meta: { steering: { supported: true } } }, base)

    const d1 = driver.send('/goal drift & batch & cost & stalls')
    driver.apply({ dir: 'out', at: 5, frame: d1.logged, ref: 'd-1' })
    receive(driver, { id: Request.parse(d1.logged).id, result: { stopReason: 'end_turn' } }, 6)
    const [fDrift] = due(driver)
    receive(driver, { id: fDrift!.id, result: { sessionId: 'ses_drift', configOptions: config(undefined, 'antumi-goal-review') } }, 7)
    // Before due() is called to emit judge, fork emits current_mode_update -> 'build'!
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_drift', update: { sessionUpdate: 'current_mode_update', currentModeId: 'build' } } }, 7)
    const afterDrift = due(driver)
    expect(afterDrift).toEqual([expect.objectContaining({ method: 'session/delete', params: { sessionId: 'ses_drift' } })])
    receive(driver, { id: afterDrift[0]!.id, result: {} }, 8)
    expect(driver.activity()).toBe('idle')

    // Same-batch text steer + image steer: text steer runs in continue, image steer queues without wiping continue!
    // Also test round-steer arriving while fork is still in-flight (Claude NB-5) & bare /goal status steer!
    const d2 = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 9, frame: d2.logged, ref: 'd-2' })
    receive(driver, { id: Request.parse(d2.logged).id, result: { stopReason: 'end_turn' } }, 10)
    const [fInFlight] = due(driver)
    // Explicit `/goal status` steer (not just bare `/goal`) also prints status locally without replacing objective!
    const statusSteer = driver.steer('/goal status')
    driver.apply({ dir: 'out', at: 11, frame: statusSteer.logged, ref: 'st-status' })
    receive(driver, { id: Request.parse(statusSteer.logged).id, result: {} }, 11)
    expect(items(driver, 'assistant').at(-1)?.text).toContain('当前目标（进行中）：drift & batch & cost & stalls')

    const textFirst = driver.steer('先发文本')
    driver.apply({ dir: 'out', at: 12, frame: textFirst.logged, ref: 'st-txt' })
    const fakeImg = { id: 'att_b', width: 4, height: 4, mime: 'image/png' as const, path: '/tmp/b.png', read: () => Buffer.from('b') }
    const imgSecond = driver.steer('同批后发图片', [fakeImg])
    driver.apply({ dir: 'out', at: 12, frame: imgSecond.logged, ref: 'st-img', images: [{ id: 'att_b', width: 4, height: 4 }] })
    receive(driver, { id: Request.parse(textFirst.logged).id, result: {} }, 13)
    receive(driver, { id: Request.parse(imgSecond.logged).id, result: {} }, 13)
    // Late fork response arrives after round-steer already staged continue -> orphan fork deleted, continue intact!
    receive(driver, { id: fInFlight!.id, result: { sessionId: 'ses_orphan_inflight', configOptions: config(undefined, 'antumi-goal-review') } }, 14)
    const batchFrames = due(driver)
    expect(batchFrames).toContainEqual(expect.objectContaining({ method: 'session/delete', params: { sessionId: 'ses_orphan_inflight' } }))
    const contText = batchFrames.find((f) => f.method === 'session/prompt')
    expect(z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(contText!.params).prompt[0]?.text).toContain('先发文本')
    receive(driver, { id: batchFrames.find((f) => f.method === 'session/delete')!.id, result: {} }, 15)
    expect(driver.queuedToSend()).toBeNull()

    // Cost delta without PromptResponse ($0.10) + trailing usage_update ($0.20) + stalls preservation across /compact!
    // Round finishes WITHOUT tools -> judge says "continue" ("need tests") -> stalls becomes 1!
    receive(driver, { id: contText!.id, result: { stopReason: 'end_turn' } }, 16)
    const [fStall1] = due(driver)
    receive(driver, { id: fStall1!.id, result: { sessionId: 'ses_stall_1', configOptions: config(undefined, 'antumi-goal-review') } }, 17)
    const [jStall1] = due(driver)
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_stall_1', update: { sessionUpdate: 'usage_update', used: 50, size: 200000, cost: { amount: 0.1, currency: 'USD' } } } }, 18)
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_stall_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"continue","reason":"need tests"}' } } } }, 18)
    receive(driver, { id: jStall1!.id, result: { stopReason: 'end_turn' } }, 19)
    // Trailing cumulative usage_update ($0.20) arrives AFTER jStall1 PromptResponse -> adds +$0.10 delta!
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_stall_1', update: { sessionUpdate: 'usage_update', used: 60, size: 200000, cost: { amount: 0.2, currency: 'USD' } } } }, 19)
    const stall1Frames = due(driver)
    receive(driver, { id: stall1Frames.find((f) => f.method === 'session/delete')!.id, result: {} }, 20)
    const contAfterStall1 = stall1Frames.find((f) => f.method === 'session/prompt')!
    receive(driver, { id: contAfterStall1.id, result: { stopReason: 'end_turn' } }, 21)

    // Steer /compact during review boundary, then judge repeats SAME "need tests" -> stalls stays 1 (NOT bumped to 2)!
    const [fBeforeCompact] = due(driver)
    receive(driver, { id: fBeforeCompact!.id, result: { sessionId: 'ses_unanswered_cost', configOptions: config(undefined, 'antumi-goal-review') } }, 22)
    due(driver) // emits judge on ses_unanswered_cost (which will send $0.10 usage_update and NEVER answer PromptResponse!)
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_unanswered_cost', update: { sessionUpdate: 'usage_update', used: 40, size: 200000, cost: { amount: 0.1, currency: 'USD' } } } }, 23)
    const cmpSteer = driver.steer('/compact')
    driver.apply({ dir: 'out', at: 24, frame: cmpSteer.logged, ref: 'cmp-st' })
    receive(driver, { id: Request.parse(cmpSteer.logged).id, result: {} }, 24)
    const cmpOut = due(driver)
    receive(driver, { id: cmpOut.find((f) => f.method === 'session/delete')!.id, result: {} }, 25)
    receive(driver, { id: cmpOut.find((f) => f.method === 'session/prompt')!.id, result: { stopReason: 'end_turn' } }, 26)
    const [fAfterCompact] = due(driver)
    receive(driver, { id: fAfterCompact!.id, result: { sessionId: 'ses_after_cmp', configOptions: config(undefined, 'antumi-goal-review') } }, 27)
    const [jAfterCompact] = due(driver)
    receive(driver, { method: 'session/update', params: { sessionId: 'ses_after_cmp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"continue","reason":"need tests"}' } } } }, 28)
    receive(driver, { id: jAfterCompact!.id, result: { stopReason: 'end_turn' } }, 29)
    // Verify stalls stayed 1 (if it had bumped to 2 and one more stall hit 3, it would pause early): check /goal status!
    const pauseSteer = driver.steer('/goal pause')
    driver.apply({ dir: 'out', at: 30, frame: pauseSteer.logged, ref: 'p-st' })
    receive(driver, { id: Request.parse(pauseSteer.logged).id, result: {} }, 30)
    const [delAfterCmp] = due(driver)
    receive(driver, { id: delAfterCmp!.id, result: {} }, 31)
    expect(driver.queuedToSend()).toMatchObject({ text: '同批后发图片', ref: 'st-img' })
    driver.apply({ dir: 'queue', at: 31, ref: 'st-img', text: null })
    expect(driver.items.get('turn:d-2')).toMatchObject({ state: 'completed', metering: { reportedCostUsd: 0.3 } })
    expect(z.object({ stalls: z.number() }).parse(driver.sessionState()).stalls).toBe(1)

    // Replayed ChatLog preserves max-rounds-plain _meta, promptError surfaces data.message, idle /goal status keeps active state,
    // config_option_update missing model/mode or fork tool_call aborts fork, and missing delete capability prevents orphan forks!
    const replayed = new OpenCodeAcp('stage', OPTIONS)
    for (const rec of records) replayed.apply(rec)
    expect(replayed.activity()).toBe('idle')
    expect(replayed.due()).toEqual([])
    expect(replayed.sessionState()).toEqual(driver.sessionState())

    // Idle `/goal status` and bare `/goal` while goal is active keep goal active without pausing!
    const resumeActive = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 32, frame: resumeActive.logged, ref: 'res-active' })
    // Simulate fork config_option_update omitting `model` -> aborts fork and pauses goal!
    receive(driver, { id: Request.parse(resumeActive.logged).id, result: { stopReason: 'end_turn' } }, 33)
    const [fMissingModel] = due(driver)
    receive(driver, { id: fMissingModel!.id, result: { sessionId: 'ses_missing_model', configOptions: config(undefined, 'antumi-goal-review') } }, 34)
    receive(driver, {
      method: 'session/update',
      params: {
        sessionId: 'ses_missing_model',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'antumi-goal-review', options: [{ value: 'antumi-goal-review', name: 'antumi-goal-review' }] }]
        }
      }
    }, 34)
    const [delMissingModel] = due(driver)
    expect(delMissingModel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_missing_model' } })
    // Simulate session/delete returning -32601 -> warns and marks forkDeleteBroken so subsequent rounds never leak forks!
    receive(driver, { id: delMissingModel!.id, error: { code: -32601, message: 'Method not found' } }, 35)
    expect(items(driver, 'notice').at(-1)?.text).toContain('未能清理审查分支会话')

    const resNoLeak = driver.send('/goal resume')
    driver.apply({ dir: 'out', at: 36, frame: resNoLeak.logged, ref: 'res-noleak' })
    receive(driver, { id: Request.parse(resNoLeak.logged).id, result: { stopReason: 'end_turn' } }, 37)
    expect(driver.due()).toEqual([])
    expect(items(driver, 'notice').at(-1)?.text).toContain('不支持清理审查分支会话')

    // OpenCode without sessionCapabilities.delete never creates review forks, and promptError surfaces data.message!
    const noDelDriver = opened(OPTIONS, {
      ...INITIALIZED,
      agentCapabilities: {
        ...INITIALIZED.agentCapabilities,
        sessionCapabilities: { additionalDirectories: {}, close: {}, fork: {}, list: {}, resume: {} }
      }
    })
    const ndStart = noDelDriver.send('/goal test no delete cap')
    noDelDriver.apply({ dir: 'out', at: 1, frame: ndStart.logged, ref: 'nd-1' })
    receive(noDelDriver, { id: Request.parse(ndStart.logged).id, result: { stopReason: 'end_turn' } }, 2)
    expect(noDelDriver.due()).toEqual([])
    expect(items(noDelDriver, 'notice').at(-1)?.text).toContain('不支持清理审查分支会话')

    const badSlash = noDelDriver.send('/nonexistent')
    noDelDriver.apply({ dir: 'out', at: 3, frame: badSlash.logged, ref: 'nd-bad' })
    receive(noDelDriver, {
      id: Request.parse(badSlash.logged).id,
      error: { code: -32603, message: 'Internal error', data: { message: 'Command "nonexistent" not found' } }
    }, 4)
    expect(items(noDelDriver, 'turn').at(-1)).toMatchObject({ state: 'failed', error: 'Command "nonexistent" not found' })

    // Verify true active + idle state preserves status on `/goal` / `/goal status`, and emits `max-rounds-plain` when rounds >= maxRounds!
    const activeIdle = opened()
    // Put activeIdle into active goal via start, then inspect true max-rounds-plain logged metadata via parseChatRecord:
    Reflect.set(activeIdle, 'goal', { id: 'goal:idle', objective: '活跃空闲测试', status: 'active', rounds: 0, maxRounds: 1, stalls: 0 })
    const stQuery1 = activeIdle.send('/goal')
    activeIdle.apply({ dir: 'out', at: 1, frame: stQuery1.logged, ref: 'sq-1' })
    receive(activeIdle, { id: Request.parse(stQuery1.logged).id, result: {} }, 2)
    const stQuery2 = activeIdle.send('/goal status')
    activeIdle.apply({ dir: 'out', at: 3, frame: stQuery2.logged, ref: 'sq-2' })
    receive(activeIdle, { id: Request.parse(stQuery2.logged).id, result: {} }, 4)
    // Goal remained active (not overwritten by 'status' and not paused by pendingControl settlement)!
    expect(items(activeIdle, 'assistant').at(-1)?.text).toContain('当前目标（进行中）：活跃空闲测试')

    Reflect.set(activeIdle, 'goal', { id: 'goal:idle', objective: '活跃空闲测试', status: 'active', rounds: 1, maxRounds: 1, stalls: 0 })
    const overMaxSend = activeIdle.send('触顶后的普通消息')
    const parsedLogged = parseChatRecord(JSON.stringify({ dir: 'out', at: 5, frame: overMaxSend.logged, ref: 'rep-max' }))
    expect(JSON.stringify(parsedLogged)).toContain('max-rounds-plain')
    activeIdle.apply({ dir: 'out', at: 5, frame: overMaxSend.logged, ref: 'rep-max' })
    receive(activeIdle, { id: Request.parse(overMaxSend.logged).id, result: { stopReason: 'end_turn' } }, 6)
    expect(activeIdle.due()).toEqual([])
    expect(activeIdle.sessionState()).toMatchObject({ status: 'paused', reason: '已达到最大轮数上限（1 轮）' })
  })

  it('isolates review permissions via session/new, serializes delete before retry, enforces pending-config & allowlist checks, defers mid-turn /goal start steers, and keeps active goal on status RPC error', () => {
    const providerModels = [
      { id: 'vendor/a', label: 'Vendor A', description: null, efforts: [], isDefault: true },
      { id: 'vendor/b', label: 'Vendor B', description: null, efforts: [], isDefault: false }
    ]
    const makeCfg = (model: string, mode: string) => [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'build' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] },
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'vendor/a', name: 'A' }, { value: 'vendor/b', name: 'B' }, { value: 'other/unauthorized', name: 'Unauthorized' }] }
    ]

    // 1. Loaded session replay history feeds <untrusted_conversation_evidence> into session/new review session,
    // and tool_call on review session aborts & deletes it immediately.
    const resumed = new OpenCodeAcp('stage', { ...OPTIONS, resume: 'ses_resumed', providerModels })
    due(resumed)
    receive(resumed, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(resumed)
    receive(resumed, { id: 'opencode-auth', result: {} })
    due(resumed)
    receive(resumed, { method: 'session/update', params: { sessionId: 'ses_resumed', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '先前需求' } } } })
    receive(resumed, { method: 'session/update', params: { sessionId: 'ses_resumed', update: { sessionUpdate: 'tool_call', toolCallId: 'hist_1', name: 'shell', title: 'pnpm lint', status: 'completed', rawOutput: '0 errors' } } })
    receive(resumed, { id: 'opencode-session', result: { configOptions: makeCfg('vendor/a', 'build') } })

    const startRes = resumed.send('/goal 完成改造')
    resumed.apply({ dir: 'out', at: 1, frame: startRes.logged, ref: 'r7-1' })
    receive(resumed, { id: Request.parse(startRes.logged).id, result: { stopReason: 'end_turn' } }, 2)
    const [revNew1] = due(resumed)
    // Review session uses session/new without additionalDirectories so no parent session permissions are inherited.
    expect(revNew1).toEqual({
      jsonrpc: '2.0',
      id: revNew1!.id,
      method: 'session/new',
      params: { cwd: '/work/repo', mcpServers: [] }
    })
    receive(resumed, { id: revNew1!.id, result: { sessionId: 'ses_rev_tc', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 3)
    const [judgeTc] = due(resumed)
    const judgeTcPrompt = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(judgeTc!.params).prompt[0]?.text ?? ''
    expect(judgeTcPrompt).toContain('先前需求')
    expect(judgeTcPrompt).toContain('0 errors')

    // Unexpected tool_call on review session immediately cancels + deletes review session and pauses goal.
    receive(resumed, {
      method: 'session/update',
      params: { sessionId: 'ses_rev_tc', update: { sessionUpdate: 'tool_call', toolCallId: 'rogue_1', name: 'shell', title: 'rm -rf' } }
    }, 4)
    const tcCleanup = resumed.due()
    for (const f of tcCleanup) resumed.apply({ dir: 'out', at: 4, frame: f })
    expect(tcCleanup).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'ses_rev_tc' } })
    const delTc = tcCleanup.map((f) => Request.safeParse(f)).find((r) => r.success && r.data.method === 'session/delete')?.data
    expect(delTc).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_rev_tc' } })
    receive(resumed, { id: delTc!.id, result: {} }, 5)
    receive(resumed, { id: judgeTc!.id, result: { stopReason: 'cancelled' } }, 5)
    expect(resumed.activity()).toBe('idle')
    expect(items(resumed, 'notice').at(-1)?.text).toContain('尝试调用工具已被拦截')

    // 2. Unparseable judge attempt 1 waits for session/delete confirmation BEFORE creating attempt 2:
    //    - when delete succeeds, attempt 2 opens;
    //    - when delete fails (-32601) or times out, NO second review session is ever opened!
    const retryOk = resumed.send('/goal resume')
    resumed.apply({ dir: 'out', at: 6, frame: retryOk.logged, ref: 'r7-retry-ok' })
    receive(resumed, { id: Request.parse(retryOk.logged).id, result: { stopReason: 'end_turn' } }, 7)
    const [revAttempt1] = due(resumed)
    receive(resumed, { id: revAttempt1!.id, result: { sessionId: 'ses_rev_a1', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 8)
    const [judgeA1] = due(resumed)
    receive(resumed, {
      method: 'session/update',
      params: { sessionId: 'ses_rev_a1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'not valid json at all' } } }
    }, 9)
    receive(resumed, { id: judgeA1!.id, result: { stopReason: 'end_turn' } }, 10)
    // ONLY session/delete is emitted first — attempt 2's session/new is held until delete completes!
    const onlyDelFirst = due(resumed)
    expect(onlyDelFirst.map((f) => f.method)).toEqual(['session/delete'])
    expect(onlyDelFirst[0]).toMatchObject({ params: { sessionId: 'ses_rev_a1' } })
    receive(resumed, { id: onlyDelFirst[0]!.id, result: {} }, 11)
    // Now that session/delete succeeded, attempt 2's session/new is emitted!
    const [revAttempt2] = due(resumed)
    expect(revAttempt2).toMatchObject({ method: 'session/new', params: { cwd: '/work/repo', mcpServers: [] } })
    receive(resumed, { id: revAttempt2!.id, result: { sessionId: 'ses_rev_a2', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 12)
    const [judgeA2] = due(resumed)
    receive(resumed, {
      method: 'session/update',
      params: { sessionId: 'ses_rev_a2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"blocked","reason":"需用户确认"}' } } }
    }, 13)
    receive(resumed, { id: judgeA2!.id, result: { stopReason: 'end_turn' } }, 14)
    const [delA2] = due(resumed)
    receive(resumed, { id: delA2!.id, result: {} }, 15)

    // Now verify delete returning -32601 on attempt 1 aborts attempt 2 BEFORE creating any second session!
    const failDrv = new OpenCodeAcp('stage', { ...OPTIONS, providerModels })
    due(failDrv)
    receive(failDrv, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(failDrv)
    receive(failDrv, { id: 'opencode-auth', result: {} })
    due(failDrv)
    receive(failDrv, { id: 'opencode-session', result: { sessionId: 'ses_m', configOptions: makeCfg('vendor/a', 'build') } })

    const sFailDel = failDrv.send('/goal 测试删除熔断')
    failDrv.apply({ dir: 'out', at: 20, frame: sFailDel.logged, ref: 'fd-1' })
    receive(failDrv, { id: Request.parse(sFailDel.logged).id, result: { stopReason: 'end_turn' } }, 21)
    const [fdNew1] = due(failDrv)
    receive(failDrv, { id: fdNew1!.id, result: { sessionId: 'ses_fd_1', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 22)
    const [fdJudge1] = due(failDrv)
    receive(failDrv, { method: 'session/update', params: { sessionId: 'ses_fd_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unparseable' } } } }, 23)
    receive(failDrv, { id: fdJudge1!.id, result: { stopReason: 'end_turn' } }, 24)
    const fdPending = due(failDrv)
    expect(fdPending.map((f) => f.method)).toEqual(['session/delete'])
    receive(failDrv, { id: fdPending[0]!.id, error: { code: -32601, message: 'Method not found' } }, 25)
    // Second session/new is NEVER emitted and turn settles immediately!
    expect(failDrv.due()).toEqual([])
    expect(failDrv.activity()).toBe('idle')

    // Verify unresponsive delete timeout (>= 15_000ms) also trips circuit breaker without creating a second session!
    const timeoutDrv = new OpenCodeAcp('stage', { ...OPTIONS, providerModels })
    due(timeoutDrv)
    receive(timeoutDrv, { id: 'opencode-init', result: INITIALIZED })
    due(timeoutDrv)
    receive(timeoutDrv, { id: 'opencode-auth', result: {} })
    due(timeoutDrv)
    receive(timeoutDrv, { id: 'opencode-session', result: { sessionId: 'ses_t', configOptions: makeCfg('vendor/a', 'build') } })
    const sTimeout = timeoutDrv.send('/goal 测试删除无响应超时')
    timeoutDrv.apply({ dir: 'out', at: 100, frame: sTimeout.logged, ref: 'to-1' })
    receive(timeoutDrv, { id: Request.parse(sTimeout.logged).id, result: { stopReason: 'end_turn' } }, 110)
    const [toNew1] = due(timeoutDrv)
    receive(timeoutDrv, { id: toNew1!.id, result: { sessionId: 'ses_to_1', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 120)
    const [toJudge1] = due(timeoutDrv)
    receive(timeoutDrv, { method: 'session/update', params: { sessionId: 'ses_to_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bad output' } } } }, 130)
    receive(timeoutDrv, { id: toJudge1!.id, result: { stopReason: 'end_turn' } }, 140)
    const [toDel] = due(timeoutDrv)
    expect(toDel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_to_1' } })
    // 16 seconds pass with NO response to session/delete; silence note arrives:
    timeoutDrv.apply({ dir: 'note', at: 16_200, level: 'warning', text: 'silence check' })
    expect(timeoutDrv.due()).toEqual([])
    expect(timeoutDrv.activity()).toBe('idle')
    expect(items(timeoutDrv, 'notice').some((n) => n.text.includes('超时无响应'))).toBe(true)

    // 3. Pending config_option_update checks: missing category OR unauthorized model during pendingModelChange aborts immediately;
    //    and review session missing model category entirely is rejected!
    const cfgDrv = new OpenCodeAcp('stage', { ...OPTIONS, providerModels })
    due(cfgDrv)
    receive(cfgDrv, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(cfgDrv)
    receive(cfgDrv, { id: 'opencode-auth', result: {} })
    due(cfgDrv)
    receive(cfgDrv, { id: 'opencode-session', result: { sessionId: 'ses_c', configOptions: makeCfg('vendor/a', 'build') } })

    // 3a. During pendingModelChange (switching vendor/b -> vendor/a), config_option_update with unauthorized model aborts!
    const c1 = cfgDrv.send('/goal pending config allowlist check')
    cfgDrv.apply({ dir: 'out', at: 1, frame: c1.logged, ref: 'c-1' })
    receive(cfgDrv, { id: Request.parse(c1.logged).id, result: { stopReason: 'end_turn' } }, 2)
    const [cNew1] = due(cfgDrv)
    receive(cfgDrv, { id: cNew1!.id, result: { sessionId: 'ses_c_unauth', configOptions: makeCfg('vendor/b', 'build') } }, 3)
    const [cSetModel1] = due(cfgDrv)
    expect(cSetModel1).toMatchObject({ method: 'session/set_config_option', params: { configId: 'model', value: 'vendor/a' } })
    // While model switch is still pending, foreign update reports 'other/unauthorized':
    receive(cfgDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_c_unauth', update: { sessionUpdate: 'config_option_update', configOptions: makeCfg('other/unauthorized', 'build') } }
    }, 3)
    const [cDel1] = due(cfgDrv)
    expect(cDel1).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_c_unauth' } })
    receive(cfgDrv, { id: cDel1!.id, result: {} }, 4)
    expect(cfgDrv.activity()).toBe('idle')

    // 3b. During pendingModeChange, config_option_update omitting mode category aborts!
    const c2 = cfgDrv.send('/goal resume')
    cfgDrv.apply({ dir: 'out', at: 5, frame: c2.logged, ref: 'c-2' })
    receive(cfgDrv, { id: Request.parse(c2.logged).id, result: { stopReason: 'end_turn' } }, 6)
    const [cNew2] = due(cfgDrv)
    receive(cfgDrv, { id: cNew2!.id, result: { sessionId: 'ses_c_nomode', configOptions: makeCfg('vendor/a', 'build') } }, 7)
    due(cfgDrv) // emits set_config_option for mode
    receive(cfgDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_c_nomode',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'vendor/a', options: [{ value: 'vendor/a', name: 'A' }] }]
        }
      }
    }, 7)
    const [cDel2] = due(cfgDrv)
    expect(cDel2).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_c_nomode' } })
    receive(cfgDrv, { id: cDel2!.id, result: {} }, 8)
    expect(cfgDrv.activity()).toBe('idle')

    // 3c. Review session opening without model category when main session has no model option is rejected!
    const noModelInitDrv = new OpenCodeAcp('stage', OPTIONS)
    due(noModelInitDrv)
    receive(noModelInitDrv, { id: 'opencode-init', result: INITIALIZED })
    due(noModelInitDrv)
    receive(noModelInitDrv, { id: 'opencode-auth', result: {} })
    due(noModelInitDrv)
    receive(noModelInitDrv, {
      id: 'opencode-session',
      result: {
        sessionId: 'ses_nomodel',
        configOptions: [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] }]
      }
    })
    const nmStart = noModelInitDrv.send('/goal missing model category')
    noModelInitDrv.apply({ dir: 'out', at: 1, frame: nmStart.logged, ref: 'nm-1' })
    receive(noModelInitDrv, { id: Request.parse(nmStart.logged).id, result: { stopReason: 'end_turn' } }, 2)
    const [nmNew] = due(noModelInitDrv)
    receive(noModelInitDrv, {
      id: nmNew!.id,
      result: {
        sessionId: 'ses_nm_rev',
        configOptions: [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'antumi-goal-review', options: [{ value: 'antumi-goal-review', name: 'antumi-goal-review' }] }]
      }
    }, 3)
    const [nmDel] = due(noModelInitDrv)
    expect(nmDel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_nm_rev' } })
    receive(noModelInitDrv, { id: nmDel!.id, result: {} }, 4)
    expect(noModelInitDrv.activity()).toBe('idle')

    // 4. Mid-turn `/goal <objective>` steer while main prompt is running (`goalStep === null`) defers to next turn boundary
    //    instead of leaking raw `/goal` to _session/steering!
    const midTurnPrompt = cfgDrv.send('先执行普通检查')
    cfgDrv.apply({ dir: 'out', at: 10, frame: midTurnPrompt.logged, ref: 'mt-plain' })
    const midGoalSteer = cfgDrv.steer('/goal 接管并完成全部重构')
    expect(Request.parse(midGoalSteer.wire)).toMatchObject({ method: 'authenticate' })
    cfgDrv.apply({ dir: 'out', at: 11, frame: midGoalSteer.logged, ref: 'mt-goal-steer' })
    receive(cfgDrv, { id: Request.parse(midGoalSteer.logged).id, result: {} }, 11)
    expect(cfgDrv.queuedToSend()).toBeNull()
    receive(cfgDrv, { id: Request.parse(midTurnPrompt.logged).id, result: { stopReason: 'end_turn' } }, 12)
    expect(cfgDrv.queuedToSend()).toMatchObject({ text: '/goal 接管并完成全部重构', ref: 'mt-goal-steer' })
    const launchedQueuedGoal = cfgDrv.send('/goal 接管并完成全部重构')
    expect(JSON.stringify(launchedQueuedGoal.wire)).toContain('<untrusted_objective>\\n接管并完成全部重构\\n</untrusted_objective>')
    cfgDrv.apply({ dir: 'queue', at: 12, ref: 'mt-goal-steer', text: null })

    // 5. JSON-RPC error on idle `/goal status` (`pendingControl`) fails only the query and preserves active goal!
    Reflect.set(cfgDrv, 'goal', { id: 'goal:keep', objective: '保持活跃状态', status: 'active', rounds: 1, maxRounds: 50, stalls: 0 })
    const statusErrCmd = cfgDrv.send('/goal status')
    cfgDrv.apply({ dir: 'out', at: 13, frame: statusErrCmd.logged, ref: 'st-err' })
    receive(cfgDrv, { id: Request.parse(statusErrCmd.logged).id, error: { code: -32603, message: 'temporary rpc failure' } }, 14)
    expect(items(cfgDrv, 'turn').at(-1)).toMatchObject({ state: 'failed', error: 'temporary rpc failure' })
    expect(Reflect.get(cfgDrv, 'goal')).toMatchObject({ id: 'goal:keep', objective: '保持活跃状态', status: 'active', rounds: 1 })
    const contAfterErr = cfgDrv.send('继续下一步')
    expect(JSON.stringify(contAfterErr.wire)).toContain('Continue working toward the active goal.')
  })

  it('handles initialModel transition updates, serializes in-flight review session/new, parses OpenCode 2.1.1 replay content/diffs, enforces hard evidence caps, and replaces active goals at the next round boundary', () => {
    const providerModels = [
      { id: 'vendor/a', label: 'Vendor A', description: null, efforts: [], isDefault: true },
      { id: 'vendor/b', label: 'Vendor B', description: null, efforts: [], isDefault: false }
    ]
    const makeCfg = (model: string, mode: string) => [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'build' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] },
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'vendor/a', name: 'A' }, { value: 'vendor/b', name: 'B' }] }
    ]

    // 1. OpenCode 2.1.1 session/load replay sequence (tool_call with name/title/rawInput + tool_call_update with content text & diff, omitting name/title)
    //    AND pendingModelChange transition broadcast carrying initialModel ('vendor/b') succeeds without false drift abort!
    const replayDrv = new OpenCodeAcp('stage', { ...OPTIONS, resume: 'ses_r8', providerModels })
    due(replayDrv)
    receive(replayDrv, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(replayDrv)
    receive(replayDrv, { id: 'opencode-auth', result: {} })
    due(replayDrv)
    receive(replayDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_r8',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_r8_1',
          name: 'edit',
          title: 'src/feature.ts',
          status: 'pending',
          rawInput: { path: 'src/feature.ts' }
        }
      }
    })
    receive(replayDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_r8',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_r8_1',
          status: 'completed',
          content: [
            { type: 'content', content: { type: 'text', text: 'Updated feature implementation and passed check' } },
            { type: 'diff', path: 'src/feature.ts', oldText: 'export const v = 1', newText: 'export const v = 2' }
          ],
          rawOutput: { metadata: { exitCode: 0 } }
        }
      }
    })
    receive(replayDrv, { id: 'opencode-session', result: { configOptions: makeCfg('vendor/a', 'build') } })

    const start1 = replayDrv.send('/goal 验证回放工具正文与初始模型切换广播')
    replayDrv.apply({ dir: 'out', at: 1, frame: start1.logged, ref: 'r8-1' })
    receive(replayDrv, { id: Request.parse(start1.logged).id, result: { stopReason: 'end_turn' } }, 2)
    const [revNew1] = due(replayDrv)
    // Review session opens on initialModel = 'vendor/b' and initialMode = 'build'; both model and mode must switch.
    receive(replayDrv, { id: revNew1!.id, result: { sessionId: 'ses_rev_initmodel', configOptions: makeCfg('vendor/b', 'build') } }, 3)
    const [setModelReq] = due(replayDrv)
    expect(setModelReq).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_rev_initmodel', configId: 'model', value: 'vendor/a' } })
    // While pendingModelChange is in flight, OpenCode broadcasts config_option_update still holding initialModel = 'vendor/b':
    receive(replayDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_rev_initmodel',
        update: { sessionUpdate: 'config_option_update', configOptions: makeCfg('vendor/b', 'build') }
      }
    }, 3)
    // Must NOT abort! Confirm model switch, then mode switch, then inspect judge prompt evidence!
    receive(replayDrv, { id: setModelReq!.id, result: { configOptions: makeCfg('vendor/a', 'build') } }, 4)
    const [setModeReq] = due(replayDrv)
    expect(setModeReq).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_rev_initmodel', configId: 'mode', value: 'antumi-goal-review' } })
    receive(replayDrv, { id: setModeReq!.id, result: { configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 5)
    const [judgeReq] = due(replayDrv)
    const judgePrompt = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(judgeReq!.params).prompt[0]?.text ?? ''
    expect(judgePrompt).toContain('[Tool: edit | title: src/feature.ts | status: done, exitCode=0]')
    expect(judgePrompt).toContain('Input: {"path":"src/feature.ts"}')
    expect(judgePrompt).toContain('Updated feature implementation and passed check')
    expect(judgePrompt).toContain('Diff (update src/feature.ts):')
    expect(judgePrompt).toContain('export const v = 2')

    // Malformed foreign session/update (configOptions: null) immediately retires review fork and pauses goal!
    receive(replayDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_rev_initmodel',
        update: { sessionUpdate: 'config_option_update', configOptions: null }
      }
    }, 6)
    const badUpdFrames = replayDrv.due()
    for (const f of badUpdFrames) replayDrv.apply({ dir: 'out', at: 6, frame: f })
    const badDel = badUpdFrames.map((f) => Request.safeParse(f)).find((r) => r.success && r.data.method === 'session/delete')?.data
    expect(badDel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_rev_initmodel' } })
    receive(replayDrv, { id: badDel!.id, result: {} }, 7)
    receive(replayDrv, { id: judgeReq!.id, result: { stopReason: 'cancelled' } }, 7)
    expect(replayDrv.activity()).toBe('idle')

    // 2. Cancelling while review session/new #1 is STILL in-flight holds back review session/new #2 until #1 replies AND is deleted!
    const serialDrv = new OpenCodeAcp('stage', { ...OPTIONS, providerModels })
    due(serialDrv)
    receive(serialDrv, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(serialDrv)
    receive(serialDrv, { id: 'opencode-auth', result: {} })
    due(serialDrv)
    receive(serialDrv, { id: 'opencode-session', result: { sessionId: 'ses_serial', configOptions: makeCfg('vendor/a', 'build') } })

    const g1 = serialDrv.send('/goal 第一个目标')
    serialDrv.apply({ dir: 'out', at: 10, frame: g1.logged, ref: 'ser-1' })
    receive(serialDrv, { id: Request.parse(g1.logged).id, result: { stopReason: 'end_turn' } }, 11)
    const [inflightNew1] = due(serialDrv)
    expect(inflightNew1).toMatchObject({ method: 'session/new' })
    // User interrupts BEFORE inflightNew1 answers!
    for (const cancelFrame of serialDrv.interrupt()) {
      serialDrv.apply({ dir: 'out', at: 12, frame: cancelFrame })
    }
    expect(serialDrv.activity()).toBe('idle')
    // User immediately starts a second goal and its main round finishes while inflightNew1 is STILL unanswered:
    const g2 = serialDrv.send('/goal 第二个目标')
    serialDrv.apply({ dir: 'out', at: 13, frame: g2.logged, ref: 'ser-2' })
    receive(serialDrv, { id: Request.parse(g2.logged).id, result: { stopReason: 'end_turn' } }, 14)
    // MUST NOT emit a second session/new while inflightNew1 is still in flight!
    expect(serialDrv.due()).toEqual([])
    // Now inflightNew1 belatedly replies with orphan sessionId:
    receive(serialDrv, { id: inflightNew1!.id, result: { sessionId: 'ses_orphan_create', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 15)
    // First deletes the orphan session (still holding back second session/new!):
    const [orphanDel] = due(serialDrv)
    expect(orphanDel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_orphan_create' } })
    expect(serialDrv.due()).toEqual([])
    // Once orphan delete succeeds, second session/new is immediately emitted!
    receive(serialDrv, { id: orphanDel!.id, result: {} }, 16)
    const [inflightNew2] = due(serialDrv)
    expect(inflightNew2).toMatchObject({ method: 'session/new', params: { cwd: '/work/repo', mcpServers: [] } })
    receive(serialDrv, { id: inflightNew2!.id, result: { sessionId: 'ses_rev_2', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 17)
    const [judge2] = due(serialDrv)
    // Judge returns continue -> Goal 2 enters Round 2 on main session (`goalStep === null`, active goal running!):
    receive(serialDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_rev_2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"continue","reason":"继续推进"}' } } }
    }, 18)
    receive(serialDrv, { id: judge2!.id, result: { stopReason: 'end_turn' } }, 19)
    const postJudge2 = due(serialDrv)
    const delRev2 = postJudge2.find((f) => f.method === 'session/delete')!
    const contRound2 = postJudge2.find((f) => f.method === 'session/prompt')!
    receive(serialDrv, { id: delRev2.id, result: {} }, 20)

    // 3. While Goal 2 is actively executing Round 2 (`goalStep === null`), steering `/goal 第三个替换目标`
    //    yields at the end of Round 2 instead of continuing Goal 2 for 50 rounds!
    const replaceSteer = serialDrv.steer('/goal 第三个替换目标')
    serialDrv.apply({ dir: 'out', at: 21, frame: replaceSteer.logged, ref: 'rep-goal-3' })
    receive(serialDrv, { id: Request.parse(replaceSteer.logged).id, result: {} }, 21)
    // Round 2 of Goal 2 finishes:
    receive(serialDrv, { id: contRound2.id, result: { stopReason: 'end_turn' } }, 22)
    // Must NOT open a review session for Goal 2 — turn finishes so queued `/goal 第三个替换目标` launches right away!
    expect(serialDrv.due()).toEqual([])
    expect(serialDrv.activity()).toBe('idle')
    expect(serialDrv.queuedToSend()).toMatchObject({ text: '/goal 第三个替换目标', ref: 'rep-goal-3' })
    const g3 = serialDrv.send('/goal 第三个替换目标')
    serialDrv.apply({ dir: 'out', at: 23, frame: g3.logged, ref: 'rep-goal-3' })
    expect(Reflect.get(serialDrv, 'goal')).toMatchObject({ objective: '第三个替换目标', status: 'active', rounds: 0 })

    // 4. Hard evidence cap: ~40,000-char priorEvidence + large new items stays strictly <= 40,000 chars and passes OpenCodeGoalStateSchema on reopen!
    Reflect.set(serialDrv, 'goal', {
      id: 'goal:cap',
      objective: '硬上限验证',
      status: 'paused',
      rounds: 2,
      maxRounds: 50,
      stalls: 0,
      priorEvidence: `[Assistant]\n${'X'.repeat(39_990)}`
    })
    serialDrv.items.put({
      id: 'tool:big',
      kind: 'tool',
      name: 'shell',
      title: 'big output',
      input: '{"command":"cat huge"}',
      output: 'Y'.repeat(15_000),
      status: 'done',
      diffs: []
    }, 24)
    const savedState = serialDrv.sessionState()
    const parsedSaved = z.object({ priorEvidence: z.string() }).parse(savedState)
    expect(parsedSaved.priorEvidence.length).toBeLessThanOrEqual(40_000)
    const reopenedDrv = new OpenCodeAcp('stage2', { ...OPTIONS, resume: 'ses_serial', providerModels })
    reopenedDrv.apply({ dir: 'driver', at: 25, state: savedState })
    expect(Reflect.get(reopenedDrv, 'goal')).toMatchObject({ id: 'goal:cap', objective: '硬上限验证', status: 'paused' })
  })

  it('deletes belated session/new after timeout, preserves running main prompt on old delete timeout, persists session/load evidence in ChatLog, and never strands goal on queued /goal status (Round 9)', () => {
    const providerModels = [{ id: 'vendor/a', label: 'A', description: null, efforts: [], isDefault: true }]
    const makeCfg = (model: string, mode: string) => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'vendor/a', name: 'A' }] },
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'Build' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] }
    ]

    // 1. Timed-out review session/new (both via timer note AND when response itself arrives at >= 15s) still deletes late sessionId!
    const lateNewDrv = new OpenCodeAcp('stage-late', { ...OPTIONS, providerModels })
    due(lateNewDrv)
    receive(lateNewDrv, { id: 'opencode-init', result: INITIALIZED })
    due(lateNewDrv)
    receive(lateNewDrv, { id: 'opencode-auth', result: {} })
    due(lateNewDrv)
    receive(lateNewDrv, { id: 'opencode-session', result: { sessionId: 'ses_ln', configOptions: makeCfg('vendor/a', 'build') } })

    const s1 = lateNewDrv.send('/goal 迟到创建清理测试')
    lateNewDrv.apply({ dir: 'out', at: 100, frame: s1.logged, ref: 'ln-1' })
    receive(lateNewDrv, { id: Request.parse(s1.logged).id, result: { stopReason: 'end_turn' } }, 110)
    const [forkReq1] = due(lateNewDrv)
    expect(forkReq1).toMatchObject({ method: 'session/new' })
    // Subcase 1a: Timer note fires at 15,200ms -> pauses & finishes turn, then late session/new response arrives at 18,000ms:
    lateNewDrv.apply({ dir: 'note', at: 15_200, level: 'warning', text: 'timeout' })
    expect(lateNewDrv.activity()).toBe('idle')
    receive(lateNewDrv, { id: forkReq1!.id, result: { sessionId: 'ses_late_1', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 18_000)
    const [delLate1] = due(lateNewDrv)
    expect(delLate1).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_late_1' } })
    receive(lateNewDrv, { id: delLate1!.id, result: {} }, 18_010)

    // Subcase 1b: Response frame ITSELF is the first frame arriving at >= 15_000ms:
    const lateSameFrameDrv = new OpenCodeAcp('stage-late-same', { ...OPTIONS, providerModels })
    due(lateSameFrameDrv)
    receive(lateSameFrameDrv, { id: 'opencode-init', result: INITIALIZED })
    due(lateSameFrameDrv)
    receive(lateSameFrameDrv, { id: 'opencode-auth', result: {} })
    due(lateSameFrameDrv)
    receive(lateSameFrameDrv, { id: 'opencode-session', result: { sessionId: 'ses_ln2', configOptions: makeCfg('vendor/a', 'build') } })
    const s1b = lateSameFrameDrv.send('/goal 同帧超时创建清理')
    lateSameFrameDrv.apply({ dir: 'out', at: 100, frame: s1b.logged, ref: 'ln-1b' })
    receive(lateSameFrameDrv, { id: Request.parse(s1b.logged).id, result: { stopReason: 'end_turn' } }, 110)
    const [forkReq1b] = due(lateSameFrameDrv)
    receive(lateSameFrameDrv, { id: forkReq1b!.id, result: { sessionId: 'ses_late_same', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 15_200)
    expect(lateSameFrameDrv.activity()).toBe('idle')
    const [delLate1b] = due(lateSameFrameDrv)
    expect(delLate1b).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_late_same' } })
    receive(lateSameFrameDrv, { id: delLate1b!.id, result: {} }, 15_210)

    // 2. Old session/delete timing out at 15s while Round 2 main prompt is running does NOT prematurely settle Round 2!
    const runDrv = new OpenCodeAcp('stage-run', { ...OPTIONS, providerModels })
    due(runDrv)
    receive(runDrv, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(runDrv)
    receive(runDrv, { id: 'opencode-auth', result: {} })
    due(runDrv)
    receive(runDrv, { id: 'opencode-session', result: { sessionId: 'ses_run', configOptions: makeCfg('vendor/a', 'build') } })

    const sRun = runDrv.send('/goal 第二轮主提示运行期旧删除超时')
    runDrv.apply({ dir: 'out', at: 100, frame: sRun.logged, ref: 'run-1' })
    receive(runDrv, { method: 'session/update', params: { sessionId: 'ses_run', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'edit', status: 'completed' } } }, 105)
    receive(runDrv, { id: Request.parse(sRun.logged).id, result: { stopReason: 'end_turn' } }, 110)
    const [runFork1] = due(runDrv)
    receive(runDrv, { id: runFork1!.id, result: { sessionId: 'ses_rev_r1', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 120)
    const [runJudge1] = due(runDrv)
    receive(runDrv, { method: 'session/update', params: { sessionId: 'ses_rev_r1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"continue","reason":"还差一步","next_step":"继续修复"}' } } } }, 130)
    receive(runDrv, { id: runJudge1!.id, result: { stopReason: 'end_turn' } }, 140)
    // Both session/delete(ses_rev_r1) and Round 2 main session/prompt go out at t=145:
    const postR1 = due(runDrv)
    expect(postR1.map((f) => f.method)).toEqual(['session/delete', 'session/prompt'])
    const r2MainPrompt = postR1.find((f) => f.method === 'session/prompt')!
    // At t=15_500, session/delete(ses_rev_r1) times out while r2MainPrompt is STILL running!
    runDrv.apply({ dir: 'note', at: 15_500, level: 'warning', text: 'cleanup timeout' })
    expect(runDrv.activity()).toBe('running')
    expect(Reflect.get(runDrv, 'goal')).toMatchObject({ status: 'active', rounds: 1 })
    // Only when r2MainPrompt finishes at t=16_000 does the turn settle and pause cleanly at the round boundary!
    receive(runDrv, { id: r2MainPrompt.id, result: { stopReason: 'end_turn' } }, 16_000)
    expect(runDrv.activity()).toBe('idle')
    expect(Reflect.get(runDrv, 'goal')).toMatchObject({ status: 'paused' })

    // 3. session/load replay evidence is persisted via logged() into ChatLog without duplicating chat items on core reconnect!
    const recordedLog: Array<Parameters<OpenCodeAcp['apply']>[0]> = []
    const liveLoadDrv = new OpenCodeAcp('stage-load', { ...OPTIONS, resume: 'ses_resume_log', providerModels })
    const recordOut = (frame: unknown, at: number, ref?: string) => {
      const rec = { dir: 'out' as const, at, frame, ...(ref ? { ref } : {}) }
      liveLoadDrv.apply(rec)
      recordedLog.push(rec)
    }
    const recordIn = (frame: unknown, at: number) => {
      liveLoadDrv.apply({ dir: 'in', at, frame })
      const kept = liveLoadDrv.logged(frame)
      if (kept !== null) recordedLog.push({ dir: 'in', at, frame: kept })
    }
    for (const f of liveLoadDrv.due()) recordOut(f, 1)
    recordIn({ jsonrpc: '2.0', id: 'opencode-init', result: INITIALIZED }, 2)
    for (const f of liveLoadDrv.due()) recordOut(f, 3)
    recordIn({ jsonrpc: '2.0', id: 'opencode-auth', result: {} }, 4)
    for (const f of liveLoadDrv.due()) recordOut(f, 5)
    // OpenCode replays user message + tool call + diff during session/load BEFORE session/load response:
    recordIn({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'ses_resume_log', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '之前执行过的上下文请求' } } }
    }, 6)
    recordIn({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'ses_resume_log',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-prev',
          name: 'edit',
          title: 'src/auth.ts',
          status: 'completed',
          content: [{ type: 'diff', path: '/work/src/auth.ts', oldText: 'oldAuth()', newText: 'newAuth()' }]
        }
      }
    }, 7)
    recordIn({ jsonrpc: '2.0', id: 'opencode-session', result: { sessionId: 'ses_resume_log', configOptions: makeCfg('vendor/a', 'build') } }, 8)

    // Replay purely from recordedLog into a brand-new driver (simulating core reconnect):
    const reconnectedDrv = new OpenCodeAcp('stage-load', { ...OPTIONS, resume: 'ses_resume_log', providerModels })
    for (const entry of recordedLog) reconnectedDrv.apply(entry)
    // Zero duplicated user/tool items in UI:
    expect(items(reconnectedDrv, 'user')).toEqual([])
    expect(items(reconnectedDrv, 'tool')).toEqual([])
    // Start a goal on the reconnected driver -> judge prompt STILL sees the replayed evidence!
    const gRecon = reconnectedDrv.send('/goal 验证重连后证据一致')
    reconnectedDrv.apply({ dir: 'out', at: 10, frame: gRecon.logged, ref: 'rec-1' })
    receive(reconnectedDrv, { id: Request.parse(gRecon.logged).id, result: { stopReason: 'end_turn' } }, 11)
    const [recFork] = due(reconnectedDrv)
    receive(reconnectedDrv, { id: recFork!.id, result: { sessionId: 'ses_rec_rev', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 12)
    const [recJudge] = due(reconnectedDrv)
    const recJudgeText = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(recJudge!.params).prompt[0]!.text
    expect(recJudgeText).toContain('之前执行过的上下文请求')
    expect(recJudgeText).toContain('newAuth()')

    // 4. Queued `/goal status` does NOT prematurely stop an active goal or strand it in active-while-idle!
    const qStatusDrv = new OpenCodeAcp('stage-qs', { ...OPTIONS, providerModels })
    due(qStatusDrv)
    receive(qStatusDrv, { id: 'opencode-init', result: INITIALIZED })
    due(qStatusDrv)
    receive(qStatusDrv, { id: 'opencode-auth', result: {} })
    due(qStatusDrv)
    receive(qStatusDrv, { id: 'opencode-session', result: { sessionId: 'ses_qs', configOptions: makeCfg('vendor/a', 'build') } })

    const qsStart = qStatusDrv.send('/goal 排队状态查询不断流')
    qStatusDrv.apply({ dir: 'out', at: 1, frame: qsStart.logged, ref: 'qs-1' })
    // User explicitly queues `/goal status` while Round 1 is running:
    qStatusDrv.apply({ dir: 'queue', at: 2, text: '/goal status', ref: 'qs-status-queued' })
    receive(qStatusDrv, { id: Request.parse(qsStart.logged).id, result: { stopReason: 'end_turn' } }, 3)
    // Active goal continues directly into review session creation rather than stranding active+idle!
    const [qsFork] = due(qStatusDrv)
    expect(qsFork).toMatchObject({ method: 'session/new' })
    receive(qStatusDrv, { id: qsFork!.id, result: { sessionId: 'ses_qs_rev', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 4)
    const [qsJudge] = due(qStatusDrv)
    receive(qStatusDrv, { method: 'session/update', params: { sessionId: 'ses_qs_rev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"完成"}' } } } }, 5)
    receive(qStatusDrv, { id: qsJudge!.id, result: { stopReason: 'end_turn' } }, 6)
    const [qsDel] = due(qStatusDrv)
    receive(qStatusDrv, { id: qsDel!.id, result: {} }, 7)
    expect(qStatusDrv.activity()).toBe('idle')
    expect(qStatusDrv.queuedToSend()).toMatchObject({ text: '/goal status', ref: 'qs-status-queued' })
  })

  it('times out silent configure-fork & judge steps, recovers automatic review after belated session/new cleanup, preserves mid-session/load chunks across core restart, and places tool-only Round 1 goals for rewind (Round 10)', () => {
    const providerModels = [{ id: 'vendor/a', label: 'A', description: null, efforts: [], isDefault: true }]
    const makeCfg = (model: string, mode: string) => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'vendor/a', name: 'A' }] },
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'Build' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] }
    ]

    // 1a. Silent configure-fork times out at 15s, drops pending config request IDs, deletes fork, and settles turn!
    //     Also verifies manual interrupt during configure-fork drops pending config request IDs!
    const cfgToDrv = new OpenCodeAcp('stage-cfg-to', { ...OPTIONS, providerModels })
    due(cfgToDrv)
    receive(cfgToDrv, { id: 'opencode-init', result: INITIALIZED })
    due(cfgToDrv)
    receive(cfgToDrv, { id: 'opencode-auth', result: {} })
    due(cfgToDrv)
    receive(cfgToDrv, { id: 'opencode-session', result: { sessionId: 'ses_ct', configOptions: makeCfg('vendor/a', 'build') } })

    const sCfgStop = cfgToDrv.send('/goal 测试配置阶段手动停止释放请求')
    cfgToDrv.apply({ dir: 'out', at: 100, frame: sCfgStop.logged, ref: 'cs-1' })
    receive(cfgToDrv, { id: Request.parse(sCfgStop.logged).id, result: { stopReason: 'end_turn' } }, 110)
    const [forkStop] = due(cfgToDrv)
    receive(cfgToDrv, { id: forkStop!.id, result: { sessionId: 'ses_cfg_stop', configOptions: makeCfg('vendor/a', 'build') } }, 120)
    const [cfgReqStop] = cfgToDrv.due().map((f) => { cfgToDrv.apply({ dir: 'out', at: 125, frame: f }); return Request.parse(f) })
    expect(cfgReqStop).toMatchObject({ method: 'session/set_config_option' })
    for (const f of cfgToDrv.interrupt()) cfgToDrv.apply({ dir: 'out', at: 130, frame: f })
    expect(Reflect.get(cfgToDrv, 'requests').has(`string:${cfgReqStop!.id}`)).toBe(false)
    const [delCfgStop] = cfgToDrv.due().map((f) => { cfgToDrv.apply({ dir: 'out', at: 131, frame: f }); return Request.parse(f) })
    receive(cfgToDrv, { id: delCfgStop!.id, result: {} }, 135)

    // Resume and let configure-fork hang silently for 15s:
    const sCfgTo = cfgToDrv.send('/goal resume')
    cfgToDrv.apply({ dir: 'out', at: 200, frame: sCfgTo.logged, ref: 'cs-2' })
    receive(cfgToDrv, { id: Request.parse(sCfgTo.logged).id, result: { stopReason: 'end_turn' } }, 210)
    const [forkTo] = cfgToDrv.due().map((f) => { cfgToDrv.apply({ dir: 'out', at: 215, frame: f }); return Request.parse(f) })
    receive(cfgToDrv, { id: forkTo!.id, result: { sessionId: 'ses_cfg_hang', configOptions: makeCfg('vendor/a', 'build') } }, 220)
    const [cfgHangReq] = cfgToDrv.due().map((f) => { cfgToDrv.apply({ dir: 'out', at: 230, frame: f }); return Request.parse(f) })
    expect(cfgToDrv.nextWakeAt()).toBe(15_230)
    expect(cfgToDrv.wakeNote(15_230)).toMatchObject({ level: 'warning' })
    cfgToDrv.apply({ dir: 'note', at: 15_230, level: 'warning', text: 'cfg timeout' })
    expect(cfgToDrv.activity()).toBe('idle')
    expect(Reflect.get(cfgToDrv, 'requests').has(`string:${cfgHangReq!.id}`)).toBe(false)
    const [delCfgHang] = cfgToDrv.due().map((f) => { cfgToDrv.apply({ dir: 'out', at: 15_231, frame: f }); return Request.parse(f) })
    expect(delCfgHang).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_cfg_hang' } })
    receive(cfgToDrv, { id: delCfgHang!.id, result: {} }, 15_240)

    // 1b. Silent judge prompt times out after 60s of inactivity (extended by streaming chunks), cancels & deletes fork, and wakeHousekeeping retires abandonedJudge!
    const sJudgeTo = cfgToDrv.send('/goal resume')
    cfgToDrv.apply({ dir: 'out', at: 20_000, frame: sJudgeTo.logged, ref: 'jt-1' })
    receive(cfgToDrv, { id: Request.parse(sJudgeTo.logged).id, result: { stopReason: 'end_turn' } }, 20_010)
    const [forkJudge] = cfgToDrv.due().map((f) => { cfgToDrv.apply({ dir: 'out', at: 20_020, frame: f }); return Request.parse(f) })
    receive(cfgToDrv, { id: forkJudge!.id, result: { sessionId: 'ses_judge_hang', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 20_030)
    const [judgeHangReq] = cfgToDrv.due().map((f) => { cfgToDrv.apply({ dir: 'out', at: 20_040, frame: f }); return Request.parse(f) })
    expect(judgeHangReq).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_judge_hang' } })
    expect(cfgToDrv.nextWakeAt()).toBe(80_040)
    // Streaming chunk at t=50_000 pushes judge timeout to 110_000!
    receive(cfgToDrv, { method: 'session/update', params: { sessionId: 'ses_judge_hang', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":' } } } }, 50_000)
    expect(cfgToDrv.nextWakeAt()).toBe(110_000)
    cfgToDrv.apply({ dir: 'note', at: 110_000, level: 'warning', text: 'judge timeout' })
    expect(cfgToDrv.activity()).toBe('idle')
    const judgeTimeoutDue = cfgToDrv.due()
    for (const f of judgeTimeoutDue) cfgToDrv.apply({ dir: 'out', at: 110_001, frame: f })
    expect(judgeTimeoutDue).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'ses_judge_hang' } })
    const delJudgeHang = judgeTimeoutDue.map((f) => Request.safeParse(f)).find((r) => r.success && r.data.method === 'session/delete')?.data
    expect(delJudgeHang).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_judge_hang' } })
    receive(cfgToDrv, { id: delJudgeHang!.id, result: {} }, 110_010)
    // Idle housekeeping wake at 125_010 retires silent abandonedJudges entry without needing incoming frames!
    expect(cfgToDrv.nextWakeAt()).toBe(125_010)
    expect(cfgToDrv.wakeNote(125_010)).toBeNull()
    cfgToDrv.wakeHousekeeping(125_010)
    expect(cfgToDrv.nextWakeAt()).toBeNull()
    expect(Reflect.get(cfgToDrv, 'abandonedJudges').size).toBe(0)

    // 2. Recoverable session/new timeout: once belated session/new arrives and session/delete succeeds, /goal resume resumes automatic review!
    const recCreateDrv = new OpenCodeAcp('stage-rec-create', { ...OPTIONS, providerModels })
    due(recCreateDrv)
    receive(recCreateDrv, { id: 'opencode-init', result: INITIALIZED })
    due(recCreateDrv)
    receive(recCreateDrv, { id: 'opencode-auth', result: {} })
    due(recCreateDrv)
    receive(recCreateDrv, { id: 'opencode-session', result: { sessionId: 'ses_rc', configOptions: makeCfg('vendor/a', 'build') } })

    const rcStart = recCreateDrv.send('/goal 创建超时后自动恢复审查')
    recCreateDrv.apply({ dir: 'out', at: 100, frame: rcStart.logged, ref: 'rc-1' })
    receive(recCreateDrv, { id: Request.parse(rcStart.logged).id, result: { stopReason: 'end_turn' } }, 110)
    const [rcFork1] = recCreateDrv.due().map((f) => { recCreateDrv.apply({ dir: 'out', at: 120, frame: f }); return Request.parse(f) })
    recCreateDrv.apply({ dir: 'note', at: 15_200, level: 'warning', text: 'create timeout' })
    expect(recCreateDrv.activity()).toBe('idle')
    // Belated session/new arrives and is cleanly deleted:
    receive(recCreateDrv, { id: rcFork1!.id, result: { sessionId: 'ses_rc_late', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 18_000)
    const [rcDelLate] = recCreateDrv.due().map((f) => { recCreateDrv.apply({ dir: 'out', at: 18_001, frame: f }); return Request.parse(f) })
    receive(recCreateDrv, { id: rcDelLate!.id, result: {} }, 18_010)
    expect(Reflect.get(recCreateDrv, 'isForkDeleteBlocked')).toBe(false)

    // Now `/goal resume` runs AND automatically enters review (NOT permanently disabled)!
    const rcResume = recCreateDrv.send('/goal resume')
    recCreateDrv.apply({ dir: 'out', at: 19_000, frame: rcResume.logged, ref: 'rc-2' })
    receive(recCreateDrv, { id: Request.parse(rcResume.logged).id, result: { stopReason: 'end_turn' } }, 19_010)
    const [rcFork2] = recCreateDrv.due().map((f) => { recCreateDrv.apply({ dir: 'out', at: 19_020, frame: f }); return Request.parse(f) })
    expect(rcFork2).toMatchObject({ method: 'session/new' })
    receive(recCreateDrv, { id: rcFork2!.id, result: { sessionId: 'ses_rc_ok', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 19_030)
    const [rcJudge2] = recCreateDrv.due().map((f) => { recCreateDrv.apply({ dir: 'out', at: 19_040, frame: f }); return Request.parse(f) })
    receive(recCreateDrv, { method: 'session/update', params: { sessionId: 'ses_rc_ok', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"恢复成功"}' } } } }, 19_050)
    receive(recCreateDrv, { id: rcJudge2!.id, result: { stopReason: 'end_turn' } }, 19_060)
    const [rcDel2] = recCreateDrv.due().map((f) => { recCreateDrv.apply({ dir: 'out', at: 19_061, frame: f }); return Request.parse(f) })
    receive(recCreateDrv, { id: rcDel2!.id, result: {} }, 19_070)
    expect(Reflect.get(recCreateDrv, 'goal')).toMatchObject({ status: 'complete', reason: '恢复成功' })

    // 3. Mid-session/load core restart: chunks logged BEFORE opencode-session response arrives survive restart without UI duplication!
    const partialLog: Array<Parameters<OpenCodeAcp['apply']>[0]> = []
    const midLoadLive = new OpenCodeAcp('stage-midload', { ...OPTIONS, resume: 'ses_midload', providerModels })
    const logOut = (frame: unknown, at: number) => {
      const rec = { dir: 'out' as const, at, frame }
      midLoadLive.apply(rec)
      partialLog.push(rec)
    }
    const logIn = (frame: unknown, at: number) => {
      midLoadLive.apply({ dir: 'in', at, frame })
      const kept = midLoadLive.logged(frame)
      if (kept !== null) partialLog.push({ dir: 'in', at, frame: kept })
    }
    for (const f of midLoadLive.due()) logOut(f, 1)
    logIn({ jsonrpc: '2.0', id: 'opencode-init', result: INITIALIZED }, 2)
    for (const f of midLoadLive.due()) logOut(f, 3)
    logIn({ jsonrpc: '2.0', id: 'opencode-auth', result: {} }, 4)
    for (const f of midLoadLive.due()) logOut(f, 5)
    // First half of session/load arrives BEFORE core restarts (opencode-session response has NOT arrived yet!):
    logIn({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'ses_midload',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'mid-call-1',
          name: 'bash',
          title: 'pnpm test',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'MIDLOAD_BEFORE_RESTART_OK' } }]
        }
      }
    }, 6)
    // Core restarts NOW — new driver replays partialLog, then receives remaining stream from offset (chunk 2 + opencode-session response):
    const midLoadRestarted = new OpenCodeAcp('stage-midload', { ...OPTIONS, resume: 'ses_midload', providerModels })
    for (const entry of partialLog) midLoadRestarted.apply(entry)
    midLoadRestarted.apply({
      dir: 'in',
      at: 7,
      frame: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'ses_midload', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MIDLOAD_AFTER_RESTART_OK' } } }
      }
    })
    midLoadRestarted.apply({
      dir: 'in',
      at: 8,
      frame: { jsonrpc: '2.0', id: 'opencode-session', result: { sessionId: 'ses_midload', configOptions: makeCfg('vendor/a', 'build') } }
    })
    expect(items(midLoadRestarted, 'tool')).toEqual([])
    expect(items(midLoadRestarted, 'assistant')).toEqual([])
    const gMid = midLoadRestarted.send('/goal 验证半途重启证据完整')
    midLoadRestarted.apply({ dir: 'out', at: 9, frame: gMid.logged, ref: 'ml-1' })
    receive(midLoadRestarted, { id: Request.parse(gMid.logged).id, result: { stopReason: 'end_turn' } }, 10)
    const [mlFork] = due(midLoadRestarted)
    receive(midLoadRestarted, { id: mlFork!.id, result: { sessionId: 'ses_ml_rev', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 11)
    const [mlJudge] = due(midLoadRestarted)
    const mlPrompt = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(mlJudge!.params).prompt[0]!.text
    expect(mlPrompt).toContain('MIDLOAD_BEFORE_RESTART_OK')
    expect(mlPrompt).toContain('MIDLOAD_AFTER_RESTART_OK')

    // 4. Rewind placement when Round 1 emitted ONLY tool calls (reply === null across multiple OpenCode user messages):
    const placedId = placeMessage(
      [
        { id: 'msg_001', text: `System start note\n\n${buildGoalKickoffPrompt('无文本首轮回退测试')}` },
        { id: 'msg_002', text: buildGoalContinuationPrompt('无文本首轮回退测试', ['Round 1 ran tools']) }
      ],
      { text: '/goal 无文本首轮回退测试', after: null, reply: null }
    )
    expect(placedId).toBe('msg_001')

    // 5. Round 11 regressions:
    //    (a) /compact never matches autonomous goal continuation message; /goal resume matches its expanded prompt across tool-only rounds:
    const r11Users = [
      { id: 'msg_01', text: buildGoalKickoffPrompt('目标A') },
      { id: 'msg_05', text: buildGoalContinuationPrompt('目标A', ['Need tests']) },
      { id: 'msg_08', text: buildGoalContinuationPrompt('目标A', ['The user resumed the goal.']) }
    ]
    expect(placeMessage(r11Users, { text: '/compact', after: 'msg_02', reply: 'msg_06' })).toBeNull()
    expect(placeMessage(r11Users, { text: '/init', after: 'msg_02', reply: 'msg_06' })).toBeNull()
    expect(placeMessage(r11Users, { text: '/goal resume', after: 'msg_02', reply: null })).toBe('msg_08')

    //    (b) usage_update notifications do NOT postpone judge's 60s timeout:
    const usageOnlyJudge = new OpenCodeAcp('stage-usage-timeout', { ...OPTIONS, providerModels })
    due(usageOnlyJudge)
    receive(usageOnlyJudge, { id: 'opencode-init', result: INITIALIZED })
    due(usageOnlyJudge)
    receive(usageOnlyJudge, { id: 'opencode-auth', result: {} })
    due(usageOnlyJudge)
    receive(usageOnlyJudge, { id: 'opencode-session', result: { sessionId: 'ses_ut', configOptions: makeCfg('vendor/a', 'build') } })
    const utStart = usageOnlyJudge.send('/goal 测试用量通知不推迟审查超时')
    usageOnlyJudge.apply({ dir: 'out', at: 10, frame: utStart.logged, ref: 'ut-1' })
    receive(usageOnlyJudge, { id: Request.parse(utStart.logged).id, result: { stopReason: 'end_turn' } }, 12)
    const [utFork] = usageOnlyJudge.due().map((f) => { usageOnlyJudge.apply({ dir: 'out', at: 13, frame: f }); return Request.parse(f) })
    receive(usageOnlyJudge, { id: utFork!.id, result: { sessionId: 'ses_ut_fork', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 14)
    usageOnlyJudge.due().forEach((f) => usageOnlyJudge.apply({ dir: 'out', at: 14, frame: f }))
    expect(usageOnlyJudge.nextWakeAt()).toBe(60_014)
    receive(usageOnlyJudge, {
      method: 'session/update',
      params: { sessionId: 'ses_ut_fork', update: { sessionUpdate: 'usage_update', cost: { amount: 0.01, currency: 'USD' } } }
    }, 30_000)
    // Deadline stays anchored at 60_014 (NOT pushed to 90_000)!
    expect(usageOnlyJudge.nextWakeAt()).toBe(60_014)

    //    (c) Process exit during active judge persists unfinished fork ID & session/load metadata evidence, and reopen deletes the orphan fork + retains evidence!
    const exitLoadDrv = new OpenCodeAcp('stage-exit-load', { ...OPTIONS, resume: 'ses_exit_load', providerModels })
    for (const f of exitLoadDrv.due()) exitLoadDrv.apply({ dir: 'out', at: 1, frame: f })
    receive(exitLoadDrv, { id: 'opencode-init', result: INITIALIZED }, 2)
    for (const f of exitLoadDrv.due()) exitLoadDrv.apply({ dir: 'out', at: 3, frame: f })
    receive(exitLoadDrv, { id: 'opencode-auth', result: {} }, 4)
    for (const f of exitLoadDrv.due()) exitLoadDrv.apply({ dir: 'out', at: 5, frame: f })
    const rawMetaChunk = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'ses_exit_load',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'meta-only-tool',
          name: 'custom_runner',
          status: 'completed',
          rawOutput: { metadata: { summary: 'HISTORICAL_METADATA_RESULT_OK', passed: 7 } }
        }
      }
    }
    // Verify compactReplayUpdateForLog preserves rawOutput.metadata custom fields too:
    const loggedMetaChunk = exitLoadDrv.logged(rawMetaChunk)
    exitLoadDrv.apply({ dir: 'in', at: 6, frame: loggedMetaChunk })
    receive(exitLoadDrv, { id: 'opencode-session', result: { sessionId: 'ses_exit_load', configOptions: makeCfg('vendor/a', 'build') } }, 7)

    const elStart = exitLoadDrv.send('/goal 验证重开清理孤儿分支并保留历史证据')
    exitLoadDrv.apply({ dir: 'out', at: 8, frame: elStart.logged, ref: 'el-1' })
    receive(exitLoadDrv, { id: Request.parse(elStart.logged).id, result: { stopReason: 'end_turn' } }, 9)
    const [elFork] = exitLoadDrv.due().map((f) => { exitLoadDrv.apply({ dir: 'out', at: 10, frame: f }); return Request.parse(f) })
    receive(exitLoadDrv, { id: elFork!.id, result: { sessionId: 'ses_orphan_fork_99', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 11)
    exitLoadDrv.due().forEach((f) => exitLoadDrv.apply({ dir: 'out', at: 12, frame: f }))
    // Process exits while ses_orphan_fork_99 is mid-judge!
    exitLoadDrv.apply({ dir: 'exit', at: 13, code: 1, stderr: '' })
    const savedExitState = exitLoadDrv.sessionState()

    // Reopen stage on the same session: it immediately deletes ses_orphan_fork_99 AND keeps HISTORICAL_METADATA_RESULT_OK on /goal resume!
    const reopenedDrv = new OpenCodeAcp('stage-exit-load-2', { ...OPTIONS, resume: 'ses_exit_load', providerModels })
    reopenedDrv.apply({ dir: 'driver', at: 19, state: savedExitState })
    for (const f of reopenedDrv.due()) reopenedDrv.apply({ dir: 'out', at: 20, frame: f })
    receive(reopenedDrv, { id: 'opencode-init', result: INITIALIZED }, 21)
    for (const f of reopenedDrv.due()) reopenedDrv.apply({ dir: 'out', at: 22, frame: f })
    receive(reopenedDrv, { id: 'opencode-auth', result: {} }, 23)
    for (const f of reopenedDrv.due()) reopenedDrv.apply({ dir: 'out', at: 24, frame: f })
    receive(reopenedDrv, { id: 'opencode-session', result: { sessionId: 'ses_exit_load', configOptions: makeCfg('vendor/a', 'build') } }, 25)
    const [orphanDeleteReq] = reopenedDrv.due().map((f) => { reopenedDrv.apply({ dir: 'out', at: 26, frame: f }); return Request.parse(f) })
    expect(orphanDeleteReq).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_orphan_fork_99' } })
    receive(reopenedDrv, { id: orphanDeleteReq!.id, result: {} }, 27)

    const reResume = reopenedDrv.send('/goal resume')
    reopenedDrv.apply({ dir: 'out', at: 28, frame: reResume.logged, ref: 'el-2' })
    receive(reopenedDrv, { id: Request.parse(reResume.logged).id, result: { stopReason: 'end_turn' } }, 29)
    const [reFork] = due(reopenedDrv)
    receive(reopenedDrv, { id: reFork!.id, result: { sessionId: 'ses_re_rev', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 30)
    const [reJudge] = due(reopenedDrv)
    const reJudgeText = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(reJudge!.params).prompt[0]!.text
    expect(reJudgeText).toContain('HISTORICAL_METADATA_RESULT_OK')
  })

  it('uniquely places repeated /goal resume across tool-only turns, rejects non-end_turn or empty-reason verdicts, retains timed-out fork cleanups, and preserves custom replay metadata', () => {
    const providerModels = [{ id: 'vendor/a', label: 'Vendor A', description: null, efforts: [], isDefault: true }]
    const makeCfg = (model: string, mode: string) => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'vendor/a', name: 'Vendor A' }] },
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'Build' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] }
    ]
    const log: Array<{ dir: 'in' | 'out'; at: number; frame: unknown; ref?: string }> = []
    const drv = new OpenCodeAcp('stage-r13', { ...OPTIONS, providerModels })
    for (const f of drv.due()) { log.push({ dir: 'out', at: 1, frame: f }); drv.apply({ dir: 'out', at: 1, frame: f }) }
    const pushIn = (frame: unknown, at: number) => {
      const kept = drv.logged(frame)
      if (kept !== null) log.push({ dir: 'in', at, frame: kept })
      drv.apply({ dir: 'in', at, frame })
    }
    pushIn({ jsonrpc: '2.0', id: 'opencode-init', result: INITIALIZED }, 2)
    for (const f of drv.due()) { log.push({ dir: 'out', at: 2, frame: f }); drv.apply({ dir: 'out', at: 2, frame: f }) }
    pushIn({ jsonrpc: '2.0', id: 'opencode-auth', result: {} }, 3)
    for (const f of drv.due()) { log.push({ dir: 'out', at: 3, frame: f }); drv.apply({ dir: 'out', at: 3, frame: f }) }
    pushIn({ jsonrpc: '2.0', id: 'opencode-session', result: { sessionId: 'ses_r13', configOptions: makeCfg('vendor/a', 'build') } }, 4)

    // 1. Kickoff replies with msg_02, pauses, then TWO consecutive /goal resume turns emit ONLY tool calls (no assistant text reply):
    const sStart = drv.send('/goal 连续无文本恢复撤回测试')
    log.push({ dir: 'out', at: 5, frame: sStart.logged, ref: 'g-start' })
    drv.apply({ dir: 'out', at: 5, frame: sStart.logged, ref: 'g-start' })
    pushIn({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_r13', update: { sessionUpdate: 'agent_message_chunk', messageId: 'msg_02', content: { type: 'text', text: 'first reply' } } } }, 6)
    pushIn({ jsonrpc: '2.0', id: Request.parse(sStart.logged).id, result: { stopReason: 'cancelled' } }, 7)

    const sRes1 = drv.send('/goal resume')
    const wireRes1Text = z.object({ params: z.object({ prompt: z.array(z.object({ text: z.string() })) }) }).parse(sRes1.wire).params.prompt[0]!.text
    log.push({ dir: 'out', at: 8, frame: sRes1.logged, ref: 'g-res-1' })
    drv.apply({ dir: 'out', at: 8, frame: sRes1.logged, ref: 'g-res-1' })
    pushIn({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_r13', update: { sessionUpdate: 'tool_call', toolCallId: 'tc_r1', name: 'bash', status: 'completed' } } }, 9)
    pushIn({ jsonrpc: '2.0', id: Request.parse(sRes1.logged).id, result: { stopReason: 'cancelled' } }, 10)

    const sRes2 = drv.send('/goal resume')
    const wireRes2Text = z.object({ params: z.object({ prompt: z.array(z.object({ text: z.string() })) }) }).parse(sRes2.wire).params.prompt[0]!.text
    log.push({ dir: 'out', at: 11, frame: sRes2.logged, ref: 'g-res-2' })
    drv.apply({ dir: 'out', at: 11, frame: sRes2.logged, ref: 'g-res-2' })
    pushIn({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_r13', update: { sessionUpdate: 'tool_call', toolCallId: 'tc_r2', name: 'bash', status: 'completed' } } }, 12)
    pushIn({ jsonrpc: '2.0', id: Request.parse(sRes2.logged).id, result: { stopReason: 'cancelled' } }, 13)

    const openCodeUsers = [
      { id: 'msg_01', text: buildGoalKickoffPrompt('连续无文本恢复撤回测试', `stage-r13:${String(Request.parse(sStart.logged).id)}`) },
      { id: 'msg_03', text: wireRes1Text },
      { id: 'msg_06', text: wireRes2Text }
    ]
    const placementSchema = z.object({ text: z.string(), after: z.string().nullable(), reply: z.string().nullable(), expandedText: z.string().optional() })
    expect(placeMessage(openCodeUsers, placementSchema.parse(drv.rewindTarget('g-res-1')))).toBe('msg_03')
    expect(placeMessage(openCodeUsers, placementSchema.parse(drv.rewindTarget('g-res-2')))).toBe('msg_06')

    // Replay from ChatLog preserves exact placement of both /goal resume turns:
    const replayed = new OpenCodeAcp('stage-r13', { ...OPTIONS, providerModels })
    for (const entry of log) replayed.apply(entry)
    expect(placeMessage(openCodeUsers, placementSchema.parse(replayed.rewindTarget('g-res-1')))).toBe('msg_03')
    expect(placeMessage(openCodeUsers, placementSchema.parse(replayed.rewindTarget('g-res-2')))).toBe('msg_06')
    // Legacy untagged placement refuses ambiguous in-place rewind when multiple /goal resume messages share (after, reply):
    expect(placeMessage(openCodeUsers, { text: '/goal resume', after: 'msg_02', reply: null })).toBeNull()

    // 2. Judge rejects stopReason !== 'end_turn' (e.g. 'refusal') AND empty reason ("" / whitespace), and non-text chunks do not append or reset idle timer:
    const sRes3 = drv.send('/goal resume')
    drv.apply({ dir: 'out', at: 14, frame: sRes3.logged, ref: 'g-res-3' })
    receive(drv, { id: Request.parse(sRes3.logged).id, result: { stopReason: 'end_turn' } }, 15)
    const [jFork1] = due(drv)
    receive(drv, { id: jFork1!.id, result: { sessionId: 'ses_j_refusal', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 16)
    const [jReq1] = due(drv)
    // Image chunk with text field must be ignored by TextChunk:
    receive(drv, { method: 'session/update', params: { sessionId: 'ses_j_refusal', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', text: '{"verdict":"done","reason":"spoof"}' } } } }, 17)
    receive(drv, { method: 'session/update', params: { sessionId: 'ses_j_refusal', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"看似完成但被截断"}' } } } }, 18)
    // Judge returns stopReason: 'refusal' -> must NOT mark goal complete; retries attempt 2!
    receive(drv, { id: jReq1!.id, result: { stopReason: 'refusal' } }, 19)
    const [delRefusal] = due(drv)
    expect(delRefusal).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_j_refusal' } })
    receive(drv, { id: delRefusal!.id, result: {} }, 20)
    const [jFork2] = due(drv)
    receive(drv, { id: jFork2!.id, result: { sessionId: 'ses_j_empty_reason', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 21)
    const [jReq2] = due(drv)
    // Attempt 2 returns empty whitespace reason -> rejected, pauses goal with warning instead of completing!
    receive(drv, { method: 'session/update', params: { sessionId: 'ses_j_empty_reason', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"   "}' } } } }, 22)
    receive(drv, { id: jReq2!.id, result: { stopReason: 'end_turn' } }, 23)
    expect(drv.activity()).toBe('idle')
    expect(drv.sessionState()).toMatchObject({
      status: 'paused',
      pendingCleanupSessionIds: ['ses_j_empty_reason']
    })

    // 3. session/delete timeout does NOT drop unconfirmed fork ID from sessionState(); reopening retries session/delete:
    due(drv) // sends session/delete for ses_j_empty_reason at t=0 -> let's stamp at=100 via manual apply
    const timeoutCleanupDrv = new OpenCodeAcp('stage-to-keep', { ...OPTIONS, providerModels })
    due(timeoutCleanupDrv)
    receive(timeoutCleanupDrv, { id: 'opencode-init', result: INITIALIZED })
    due(timeoutCleanupDrv)
    receive(timeoutCleanupDrv, { id: 'opencode-auth', result: {} })
    due(timeoutCleanupDrv)
    receive(timeoutCleanupDrv, { id: 'opencode-session', result: { sessionId: 'ses_tk', configOptions: makeCfg('vendor/a', 'build') } })
    const tkStart = timeoutCleanupDrv.send('/goal 保留超时未删分支')
    timeoutCleanupDrv.apply({ dir: 'out', at: 100, frame: tkStart.logged, ref: 'tk-1' })
    receive(timeoutCleanupDrv, { id: Request.parse(tkStart.logged).id, result: { stopReason: 'end_turn' } }, 110)
    const [tkFork] = timeoutCleanupDrv.due().map((f) => { timeoutCleanupDrv.apply({ dir: 'out', at: 120, frame: f }); return Request.parse(f) })
    receive(timeoutCleanupDrv, { id: tkFork!.id, result: { sessionId: 'ses_unconfirmed_del', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 130)
    const [tkJudge] = timeoutCleanupDrv.due().map((f) => { timeoutCleanupDrv.apply({ dir: 'out', at: 140, frame: f }); return Request.parse(f) })
    receive(timeoutCleanupDrv, { id: tkJudge!.id, result: { stopReason: 'max_tokens' } }, 150)
    const [tkDel] = timeoutCleanupDrv.due().map((f) => { timeoutCleanupDrv.apply({ dir: 'out', at: 160, frame: f }); return Request.parse(f) })
    expect(tkDel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_unconfirmed_del' } })
    // Timeout fires after 15_000ms without response:
    timeoutCleanupDrv.apply({ dir: 'note', at: 16_000, level: 'warning', text: 'tick' })
    const savedAfterDelTimeout = timeoutCleanupDrv.sessionState()
    expect(savedAfterDelTimeout).toMatchObject({
      status: 'paused',
      pendingCleanupSessionIds: ['ses_unconfirmed_del']
    })
    const reopenedAfterDelTimeout = new OpenCodeAcp('stage-to-keep-2', { ...OPTIONS, resume: 'ses_tk', providerModels })
    reopenedAfterDelTimeout.apply({ dir: 'driver', at: 16_010, state: savedAfterDelTimeout })
    due(reopenedAfterDelTimeout)
    receive(reopenedAfterDelTimeout, { id: 'opencode-init', result: INITIALIZED }, 16_020)
    due(reopenedAfterDelTimeout)
    receive(reopenedAfterDelTimeout, { id: 'opencode-auth', result: {} }, 16_030)
    due(reopenedAfterDelTimeout)
    receive(reopenedAfterDelTimeout, { id: 'opencode-session', result: { sessionId: 'ses_tk', configOptions: makeCfg('vendor/a', 'build') } }, 16_040)
    const [retriedDel] = due(reopenedAfterDelTimeout)
    expect(retriedDel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_unconfirmed_del' } })
    receive(reopenedAfterDelTimeout, { id: retriedDel!.id, result: {} }, 16_050)
    expect(reopenedAfterDelTimeout.sessionState()).not.toHaveProperty('pendingCleanupSessionIds')

    // 4. Mid-session/load restart preserves custom rawOutput.metadata fields alongside exitCode: 0:
    const metaLoad1 = new OpenCodeAcp('stage-meta-load', { ...OPTIONS, resume: 'ses_meta_load', providerModels })
    const metaLog: Array<{ dir: 'in' | 'out'; at: number; frame: unknown }> = []
    for (const f of metaLoad1.due()) { metaLog.push({ dir: 'out', at: 1, frame: f }); metaLoad1.apply({ dir: 'out', at: 1, frame: f }) }
    const initWithLoad = { ...INITIALIZED, agentCapabilities: { ...INITIALIZED.agentCapabilities, loadSession: true } }
    receive(metaLoad1, { id: 'opencode-init', result: initWithLoad }, 2)
    metaLog.push({ dir: 'in', at: 2, frame: { jsonrpc: '2.0', id: 'opencode-init', result: initWithLoad } })
    for (const f of metaLoad1.due()) { metaLog.push({ dir: 'out', at: 3, frame: f }); metaLoad1.apply({ dir: 'out', at: 3, frame: f }) }
    receive(metaLoad1, { id: 'opencode-auth', result: {} }, 4)
    metaLog.push({ dir: 'in', at: 4, frame: { jsonrpc: '2.0', id: 'opencode-auth', result: {} } })
    for (const f of metaLoad1.due()) { metaLog.push({ dir: 'out', at: 5, frame: f }); metaLoad1.apply({ dir: 'out', at: 5, frame: f }) }
    const customMetaFrame = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'ses_meta_load',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_custom_meta',
          name: 'custom_verify',
          status: 'completed',
          rawOutput: { metadata: { exitCode: 0, verify: 'EVIDENCE_ONLY_FIELD', passed: 7 } }
        }
      }
    }
    const loggedMetaChunk = metaLoad1.logged(customMetaFrame)
    expect(loggedMetaChunk).not.toBeNull()
    metaLog.push({ dir: 'in', at: 6, frame: loggedMetaChunk })

    const metaLoad2 = new OpenCodeAcp('stage-meta-load', { ...OPTIONS, resume: 'ses_meta_load', providerModels })
    for (const entry of metaLog) metaLoad2.apply(entry)
    receive(metaLoad2, { id: 'opencode-session', result: { sessionId: 'ses_meta_load', configOptions: makeCfg('vendor/a', 'build') } }, 7)
    const mGoal = metaLoad2.send('/goal 验证自定义元数据保留')
    metaLoad2.apply({ dir: 'out', at: 8, frame: mGoal.logged, ref: 'mg-1' })
    receive(metaLoad2, { id: Request.parse(mGoal.logged).id, result: { stopReason: 'end_turn' } }, 9)
    const [mFork] = due(metaLoad2)
    receive(metaLoad2, { id: mFork!.id, result: { sessionId: 'ses_m_rev', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 10)
    const [mJudge] = due(metaLoad2)
    const mJudgePrompt = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(mJudge!.params).prompt[0]!.text
    expect(mJudgePrompt).toContain('exitCode=0')
    expect(mJudgePrompt).toContain('EVIDENCE_ONLY_FIELD')
    expect(mJudgePrompt).toContain('"passed":7')

    // 5. Round 14/15 regressions:
    //    (a) Cross-stage /goal resume where BOTH stages send exact RPC ID opencode-prompt-1 never matches the earlier stage's message:
    const stageA = new OpenCodeAcp('stage-alpha', { ...OPTIONS, resume: 'ses_cross_stage', providerModels })
    stageA.apply({ dir: 'driver', at: 0, state: { id: 'goal:cross', objective: '跨阶段唯一定位', status: 'paused', rounds: 0, maxRounds: 50, stalls: 0 } })
    due(stageA)
    receive(stageA, { id: 'opencode-init', result: INITIALIZED }, 1)
    due(stageA)
    receive(stageA, { id: 'opencode-auth', result: {} }, 2)
    due(stageA)
    receive(stageA, { id: 'opencode-session', result: { sessionId: 'ses_cross_stage', configOptions: makeCfg('vendor/a', 'build') } }, 3)
    const saRes1 = stageA.send('/goal resume')
    expect(Request.parse(saRes1.logged).id).toBe('opencode-prompt-1')
    const saRes1Wire = z.object({ params: z.object({ prompt: z.array(z.object({ text: z.string() })) }) }).parse(saRes1.wire).params.prompt[0]!.text
    stageA.apply({ dir: 'out', at: 4, frame: saRes1.logged, ref: 'sa-1' })
    receive(stageA, { id: 'opencode-prompt-1', result: { stopReason: 'cancelled' } }, 5)
    const savedCross = stageA.sessionState()

    const stageB = new OpenCodeAcp('stage-beta', { ...OPTIONS, resume: 'ses_cross_stage', providerModels })
    stageB.apply({ dir: 'driver', at: 6, state: savedCross })
    due(stageB)
    receive(stageB, { id: 'opencode-init', result: INITIALIZED }, 7)
    due(stageB)
    receive(stageB, { id: 'opencode-auth', result: {} }, 8)
    due(stageB)
    receive(stageB, { id: 'opencode-session', result: { sessionId: 'ses_cross_stage', configOptions: makeCfg('vendor/a', 'build') } }, 9)
    const sbRes1 = stageB.send('/goal resume')
    expect(Request.parse(sbRes1.logged).id).toBe('opencode-prompt-1')
    stageB.apply({ dir: 'out', at: 10, frame: sbRes1.logged, ref: 'sb-1' })
    expect(placeMessage([{ id: 'msg_01', text: saRes1Wire }], placementSchema.parse(stageB.rewindTarget('sb-1')))).toBeNull()

    //    (b) Tool replay preserves custom metadata even when rawOutput exceeds 12,000 chars AND a follow-up frame updates only content:
    const bothMetaDrv = new OpenCodeAcp('stage-both-meta', { ...OPTIONS, resume: 'ses_both_meta', providerModels })
    const bothLog: Array<{ dir: 'in' | 'out'; at: number; frame: unknown }> = []
    for (const f of bothMetaDrv.due()) { bothLog.push({ dir: 'out', at: 1, frame: f }); bothMetaDrv.apply({ dir: 'out', at: 1, frame: f }) }
    receive(bothMetaDrv, { id: 'opencode-init', result: initWithLoad }, 2)
    bothLog.push({ dir: 'in', at: 2, frame: { jsonrpc: '2.0', id: 'opencode-init', result: initWithLoad } })
    for (const f of bothMetaDrv.due()) { bothLog.push({ dir: 'out', at: 3, frame: f }); bothMetaDrv.apply({ dir: 'out', at: 3, frame: f }) }
    receive(bothMetaDrv, { id: 'opencode-auth', result: {} }, 4)
    bothLog.push({ dir: 'in', at: 4, frame: { jsonrpc: '2.0', id: 'opencode-auth', result: {} } })
    for (const f of bothMetaDrv.due()) { bothLog.push({ dir: 'out', at: 5, frame: f }); bothMetaDrv.apply({ dir: 'out', at: 5, frame: f }) }
    const bothChunk1 = bothMetaDrv.logged({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'ses_both_meta',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_both',
          name: 'bash',
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: 'INITIAL_CONTENT' } }],
          rawOutput: { output: 'X'.repeat(15_000), metadata: { exitCode: 0, verify: 'COEXIST_META_FIELD', count: 9 } }
        }
      }
    })
    const bothChunk2 = bothMetaDrv.logged({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'ses_both_meta',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_both',
          name: 'bash',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'STDOUT_TEXT_PRESENT' } }]
        }
      }
    })
    bothLog.push({ dir: 'in', at: 6, frame: bothChunk1 })
    bothLog.push({ dir: 'in', at: 6.5, frame: bothChunk2 })
    const bothMetaRestarted = new OpenCodeAcp('stage-both-meta', { ...OPTIONS, resume: 'ses_both_meta', providerModels })
    for (const entry of bothLog) bothMetaRestarted.apply(entry)
    receive(bothMetaRestarted, { id: 'opencode-session', result: { sessionId: 'ses_both_meta', configOptions: makeCfg('vendor/a', 'build') } }, 7)
    const bmGoal = bothMetaRestarted.send('/goal 验证长输出与分帧更新下元数据保留')
    bothMetaRestarted.apply({ dir: 'out', at: 8, frame: bmGoal.logged, ref: 'bm-1' })
    receive(bothMetaRestarted, { id: Request.parse(bmGoal.logged).id, result: { stopReason: 'end_turn' } }, 9)
    const [bmFork] = due(bothMetaRestarted)
    receive(bothMetaRestarted, { id: bmFork!.id, result: { sessionId: 'ses_bm_rev', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 10)
    const [bmJudge] = due(bothMetaRestarted)
    const bmPrompt = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(bmJudge!.params).prompt[0]!.text
    expect(bmPrompt).toContain('STDOUT_TEXT_PRESENT')
    expect(bmPrompt).toContain('COEXIST_META_FIELD')

    //    (c) After session/delete timeout (with zero late response), /goal resume immediately re-emits session/delete and restores review even when end_turn arrives BEFORE session/delete answers:
    const tkRes = timeoutCleanupDrv.send('/goal resume')
    timeoutCleanupDrv.apply({ dir: 'out', at: 16_600, frame: tkRes.logged, ref: 'tk-2' })
    const [tkRetriedDel] = timeoutCleanupDrv.due().map((f) => {
      timeoutCleanupDrv.apply({ dir: 'out', at: 16_610, frame: f })
      return Request.parse(f)
    })
    expect(tkRetriedDel).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_unconfirmed_del' } })
    // Work round finishes BEFORE session/delete responds — must wait for delete instead of pausing goal:
    receive(timeoutCleanupDrv, { id: Request.parse(tkRes.logged).id, result: { stopReason: 'end_turn' } }, 16_650)
    expect(due(timeoutCleanupDrv)).toEqual([])
    expect(timeoutCleanupDrv.sessionState()).toMatchObject({ status: 'paused', objective: '保留超时未删分支' })
    expect(timeoutCleanupDrv.items.list().some((item) => item.kind === 'turn' && item.id === 'turn:tk-2')).toBe(false)
    // Once session/delete answers, review session creation immediately proceeds in the same turn:
    receive(timeoutCleanupDrv, { id: tkRetriedDel!.id, result: {} }, 16_700)
    const [tkRecoveredFork] = due(timeoutCleanupDrv)
    expect(tkRecoveredFork).toMatchObject({ method: 'session/new' })

    //    (d) mergeCutSessionState prioritizes new post-cutAt orphan IDs even when cutState already holds 32 older IDs:
    const old32 = Array.from({ length: 32 }, (_, idx) => `ses_old_${idx}`)
    const mergedFullCap = drv.mergeCutSessionState(
      { orphanCleanupSessionIds: old32 },
      { status: 'paused', id: 'g', objective: 'o', rounds: 1, maxRounds: 20, stalls: 0, pendingCleanupSessionIds: ['ses_post_cut_priority'] }
    )
    expect(mergedFullCap).toMatchObject({
      orphanCleanupSessionIds: expect.arrayContaining(['ses_post_cut_priority'])
    })

    //    (e) parseGoalVerdict rejects parallel, array-wrapped, object-wrapped, and any duplicate-key verdicts:
    expect(parseGoalVerdict('{"verdict":"done","reason":"ok"}\n{"verdict":"continue","reason":"   "}')).toBeNull()
    expect(parseGoalVerdict('{"verdict":"done","reason":"ok"}\n{\n  "verdict": "continue",\n  "reason": ""\n}')).toBeNull()
    expect(parseGoalVerdict('{"verdict":"done","reason":"ok","nested":{"verdict":"blocked","reason":"wait"}}')).toBeNull()
    expect(parseGoalVerdict('[{"verdict":"done","reason":"ok"}]')).toBeNull()
    expect(parseGoalVerdict('{"wrapper":{"verdict":"done","reason":"ok"}}')).toBeNull()
    expect(parseGoalVerdict('{"verdict":"blocked","reason":"ok","verdict":"done"}')).toBeNull()
    expect(parseGoalVerdict('{"verdict":"done","reason":"","reason":"ok"}')).toBeNull()
    expect(parseGoalVerdict('Note {step 1} [1]:\n{\n  "verdict": "done",\n  "reason": "single clean [2] verdict"\n}')).toEqual({
      verdict: 'done',
      reason: 'single clean [2] verdict'
    })

    //    (f) Live tool call with both content and rawOutput.metadata includes metadata in current-round judge evidence,
    //        review session syncs non-default thought_level variant, and in-turn /compact steer defers to round boundary:
    const variantCfgs = (modelVal: string, modeVal: string, variantVal: string) => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: modelVal,
        options: [
          { value: 'vendor/a', name: 'Vendor A' },
          { value: 'vendor/b', name: 'Vendor B' }
        ]
      },
      {
        id: 'thought_level',
        name: 'Variant',
        category: 'thought_level',
        type: 'select',
        currentValue: variantVal,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'custom-deep', name: 'Custom Deep' }
        ]
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: modeVal,
        options: [
          { value: 'build', name: 'Build' },
          { value: 'antumi-goal-review', name: 'Goal Review' }
        ]
      }
    ]
    const liveVarDrv = new OpenCodeAcp('stage-live-var', {
      ...OPTIONS,
      providerModels: [
        { id: 'vendor/a', label: 'Vendor A', description: null, efforts: ['low', 'custom-deep'], isDefault: true },
        { id: 'vendor/b', label: 'Vendor B', description: null, efforts: ['low', 'custom-deep'], isDefault: false }
      ]
    })
    const [lvInit] = due(liveVarDrv)
    receive(liveVarDrv, {
      id: lvInit!.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'opencode', version: '2.4.4' },
        agentCapabilities: { sessionCapabilities: { fork: {}, delete: {} } },
        _meta: { steering: { supported: true } },
        authMethods: [{ id: 'opencode-login' }]
      }
    }, 2)
    const [lvAuth] = due(liveVarDrv)
    receive(liveVarDrv, { id: lvAuth!.id, result: {} }, 4)
    const [lvOpen] = due(liveVarDrv)
    receive(liveVarDrv, { id: lvOpen!.id, result: { sessionId: 'ses_lv_main', configOptions: variantCfgs('vendor/b', 'build', 'custom-deep') } }, 6)

    const lvStart = liveVarDrv.send('/goal 验证实时工具元数据、variant 同步与工作轮次斜杠插话')
    liveVarDrv.apply({ dir: 'out', at: 7, frame: lvStart.logged, ref: 'lv-1' })

    // Steer /compact while main work round is running (goalStep === null) -> deferred via authenticate, NOT _session/steering:
    const lvCompactSteer = liveVarDrv.steer('/compact')
    expect(Request.parse(lvCompactSteer.wire)).toMatchObject({ method: 'authenticate' })
    liveVarDrv.apply({ dir: 'out', at: 8, frame: lvCompactSteer.logged, ref: 'lv-compact' })
    receive(liveVarDrv, { id: Request.parse(lvCompactSteer.wire).id, result: {} }, 9)

    // Emit live tool call carrying BOTH content text and structured rawOutput.metadata:
    receive(liveVarDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_lv_main',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_live_meta',
          name: 'bash',
          title: 'pnpm test',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: '测试已结束' } }],
          rawOutput: { exitCode: 0, metadata: { passed: 42, failed: 0, suite: 'LIVE_STRUCTURED_META' } }
        }
      }
    }, 10)

    // Work round ends: yields at boundary for queued /compact while keeping goal active!
    receive(liveVarDrv, { id: Request.parse(lvStart.logged).id, result: { stopReason: 'end_turn' } }, 11)
    expect(due(liveVarDrv)).toEqual([])
    const queuedCompact = liveVarDrv.queuedToSend()
    expect(queuedCompact).toMatchObject({ ref: 'lv-compact', text: '/compact' })
    const lvCompactSend = liveVarDrv.send(queuedCompact!.text)
    expect(Request.parse(lvCompactSend.wire)).toMatchObject({ method: 'session/prompt', params: { prompt: [{ type: 'text', text: '/compact' }] } })
    liveVarDrv.apply({ dir: 'out', at: 12, frame: lvCompactSend.logged, ref: queuedCompact!.ref })
    receive(liveVarDrv, { id: Request.parse(lvCompactSend.logged).id, result: { stopReason: 'end_turn' } }, 13)

    // After /compact completes, review session opens with default model 'vendor/a' and default variant 'low':
    const [lvFork] = due(liveVarDrv)
    expect(lvFork).toMatchObject({ method: 'session/new' })
    receive(liveVarDrv, { id: lvFork!.id, result: { sessionId: 'ses_lv_rev', configOptions: variantCfgs('vendor/a', 'build', 'low') } }, 15)

    // 1st config sets model -> 'vendor/b' (which starts at variant 'low'):
    const [lvCfgModel] = due(liveVarDrv)
    expect(lvCfgModel).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_lv_rev', configId: 'model', value: 'vendor/b' } })
    receive(liveVarDrv, { id: lvCfgModel!.id, result: { configOptions: variantCfgs('vendor/b', 'build', 'low') } }, 17)

    // 2nd config sets thought_level -> 'custom-deep':
    const [lvCfgVariant] = due(liveVarDrv)
    expect(lvCfgVariant).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_lv_rev', configId: 'thought_level', value: 'custom-deep' } })
    receive(liveVarDrv, { id: lvCfgVariant!.id, result: { configOptions: variantCfgs('vendor/b', 'build', 'custom-deep') } }, 19)

    // 3rd config sets mode -> 'antumi-goal-review':
    const [lvCfgMode] = due(liveVarDrv)
    expect(lvCfgMode).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 'ses_lv_rev', configId: 'mode', value: 'antumi-goal-review' } })
    receive(liveVarDrv, { id: lvCfgMode!.id, result: { configOptions: variantCfgs('vendor/b', 'antumi-goal-review', 'custom-deep') } }, 21)

    // Judge prompt includes BOTH content text ('测试已结束') AND live structured metadata ('LIVE_STRUCTURED_META'):
    const [lvJudge] = due(liveVarDrv)
    expect(lvJudge).toMatchObject({ method: 'session/prompt', params: { sessionId: 'ses_lv_rev' } })
    const lvJudgeText = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(lvJudge!.params).prompt[0]!.text
    expect(lvJudgeText).toContain('测试已结束')
    expect(lvJudgeText).toContain('LIVE_STRUCTURED_META')
  })

  it('pauses on non-/compact custom slash commands, refreshes judge idle timer on agent_thought_chunk, recovers permanently unresponded session/new on resume, rejects malformed/duplicate-key verdicts, merges split tool metadata, and preserves /COMPACT rewind placement', () => {
    // 1. parseGoalVerdict rejects unclosed outer JSON containers and duplicate keys overwriting nested verdict objects:
    expect(parseGoalVerdict('[{"verdict":"done","reason":"unclosed array"}')).toBeNull()
    expect(parseGoalVerdict('{"wrapper":{"verdict":"done","reason":"unclosed outer object"}')).toBeNull()
    expect(
      parseGoalVerdict('{"a":{"verdict":"blocked","reason":"stop"},"a":1}\n{"verdict":"done","reason":"slipped"}')
    ).toBeNull()
    expect(
      parseGoalVerdict('{"a":0,"a":{"verdict":"blocked","reason":"stop"},"a":1}\n{"verdict":"done","reason":"slipped"}')
    ).toBeNull()
    expect(parseGoalVerdict('{"a":{"verdict":"done","reason":"dup"},"a":1}')).toBeNull()
    expect(parseGoalVerdict('{"verdict":"done","reason":"clean"}')).toEqual({ verdict: 'done', reason: 'clean' })

    // 2. Case-sensitive /compact rewind placement: uppercase /COMPACT is a normal user message in OpenCode v2.4.4!
    expect(
      placeMessage(
        [{ id: 'msg_upper_1', text: '/COMPACT' }],
        { text: '/COMPACT', after: null, reply: null }
      )
    ).toBe('msg_upper_1')
    expect(
      placeMessage(
        [{ id: 'msg_lower_1', text: 'anything' }],
        { text: '/compact', after: null, reply: null }
      )
    ).toBeNull()

    // 3. Custom slash command (/my-cmd) pauses active /goal on end_turn admission instead of prematurely judging,
    //    AND /goal resume rejects upfront on disallowed model without calling the provider:
    const providerModels = [{ id: 'vendor/a', label: 'Vendor A', description: null, efforts: [], isDefault: true }]
    const makeCfg = (model: string, mode: string) => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: mode,
        options: [
          { value: 'build', name: 'build' },
          { value: 'antumi-goal-review', name: 'antumi-goal-review' }
        ]
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'vendor/a', name: 'Vendor A' },
          { value: 'vendor/disallowed', name: 'Vendor Disallowed' }
        ]
      }
    ]
    const cmdDrv = new OpenCodeAcp('stage-cmd-pause', { ...OPTIONS, providerModels })
    due(cmdDrv)
    receive(cmdDrv, { id: 'opencode-init', result: { ...INITIALIZED, _meta: { steering: { supported: true } } } })
    due(cmdDrv)
    receive(cmdDrv, { id: 'opencode-auth', result: {} })
    due(cmdDrv)
    receive(cmdDrv, { id: 'opencode-session', result: { sessionId: 'ses_cmd', configOptions: makeCfg('vendor/a', 'build') } })

    const csStart = cmdDrv.send('/goal 完成构建并在自定义命令后安全暂停')
    cmdDrv.apply({ dir: 'out', at: 10, frame: csStart.logged, ref: 'cs-1' })
    // Queue custom slash command /deploy-preview during work round:
    const csSteer = cmdDrv.steer('/deploy-preview')
    cmdDrv.apply({ dir: 'out', at: 11, frame: csSteer.logged, ref: 'cs-slash' })
    receive(cmdDrv, { id: Request.parse(csSteer.wire).id, result: {} }, 12)
    receive(cmdDrv, { id: Request.parse(csStart.logged).id, result: { stopReason: 'end_turn' } }, 13)
    expect(due(cmdDrv)).toEqual([])
    const queuedCustom = cmdDrv.queuedToSend()
    expect(queuedCustom).toMatchObject({ text: '/deploy-preview' })

    const csCustomSend = cmdDrv.send(queuedCustom!.text)
    cmdDrv.apply({ dir: 'out', at: 14, frame: csCustomSend.logged, ref: queuedCustom!.ref })
    // OpenCode returns end_turn upon session.command admission -> goal pauses cleanly with ZERO review fork created!
    receive(cmdDrv, { id: Request.parse(csCustomSend.logged).id, result: { stopReason: 'end_turn' } }, 15)
    expect(due(cmdDrv)).toEqual([])
    expect(Reflect.get(cmdDrv, 'goal')).toMatchObject({ status: 'paused' })

    // If custom command switched session model to 'vendor/disallowed', /goal resume is blocked upfront before session/prompt:
    receive(cmdDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_cmd', update: { sessionUpdate: 'config_option_update', configOptions: makeCfg('vendor/disallowed', 'build') } }
    }, 16)
    const blockedResume = cmdDrv.send('/goal resume')
    expect(Request.parse(blockedResume.wire)).toMatchObject({ method: 'authenticate' })
    cmdDrv.apply({ dir: 'out', at: 17, frame: blockedResume.logged, ref: 'cs-blocked-resume' })
    receive(cmdDrv, { id: Request.parse(blockedResume.wire).id, result: {} }, 18)
    expect(items(cmdDrv, 'turn').at(-1)).toMatchObject({ state: 'failed' })

    // Switch back to allowed 'vendor/a' -> /goal resume proceeds!
    receive(cmdDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_cmd', update: { sessionUpdate: 'config_option_update', configOptions: makeCfg('vendor/a', 'build') } }
    }, 19)
    const okResume = cmdDrv.send('/goal resume')
    expect(Request.parse(okResume.wire)).toMatchObject({ method: 'session/prompt' })

    // 4. Permanently unresponded session/new recovers on /goal resume (and wedged 2x timeout blocks further wasted model turns),
    //    judge idle timer refreshes on agent_thought_chunk up to 180s cap, multi-frame tool metadata merges, and session/load multi-round USD delta is recorded!
    const permDrv = new OpenCodeAcp('stage-perm-create', { ...OPTIONS, resume: 'ses_reloaded' })
    due(permDrv)
    receive(permDrv, { id: 'opencode-init', result: INITIALIZED })
    due(permDrv)
    receive(permDrv, { id: 'opencode-auth', result: {} })
    due(permDrv)
    receive(permDrv, { id: 'opencode-session', result: { sessionId: 'ses_reloaded', configOptions: makeCfg('vendor/a', 'build') } })

    const pmStart = permDrv.send('/goal 永不回包恢复与长推理保活验证')
    permDrv.apply({ dir: 'out', at: 100, frame: pmStart.logged, ref: 'pm-1' })
    // Split tool metadata across 2 frames: frame 1 has passedCount=19, frame 2 has finalStatus='green'
    receive(permDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_reloaded',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_split',
          name: 'bash',
          title: 'vitest',
          status: 'in_progress',
          rawOutput: { metadata: { passedCount: 19 } }
        }
      }
    }, 105)
    receive(permDrv, {
      method: 'session/update',
      params: {
        sessionId: 'ses_reloaded',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_split',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'suite finished' } }],
          rawOutput: { exitCode: 0, metadata: { finalStatus: 'SPLIT_FINAL_GREEN' } }
        }
      }
    }, 106)
    receive(permDrv, { id: Request.parse(pmStart.logged).id, result: { stopReason: 'end_turn' } }, 110)

    // 1st session/new (pmFork1) NEVER responds -> times out at t = 15_200:
    const [pmFork1] = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 120, frame: f }); return Request.parse(f) })
    permDrv.apply({ dir: 'note', at: 15_200, level: 'warning', text: 'timeout 1' })
    expect(permDrv.activity()).toBe('idle')

    // /goal resume runs WITHOUT pmFork1 ever replying: retires pmFork1, opens pmFork2, and keeps judge alive via agent_thought_chunk past 60s!
    const pmResume = permDrv.send('/goal resume')
    permDrv.apply({ dir: 'out', at: 16_000, frame: pmResume.logged, ref: 'pm-2' })
    // Report session/load first cumulative cost ($1.00) on round 1:
    receive(permDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_reloaded', update: { sessionUpdate: 'usage_update', cost: { amount: 1.0, currency: 'USD' } } }
    }, 16_005)
    receive(permDrv, { id: Request.parse(pmResume.logged).id, result: { stopReason: 'end_turn' } }, 16_010)
    const [pmFork2] = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 16_020, frame: f }); return Request.parse(f) })
    expect(pmFork2).toMatchObject({ method: 'session/new' })
    receive(permDrv, { id: pmFork2!.id, result: { sessionId: 'ses_pm_rev2', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 16_030)
    const [pmJudge2] = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 16_040, frame: f }); return Request.parse(f) })
    const pmJudge2Text = z.object({ prompt: z.array(z.object({ text: z.string() })) }).parse(pmJudge2!.params).prompt[0]!.text
    expect(pmJudge2Text).toContain('"passedCount":19')
    expect(pmJudge2Text).toContain('SPLIT_FINAL_GREEN')

    // Judge streams agent_thought_chunk at t = 65_000 (49s) and t = 110_000 (94s > 60s idle limit, < 180s total cap!):
    receive(permDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_pm_rev2', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'deep reasoning 1...' } } }
    }, 65_000)
    expect(permDrv.wakeNote(77_000)).toBeNull()
    receive(permDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_pm_rev2', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'deep reasoning 2...' } } }
    }, 110_000)
    expect(permDrv.wakeNote(150_000)).toBeNull()

    // Judge returns continue -> Round 2 runs and reports cumulative cost $1.35 ($0.35 delta preserved on session/load!):
    receive(permDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_pm_rev2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"continue","reason":"再补一步"}' } } }
    }, 155_000)
    receive(permDrv, { id: pmJudge2!.id, result: { stopReason: 'end_turn' } }, 155_010)
    const afterJudge2 = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 155_020, frame: f }); return Request.parse(f) })
    const delRev2 = afterJudge2.find((f) => f.method === 'session/delete')!
    const contPrompt2 = afterJudge2.find((f) => f.method === 'session/prompt')!
    receive(permDrv, { id: delRev2.id, result: {} }, 155_025)
    receive(permDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_reloaded', update: { sessionUpdate: 'usage_update', cost: { amount: 1.35, currency: 'USD' } } }
    }, 155_030)
    receive(permDrv, { id: contPrompt2.id, result: { stopReason: 'end_turn' } }, 155_040)

    const [pmFork3] = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 155_050, frame: f }); return Request.parse(f) })
    receive(permDrv, { id: pmFork3!.id, result: { sessionId: 'ses_pm_rev3', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 155_060)
    const [pmJudge3] = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 155_070, frame: f }); return Request.parse(f) })
    receive(permDrv, {
      method: 'session/update',
      params: { sessionId: 'ses_pm_rev3', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"done","reason":"全部完成"}' } } }
    }, 155_080)
    receive(permDrv, { id: pmJudge3!.id, result: { stopReason: 'end_turn' } }, 155_090)
    const [delRev3] = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 155_095, frame: f }); return Request.parse(f) })
    receive(permDrv, { id: delRev3!.id, result: {} }, 155_100)

    // Even if pmFork1 arrives VERY late now, it is still recognized via retiredTimedOutReviewCreates and immediately deleted:
    receive(permDrv, { id: pmFork1!.id, result: { sessionId: 'ses_pm_very_late', configOptions: makeCfg('vendor/a', 'antumi-goal-review') } }, 155_200)
    const [delVeryLate] = permDrv.due().map((f) => { permDrv.apply({ dir: 'out', at: 155_201, frame: f }); return Request.parse(f) })
    expect(delVeryLate).toMatchObject({ method: 'session/delete', params: { sessionId: 'ses_pm_very_late' } })
    receive(permDrv, { id: delVeryLate!.id, result: {} }, 155_210)

    expect(Reflect.get(permDrv, 'goal')).toMatchObject({ status: 'complete', reason: '全部完成' })
    expect(items(permDrv, 'turn').at(-1)).toMatchObject({
      state: 'completed',
      metering: expect.objectContaining({ reportedCostUsd: 0.35 })
    })
  })
})

