import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AttachmentStore } from '../../attachment-store'
import { CredentialStore } from '../../credential-store'
import { ConversationService } from '../../conversation-service'
import { ConversationStore } from '../../conversation-store'
import { fakeChatDaemon } from '../../fake-chat-agent'
import { ModelProviderStore } from '../../model-providers'
import { ProjectRegistry } from '../../project-registry'
import { TaskStore } from '../../task-store'
import { writePrivateJson } from '@antumi/protocol/node'
import { NO_FILES_TO_REWIND } from '../../chat-driver'
import { opencodeApi } from './opencode-cli'

vi.mock('./opencode-cli', async (original) => ({ ...await original<object>(), requireOpenCode: vi.fn(async () => '/fake/opencode'), opencodeCatalog: vi.fn(async () => null), opencodeApi: vi.fn() }))
const Frame = z.looseObject({ id: z.union([z.number(), z.string()]).optional(), method: z.string().optional(), params: z.unknown().optional() })
const configOptions = [{ id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'antumi-auto', name: 'antumi-auto' }, { value: 'plan', name: 'Plan' }, { value: 'antumi-readonly', name: 'antumi-readonly' }, { value: 'antumi-goal-review', name: 'antumi-goal-review' }] }]
let root: string
let tasks: TaskStore
let store: ConversationStore
let projects: ProjectRegistry
let service: ConversationService
let daemon: ReturnType<typeof fakeChatDaemon>
let sessions: number
// What the fake OpenCode keeps of each session: its user messages as they came over the wire (the
// start note ahead of the first), each answered by a message of its own with the next id.
let kept: Map<string, Array<{ id: string; text: string }>>
let messages: number
let files: Array<{ file: string; additions: number; deletions: number }>
let customWrite: ((sessionId: string, frame: z.infer<typeof Frame>) => boolean) | null
const api = vi.mocked(opencodeApi)
const id = (n: number) => `msg_${String(n).padStart(3, '0')}`
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'antumi-opencode-conversation-'))
  const database = path.join(root, 'antumi.db')
  tasks = new TaskStore(database); store = new ConversationStore(database); projects = new ProjectRegistry(database)
  mkdirSync(path.join(root, 'attachments'))
  sessions = 0
  kept = new Map()
  messages = 0
  files = [{ file: 'a.txt', additions: 1, deletions: 1 }]
  customWrite = null
  api.mockReset()
  api.mockImplementation(async (method, url, _cwd, body) => {
    const [, session, rest] = /^\/api\/session\/([^/]+)\/([^?]+)/.exec(url) ?? []
    const users = kept.get(session ?? '') ?? []
    if (method === 'GET' && rest === 'message') return { data: users.map((user) => ({ ...user, type: 'user' })), cursor: { previous: null, next: null } }
    if (method === 'GET' && rest === 'diff') return { data: files.map((file) => ({ ...file, patch: '', status: 'modified' })) }
    if (method === 'POST' && rest === 'revert/stage') return { data: { ...z.object({ messageID: z.string() }).parse(body), files: z.object({ files: z.boolean() }).parse(body).files ? files : [] } }
    if (method === 'POST' && rest === 'revert/commit') {
      const staged = api.mock.calls.findLast(([verb, path]) => verb === 'POST' && path.endsWith('/revert/stage'))
      const from = z.object({ messageID: z.string() }).parse(staged?.[3]).messageID
      kept.set(session ?? '', users.filter((user) => user.id < from))
      return null
    }
    throw new Error(`unexpected ${method} ${url}`)
  })
  daemon = fakeChatDaemon()
  service = new ConversationService(store, daemon, path.join(root, 'sessions'), () => {}, projects, new AttachmentStore(path.join(root, 'attachments')), (id) => ({ command: 'node', args: ['mcp', '--conversation', id] }))
  daemon.deliver = (event) => {
    if (event.event === 'data') service.handleData(event)
    else if (event.event === 'exit') service.handleExit(event.sessionId, event.exitCode)
    else service.handleStderr(event.sessionId, event.data)
  }
  const request = daemon.request
  daemon.request = async (method, params) => {
    const result = await request(method, params)
    // OpenCode loads Antumi's MCP server from its config, which reports once it has the tools.
    if (method === 'spawnPipe') {
      const { env } = z.object({ env: z.record(z.string(), z.string()) }).parse(params)
      const config = z.object({ mcp: z.object({ servers: z.object({ antumi: z.object({ command: z.array(z.string()) }) }) }) }).parse(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}'))
      const command = config.mcp.servers.antumi.command
      await writePrivateJson(command[command.indexOf('--ready-file') + 1]!, { ready: true })
    }
    if (method !== 'write') return result
    const write = z.object({ sessionId: z.string(), data: z.string() }).parse(params)
    for (const line of write.data.split('\n').filter(Boolean)) {
      const frame = Frame.parse(JSON.parse(line))
      if (customWrite?.(write.sessionId, frame)) continue
      const reply = (body: unknown) => queueMicrotask(() => daemon.emit(write.sessionId, { id: frame.id, result: body }))
      if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, fork: {} } }, authMethods: [{ id: 'opencode-login' }] })
      else if (frame.method === 'authenticate') reply({})
      else if (frame.method === 'session/new' || frame.method === 'session/fork') reply({ sessionId: `ses_${++sessions}`, configOptions })
      else if (frame.method === 'session/load') reply({ configOptions })
      else if (frame.method === 'session/delete') reply({})
      else if (frame.method === 'session/set_config_option') reply({ configOptions })
      else if (frame.method === 'session/prompt') {
        const prompt = z.object({ sessionId: z.string(), prompt: z.array(z.object({ text: z.string() })) }).parse(frame.params)
        const text = prompt.prompt.map((part) => part.text).join('')
        kept.set(prompt.sessionId, [...kept.get(prompt.sessionId) ?? [], { id: id(++messages), text }])
        const reply = id(++messages)
        queueMicrotask(() => {
          daemon.emit(write.sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: reply, content: { type: 'text', text: `echo: ${prompt.prompt.at(-1)?.text}` } } } })
          daemon.emit(write.sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
        })
      }
    }
    return result
  }
})

afterEach(() => { projects.close(); store.close(); tasks.close(); rmSync(root, { recursive: true, force: true }) })

const opened = (sessionId: string) => daemon.written(sessionId).map((frame) => Frame.parse(frame)).filter((frame) => ['session/new', 'session/load', 'session/fork'].includes(frame.method ?? ''))
const turns = (id: string) => service.chatPage(id).items.filter((item) => item.kind === 'turn')

async function twoTurns(): Promise<string> {
  const created = await service.create('opencode', [])
  await service.send(created.id, 'first'); await settle()
  await service.send(created.id, 'second'); await settle()
  expect(turns(created.id)).toHaveLength(2)
  return created.id
}

it('starts OpenCode with the agents Antumi adds and its MCP server, reporting once listed, in its environment', async () => {
  await service.create('opencode', [])
  const env = z.object({ env: z.record(z.string(), z.string()) }).parse(daemon.spawns[0]).env
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}')
  expect(config.agents).toHaveProperty('antumi-readonly')
  expect(config.mcp.servers.antumi).toMatchObject({ codemode: false, command: expect.arrayContaining(['--ready-on-list']) })
})

it('names Antumi\'s tools in its start note as OpenCode lists them, server name first', async () => {
  service.setDelegationAvailable(() => true)
  const created = await service.create('opencode', [])
  await service.send(created.id, 'who can help?'); await settle()
  const note = kept.get('ses_1')![0]!.text
  for (const tool of ['antumi_agent_list', 'antumi_agent_dispatch', 'antumi_agent_status', 'antumi_team_list', 'antumi_team_dispatch']) {
    expect(note).toContain(`antumi_${tool}`)
    expect(note).not.toMatch(new RegExp(`(?<!antumi_)${tool}`))
  }
})

it('forks its session whole from the latest turn, which then holds all the fork shows', async () => {
  const source = await twoTurns()
  const last = turns(source).at(-1)!
  const forked = await service.fork(source, last.stageId, last.id)
  await settle()
  expect(opened('pipe-2')).toEqual([expect.objectContaining({ method: 'session/fork', params: expect.objectContaining({ sessionId: 'ses_1' }) })])
  expect(service.stages(forked.id).at(-1)?.providerSessionId).toBe('ses_2')
})

it('starts a fork from an earlier turn afresh, with the chat up to it as a handoff', async () => {
  const source = await twoTurns()
  const first = turns(source)[0]!
  await service.fork(source, first.stageId, first.id)
  await settle()
  expect(opened('pipe-2')).toEqual([expect.objectContaining({ method: 'session/new' })])
})

it('starts a fork from before the latest message afresh: the session holds what came after', async () => {
  const source = await twoTurns()
  const said = service.chatPage(source).items.filter((item) => item.kind === 'user').at(-1)!
  await service.fork(source, said.stageId, said.id)
  await settle()
  expect(opened('pipe-2')).toEqual([expect.objectContaining({ method: 'session/new' })])
})

const userTexts = (conversation: string) => service.chatPage(conversation).items.flatMap((item) => (item.kind === 'user' ? [item.text] : []))
const userItem = (conversation: string, text: string) => service.chatPage(conversation).items.find((item) => item.kind === 'user' && item.text === text)!
const notices = (conversation: string) => service.chatPage(conversation).items.flatMap((item) => (item.kind === 'notice' ? [item.text] : []))

it('edits a message where it is: its session taken back with the files once its process has stopped, then resumed with the edit', async () => {
  const source = await twoTurns()
  const second = userItem(source, 'second')
  expect(await service.rewindCheck(source, second.stageId, second.id)).toEqual({ inPlace: true, reason: null, files: true, preview: { canRewind: true, files: [expect.stringMatching(/a\.txt$/)], insertions: 1, deletions: 1, error: null } })
  expect(api.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  expect(api.mock.calls.at(-1)?.[1]).toBe('/api/session/ses_1/diff?from=msg_003')

  const running: Array<string | null> = []
  api.mockImplementation(((wrapped) => async (...args: Parameters<typeof opencodeApi>) => { running.push(service.get(source).sessionId); return wrapped(...args) })(api.getMockImplementation()!))
  await service.rewind(source, second.stageId, second.id, 'second, better', [], undefined, true)
  await settle()
  expect(api.mock.calls.filter(([method]) => method === 'POST')).toEqual([
    ['POST', '/api/session/ses_1/revert/stage', expect.any(String), { messageID: 'msg_003', files: true }],
    ['POST', '/api/session/ses_1/revert/commit', expect.any(String)]
  ])
  expect(running.every((sessionId) => sessionId === null)).toBe(true)
  // The same OpenCode session goes on, holding the first message and the edit.
  expect(opened('pipe-2')).toEqual([expect.objectContaining({ method: 'session/load', params: expect.objectContaining({ sessionId: 'ses_1' }) })])
  expect(kept.get('ses_1')?.map((user) => user.text.split('\n\n').at(-1))).toEqual(['first', 'second, better'])
  expect(userTexts(source)).toEqual(['first', 'second, better'])
  expect(service.chatPage(source).items.flatMap((item) => (item.kind === 'assistant' ? [item.text.split('\n\n').at(-1)] : []))).toEqual(['first', 'second, better'])
  expect(notices(source)).toContain('已撤回 1 个文件的改动')
  expect(store.list()).toHaveLength(1)
})

it('edits the first message, sent with Antumi\'s note ahead of it, and the session alone where the files are left', async () => {
  const source = await twoTurns()
  const first = userItem(source, 'first')
  expect(kept.get('ses_1')?.[0]?.text).toMatch(/\n\nfirst$/)
  await service.rewind(source, first.stageId, first.id, 'first, better')
  await settle()
  expect(api.mock.calls.find(([method]) => method === 'POST')).toEqual(['POST', '/api/session/ses_1/revert/stage', expect.any(String), { messageID: 'msg_001', files: false }])
  expect(userTexts(source)).toEqual(['first, better'])
  expect(notices(source).some((text) => text.includes('撤回'))).toBe(false)
})

it('says so where there were no file changes to put back', async () => {
  const source = await twoTurns()
  files = []
  const second = userItem(source, 'second')
  expect((await service.rewindCheck(source, second.stageId, second.id)).preview).toMatchObject({ canRewind: true, files: [] })
  await service.rewind(source, second.stageId, second.id, 'again', [], undefined, true)
  await settle()
  expect(notices(source)).toContain(NO_FILES_TO_REWIND)
})

it('forks instead, saying why, where the message cannot be placed in its session', async () => {
  const source = await twoTurns()
  kept.set('ses_1', [{ id: 'msg_001', text: 'something else' }, { id: 'msg_003', text: 'and another' }])
  const second = userItem(source, 'second')
  // OpenCode forks its session only whole, which holds what came after the message.
  expect(await service.rewindCheck(source, second.stageId, second.id)).toEqual({ inPlace: false, reason: '没能在 OpenCode 的会话里对上这条消息', files: false, preview: null, forkHandoff: true })
  await expect(service.rewind(source, second.stageId, second.id, 'again')).rejects.toMatchObject({ reason: 'rewind-unsupported' })
  expect(userTexts(source)).toEqual(['first', 'second'])
  expect(api.mock.calls.some(([method]) => method === 'POST')).toBe(false)
})

it('leaves the chat as it was where OpenCode fails to take its session back', async () => {
  const source = await twoTurns()
  const second = userItem(source, 'second')
  const working = api.getMockImplementation()!
  api.mockImplementation(async (method, url, cwd, body) => (method === 'POST' ? Promise.reject(new Error('database is locked')) : working(method, url, cwd, body)))
  await expect(service.rewind(source, second.stageId, second.id, 'again')).rejects.toMatchObject({ reason: 'rewind-failed', message: 'OpenCode 没能回退会话：database is locked' })
  expect(userTexts(source)).toEqual(['first', 'second'])
  expect(service.get(source).sessionId).toBeNull()
})

it('executes /goal end-to-end on a third-party model provider and keeps in-place rewind working (#246)', async () => {
  const credentials = new CredentialStore(path.join(root, 'credentials.json'))
  await credentials.load()
  const providers = new ModelProviderStore(path.join(root, 'providers.json'), credentials)
  await providers.load()
  const savedProvider = await providers.save({
    id: null,
    name: 'ThirdParty Gateway',
    preset: 'custom',
    anthropic: null,
    openai: { chatUrl: 'https://api.thirdparty.example/v1', responsesUrl: null },
    agents: ['opencode'],
    models: [{ id: 'deepseek-v3', label: 'DeepSeek V3', contextWindow: 128000, maxOutput: 16384, efforts: ['low', 'high'], images: false }],
    defaultModel: 'deepseek-v3',
    smallModel: 'deepseek-v3',
    apiKey: 'sk-third-party-test'
  })
  service.setModelProviders(providers)

  const makeProviderConfigOptions = (variant = 'low') => [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: `antumi-${savedProvider.id}/deepseek-v3`, options: [{ value: `antumi-${savedProvider.id}/deepseek-v3`, name: 'DeepSeek V3' }] },
    { id: 'thought_level', name: 'Variant', category: 'thought_level', type: 'select', currentValue: variant, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    ...configOptions
  ]

  let judgeRound = 0
  const deletedSessions: string[] = []
  const sessionVariants = new Map<string, string>()
  const sessionModes = new Map<string, string>()
  const judgeObservedVariants: string[] = []
  customWrite = (sessionId, frame) => {
    const reply = (body: unknown) => queueMicrotask(() => daemon.emit(sessionId, { id: frame.id, result: body }))
    if (frame.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, fork: {}, delete: {} } }, authMethods: [{ id: 'opencode-login' }] })
      return true
    }
    if (frame.method === 'session/new' || frame.method === 'session/fork') {
      const openedSid = `ses_${++sessions}`
      sessionVariants.set(openedSid, 'low')
      sessionModes.set(openedSid, 'build')
      reply({ sessionId: openedSid, configOptions: makeProviderConfigOptions('low') })
      return true
    }
    if (frame.method === 'session/load') {
      reply({ configOptions: makeProviderConfigOptions(sessionVariants.get('ses_1') ?? 'high') })
      return true
    }
    if (frame.method === 'session/set_config_option') {
      const change = z.object({ sessionId: z.string(), configId: z.string(), value: z.string() }).parse(frame.params)
      if (change.configId === 'thought_level') sessionVariants.set(change.sessionId, change.value)
      if (change.configId === 'mode') sessionModes.set(change.sessionId, change.value)
      const currentVariant = sessionVariants.get(change.sessionId) ?? 'low'
      const currentMode = sessionModes.get(change.sessionId) ?? 'build'
      reply({
        configOptions: makeProviderConfigOptions(currentVariant).map((opt) =>
          opt.id === 'mode' ? { ...opt, currentValue: currentMode } : opt.id === change.configId ? { ...opt, currentValue: change.value } : opt
        )
      })
      return true
    }
    if (frame.method === 'session/delete') {
      deletedSessions.push(z.object({ sessionId: z.string() }).parse(frame.params).sessionId)
      reply({})
      return true
    }
    if (frame.method === 'session/prompt') {
      const prompt = z.object({ sessionId: z.string(), prompt: z.array(z.object({ text: z.string() })) }).parse(frame.params)
      const text = prompt.prompt.map((part) => part.text).join('')
      if (prompt.sessionId !== 'ses_1') {
        judgeObservedVariants.push(sessionVariants.get(prompt.sessionId) ?? 'unknown')
        judgeRound++
        const verdict = judgeRound === 1
          ? '{"verdict":"continue","reason":"请补充单测验证","next_step":"运行测试"}'
          : '{"verdict":"done","reason":"改造与测试均已完成"}'
        queueMicrotask(() => {
          daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: verdict } } } })
          daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
        })
        return true
      }
      kept.set(prompt.sessionId, [...kept.get(prompt.sessionId) ?? [], { id: id(++messages), text }])
      const msgId = id(++messages)
      queueMicrotask(() => {
        daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: `tool_${messages}`, name: 'shell', title: 'pnpm test', kind: 'execute', status: 'completed', rawInput: { command: 'pnpm test' } } } })
        daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: msgId, content: { type: 'text', text: `round-${judgeRound + 1}-done` } } } })
        daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
      })
      return true
    }
    return false
  }

  const created = await service.create('opencode', [], false, { modelProvider: savedProvider.id, effort: 'high' })
  await service.send(created.id, '/goal 完成第三方服务接口改造并运行测试')
  for (let tick = 0; tick < 20; tick++) await settle()

  expect(turns(created.id)).toEqual([expect.objectContaining({ state: 'completed', error: null })])
  expect(userTexts(created.id)).toEqual(['/goal 完成第三方服务接口改造并运行测试'])
  expect(service.chatPage(created.id).items.flatMap((item) => (item.kind === 'assistant' ? [item.text] : []))).toEqual(['round-1-done', 'round-2-done'])
  expect(notices(created.id)).toContain('目标已达成：改造与测试均已完成')
  expect(deletedSessions).toEqual(['ses_2', 'ses_3'])
  expect(judgeObservedVariants).toEqual(['high', 'high'])
  // Kickoff went out expanded rather than as raw /goal, so opencode acp never short-circuits on prompt.command.
  expect(kept.get('ses_1')?.[0]?.text).toContain('<untrusted_objective>\n完成第三方服务接口改造并运行测试\n</untrusted_objective>')

  // In-place rewind check still locates the /goal message cleanly.
  const goalUser = userItem(created.id, '/goal 完成第三方服务接口改造并运行测试')
  expect(await service.rewindCheck(created.id, goalUser.stageId, goalUser.id)).toMatchObject({ inPlace: true, reason: null })
})

it('preserves paused /goal state across process exit when reopening the same OpenCode session (#246)', async () => {
  const goalConfigOptions = [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'anthropic/claude-sonnet-5-5', options: [{ value: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }] },
    ...configOptions
  ]
  let judgeDone = false
  let crashMidJudge = true
  const deletedForkIds: string[] = []
  customWrite = (sessionId, frame) => {
    const reply = (body: unknown) => queueMicrotask(() => daemon.emit(sessionId, { id: frame.id, result: body }))
    if (frame.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, fork: {}, delete: {} } }, authMethods: [{ id: 'opencode-login' }] })
      return true
    }
    if (frame.method === 'session/new' || frame.method === 'session/fork') {
      reply({ sessionId: `ses_${++sessions}`, configOptions: goalConfigOptions })
      return true
    }
    if (frame.method === 'session/load' || frame.method === 'session/delete' || frame.method === 'authenticate') {
      if (frame.method === 'session/delete') {
        deletedForkIds.push(z.object({ sessionId: z.string() }).parse(frame.params).sessionId)
      }
      reply(frame.method === 'session/load' ? { configOptions: goalConfigOptions } : {})
      return true
    }
    if (frame.method === 'session/set_config_option') {
      const change = z.object({ configId: z.string(), value: z.string() }).parse(frame.params)
      reply({ configOptions: goalConfigOptions.map((opt) => opt.id === change.configId ? { ...opt, currentValue: change.value } : opt) })
      return true
    }
    if (frame.method === 'session/prompt') {
      const prompt = z.object({ sessionId: z.string(), prompt: z.array(z.object({ text: z.string() })) }).parse(frame.params)
      if (prompt.sessionId !== 'ses_1') {
        if (crashMidJudge) {
          crashMidJudge = false
          queueMicrotask(() => daemon.exit(sessionId, 1))
          return true
        }
        const verdict = judgeDone
          ? '{"verdict":"done","reason":"跨阶段恢复已完成"}'
          : '{"verdict":"blocked","reason":"等待用户确认"}'
        queueMicrotask(() => {
          daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: verdict } } } })
          daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
        })
        return true
      }
      kept.set(prompt.sessionId, [...kept.get(prompt.sessionId) ?? [], { id: id(++messages), text: prompt.prompt.map((part) => part.text).join('') }])
      const msgId = id(++messages)
      queueMicrotask(() => {
        daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: msgId, content: { type: 'text', text: judgeDone ? 'resumed-work' : 'initial-work' } } } })
        daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
      })
      return true
    }
    return false
  }

  const created = await service.create('opencode', [])
  await service.send(created.id, '/goal 跨进程恢复测试')
  for (let tick = 0; tick < 15; tick++) await settle()
  // Process crashed mid-judge while ses_2 was open!
  expect(service.get(created.id).sessionId).toBeNull()
  expect(deletedForkIds).toEqual([])

  judgeDone = true
  await service.continue(created.id)
  for (let tick = 0; tick < 10; tick++) await settle()
  // Reopening via service.continue() + restoreQueue() IMMEDIATELY deletes orphan ses_2 before any user message is sent!
  expect(deletedForkIds).toEqual(['ses_2'])

  await service.send(created.id, '/goal resume')
  for (let tick = 0; tick < 20; tick++) await settle()
  expect(notices(created.id)).toContain('目标已达成：跨阶段恢复已完成')
  expect(deletedForkIds).toEqual(['ses_2', 'ses_3'])
})

it('actively wakes via ChatHost timer after 15s when session/delete hangs with zero stdout frames (#246)', async () => {
  const goalConfigOptions = [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'anthropic/claude-sonnet-5-5', options: [{ value: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }] },
    ...configOptions
  ]
  let deleteRequests = 0
  let returnDoneVerdict = false
  customWrite = (sessionId, frame) => {
    const reply = (body: unknown) => queueMicrotask(() => daemon.emit(sessionId, { id: frame.id, result: body }))
    if (frame.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, fork: {}, delete: {} } }, authMethods: [{ id: 'opencode-login' }] })
      return true
    }
    if (frame.method === 'session/new') {
      reply({ sessionId: `ses_${++sessions}`, configOptions: goalConfigOptions })
      return true
    }
    if (frame.method === 'authenticate' || frame.method === 'session/set_config_option') {
      if (frame.method === 'session/set_config_option') {
        const change = z.object({ configId: z.string(), value: z.string() }).parse(frame.params)
        reply({ configOptions: goalConfigOptions.map((opt) => opt.id === change.configId ? { ...opt, currentValue: change.value } : opt) })
      } else {
        reply({})
      }
      return true
    }
    if (frame.method === 'session/delete') {
      deleteRequests++
      // Intentionally never reply to session/delete and emit zero stdout frames!
      return true
    }
    if (frame.method === 'session/prompt') {
      const prompt = z.object({ sessionId: z.string(), prompt: z.array(z.object({ text: z.string() })) }).parse(frame.params)
      if (prompt.sessionId !== 'ses_1' && prompt.sessionId !== 'ses_3') {
        const text = returnDoneVerdict ? '{"verdict":"done","reason":"完成"}' : 'unparseable verdict'
        queueMicrotask(() => {
          daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
          daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
        })
        return true
      }
      queueMicrotask(() => {
        daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: id(++messages), content: { type: 'text', text: 'work-done' } } } })
        daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
      })
      return true
    }
    return false
  }

  // Open both conversations before enabling fake timers so launch readiness completes on real FS/microtasks.
  const created = await service.create('opencode', [])
  const idleCase = await service.create('opencode', [])

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    // Subcase A: Open turn waiting for session/delete before retry attempt 2 actively settles after 15s!
    await service.send(created.id, '/goal 验证 15 秒无响应删除主动唤醒')
    await vi.advanceTimersByTimeAsync(100)
    expect(deleteRequests).toBe(1)
    expect(turns(created.id)).toEqual([])

    await vi.advanceTimersByTimeAsync(15_100)
    expect(turns(created.id)).toEqual([expect.objectContaining({ state: 'completed', error: null })])
    expect(notices(created.id).some((text) => text.includes('超时无响应'))).toBe(true)

    // Subcase B: Main turn already settled to idle (judge returned "done") while session/delete hangs — still wakes after 15s!
    returnDoneVerdict = true
    await service.send(idleCase.id, '/goal 验证空闲态 15 秒无响应删除清理')
    await vi.advanceTimersByTimeAsync(100)
    expect(turns(idleCase.id)).toEqual([expect.objectContaining({ state: 'completed', error: null })])
    expect(notices(idleCase.id).some((text) => text.includes('超时无响应'))).toBe(false)

    await vi.advanceTimersByTimeAsync(15_100)
    expect(notices(idleCase.id).some((text) => text.includes('超时无响应'))).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('immediately pumps session/delete and arms 15s timer on interrupt during review judge with zero stdout (#246)', async () => {
  const goalConfigOptions = [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'anthropic/claude-sonnet-5-5', options: [{ value: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }] },
    ...configOptions
  ]
  const deletedSessions: string[] = []
  let hangJudgePrompt = false
  customWrite = (sessionId, frame) => {
    const reply = (body: unknown) => queueMicrotask(() => daemon.emit(sessionId, { id: frame.id, result: body }))
    if (frame.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, fork: {}, delete: {} } }, authMethods: [{ id: 'opencode-login' }] })
      return true
    }
    if (frame.method === 'session/new') {
      reply({ sessionId: `ses_${++sessions}`, configOptions: goalConfigOptions })
      return true
    }
    if (frame.method === 'authenticate' || frame.method === 'session/set_config_option') {
      if (frame.method === 'session/set_config_option') {
        const change = z.object({ configId: z.string(), value: z.string() }).parse(frame.params)
        reply({ configOptions: goalConfigOptions.map((opt) => opt.id === change.configId ? { ...opt, currentValue: change.value } : opt) })
      } else {
        reply({})
      }
      return true
    }
    if (frame.method === 'session/cancel') {
      // Zero stdout emitted on cancel!
      return true
    }
    if (frame.method === 'session/delete') {
      const target = z.object({ sessionId: z.string() }).parse(frame.params)
      deletedSessions.push(target.sessionId)
      // Also never reply to session/delete so 15s timer must fire with zero stdout!
      return true
    }
    if (frame.method === 'session/prompt') {
      const prompt = z.object({ sessionId: z.string(), prompt: z.array(z.object({ text: z.string() })) }).parse(frame.params)
      if (prompt.sessionId !== 'ses_1' && prompt.sessionId !== 'ses_2') {
        if (hangJudgePrompt) return true
      }
      queueMicrotask(() => {
        daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: id(++messages), content: { type: 'text', text: 'round-1' } } } })
        daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
      })
      return true
    }
    return false
  }

  const created = await service.create('opencode', [])
  const offlineConv = await service.create('opencode', [])
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    hangJudgePrompt = true
    await service.send(created.id, '/goal 验证中断审查零输出立即删除')
    await vi.advanceTimersByTimeAsync(100)
    // Review session ses_3 judge prompt is now hanging; interrupt the active turn with zero stdout:
    const current = service.get(created.id)
    await service.interrupt(created.id, {
      sessionId: current.sessionId!,
      interruptTurnKey: current.chat!.interruptTurnKey!
    })
    expect(deletedSessions).toEqual(['ses_3'])
    expect(turns(created.id)).toEqual([expect.objectContaining({ state: 'interrupted' })])

    await vi.advanceTimersByTimeAsync(15_100)
    expect(notices(created.id).some((text) => text.includes('超时无响应'))).toBe(true)

    // Verify timer callback never throws unhandled rejection/exception if daemon disconnects right before timeout fires:
    await service.send(offlineConv.id, '/goal 验证断线时定时器不抛未捕获异常')
    await vi.advanceTimersByTimeAsync(100)
    const prevAssert = daemon.assertConnected
    daemon.assertConnected = () => { throw new Error('daemon-unavailable') }
    try {
      await vi.advanceTimersByTimeAsync(185_000)
      expect(turns(offlineConv.id)).toEqual([expect.objectContaining({ state: 'completed' })])
    } finally {
      daemon.assertConnected = prevAssert
    }
  } finally {
    vi.useRealTimers()
  }
})

it('retains post-cutAt orphan review fork cleanups when editing an earlier message in place (#246)', async () => {
  const goalConfigOptions = [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'anthropic/claude-sonnet-5-5', options: [{ value: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }] },
    ...configOptions
  ]
  const deletedSessions: string[] = []
  let failDeleteFirstStage = true
  customWrite = (sessionId, frame) => {
    const reply = (body: unknown) => queueMicrotask(() => daemon.emit(sessionId, { id: frame.id, result: body }))
    if (frame.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, fork: {}, delete: {} } }, authMethods: [{ id: 'opencode-login' }] })
      return true
    }
    if (frame.method === 'session/new' || frame.method === 'session/load') {
      const sid = frame.method === 'session/load' ? z.object({ sessionId: z.string() }).parse(frame.params).sessionId : `ses_${++sessions}`
      reply({ sessionId: sid, configOptions: goalConfigOptions })
      return true
    }
    if (frame.method === 'authenticate' || frame.method === 'session/set_config_option') {
      if (frame.method === 'session/set_config_option') {
        const change = z.object({ configId: z.string(), value: z.string() }).parse(frame.params)
        reply({ configOptions: goalConfigOptions.map((opt) => opt.id === change.configId ? { ...opt, currentValue: change.value } : opt) })
      } else {
        reply({})
      }
      return true
    }
    if (frame.method === 'session/delete') {
      const target = z.object({ sessionId: z.string() }).parse(frame.params)
      if (failDeleteFirstStage) {
        queueMicrotask(() => daemon.emit(sessionId, { id: frame.id, error: { code: -32000, message: 'busy' } }))
      } else {
        deletedSessions.push(target.sessionId)
        reply({})
      }
      return true
    }
    if (frame.method === 'session/prompt') {
      const prompt = z.object({ sessionId: z.string(), prompt: z.array(z.object({ text: z.string() })) }).parse(frame.params)
      if (prompt.sessionId === 'ses_1') {
        const nextMsgId = id(++messages)
        const list = kept.get('ses_1') ?? []
        list.push({ id: nextMsgId, text: prompt.prompt[0]!.text })
        kept.set('ses_1', list)
        queueMicrotask(() => {
          daemon.emit(sessionId, { method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', messageId: id(++messages), content: { type: 'text', text: 'ok' } } } })
          daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
        })
        return true
      }
      queueMicrotask(() => {
        daemon.emit(sessionId, { method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"verdict":"blocked","reason":"wait"}' } } } })
        daemon.emit(sessionId, { id: frame.id, result: { stopReason: 'end_turn' } })
      })
      return true
    }
    return false
  }

  const created = await service.create('opencode', [])
  await service.send(created.id, '初始普通消息')
  for (let tick = 0; tick < 10; tick++) await settle()
  await service.send(created.id, '/goal 截断点之后创建审查会话')
  for (let tick = 0; tick < 20; tick++) await settle()

  // Edit the FIRST message ('初始普通消息') in place -> cutAt is BEFORE the /goal message & ses_2 creation!
  failDeleteFirstStage = false
  const firstUserItem = userItem(created.id, '初始普通消息')
  await service.rewind(created.id, firstUserItem.stageId, firstUserItem.id, '修改后的首条消息')
  for (let tick = 0; tick < 20; tick++) await settle()
  expect(deletedSessions).toContain('ses_2')
})
