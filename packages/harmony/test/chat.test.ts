import { beforeAll, describe, expect, it } from 'vitest'
import { AGENT_KINDS, ChatItem as ProtocolChatItem, agentDescriptor, appendChatText as protocolAppend, mergeChatItems as protocolMerge, prependChatItems as protocolPrepend, replaceChatStage as protocolReplace } from '@antumi/protocol'
import { appendChatText, chatItemKey, mergeChatItems, openRequest, parseChatItems, prependChatItems, replaceChatStage } from '../entry/src/main/ets/model/chat'
import { chatRows } from '../entry/src/main/ets/model/chat-rows'
import { diffCounts, modeName, runSummary, toolLabel, toolStatus, turnText, usageLimitText } from '../entry/src/main/ets/model/chat-text'
import { listed, parseConversation, where } from '../entry/src/main/ets/model/conversation'
import { useResourceWords } from './words'

// The HarmonyOS app reads chat items without zod; what it keeps must match protocol's own rules.
const STAGE = 's1'
const at = { stageId: STAGE, revision: 0, at: 1 }
const raw = [
  { ...at, id: 'u1', kind: 'user', text: 'hi', images: [] },
  { ...at, id: 'r1', kind: 'reasoning', text: 'hmm', streaming: true },
  { ...at, id: 't1', kind: 'tool', name: 'Read', title: 'a.ts', input: null, status: 'done', output: null, diffs: [] },
  { ...at, id: 't2', kind: 'tool', name: 'Grep', title: 'login', input: null, status: 'done', output: null, diffs: [] },
  { ...at, id: 't3', kind: 'tool', name: 'Bash', title: 'npm test', input: null, status: 'running', output: null, diffs: [] },
  { ...at, id: 't4', kind: 'tool', name: 'Edit', title: 'a.ts', input: null, status: 'done', output: null, diffs: [{ path: 'a.ts', change: 'update', patch: '-a\n+b\n+c' }] },
  { ...at, id: 'a1', kind: 'assistant', text: 'done', streaming: false },
  { ...at, id: 'q1', kind: 'question', requestId: 'q', questions: [{ id: 'x', header: 'H', question: 'Which?', options: [{ label: 'A', description: null }], multiSelect: false }], answers: null, resolution: null },
  { ...at, id: 'turn', kind: 'turn', state: 'failed', error: 'boom', durationMs: 65000, usage: { input: 1200, output: 34 } }
]

describe('the HarmonyOS chat model', () => {
  beforeAll(() => useResourceWords())

  it('keeps a chat as protocol does', () => {
    const items = parseChatItems(raw)
    const reference = raw.map((each) => ProtocolChatItem.parse(each))
    const keys = (list: readonly { stageId: string; id: string }[]) => list.map((item) => `${item.stageId}/${item.id}`)
    expect(items.map(chatItemKey)).toEqual(keys(reference))
    const update = parseChatItems([{ ...at, id: 'a1', revision: 1, kind: 'assistant', text: 'done!', streaming: false }, { ...at, id: 'n', kind: 'notice', level: 'info', text: 'x' }])
    const updateRef = [ProtocolChatItem.parse({ ...at, id: 'a1', revision: 1, kind: 'assistant', text: 'done!', streaming: false }), ProtocolChatItem.parse({ ...at, id: 'n', kind: 'notice', level: 'info', text: 'x' })]
    expect(keys(mergeChatItems(items, update))).toEqual(keys(protocolMerge(reference, updateRef)))
    expect(mergeChatItems(items, update).find((item) => item.id === 'a1')!.text).toBe('done!')
    expect(keys(prependChatItems(items.slice(3), items.slice(0, 5)))).toEqual(keys(protocolPrepend(reference.slice(3), reference.slice(0, 5))))
    expect(keys(replaceChatStage(items, STAGE, update)!)).toEqual(keys(protocolReplace(reference, STAGE, updateRef)!))
    expect(replaceChatStage(items, 'other', update)).toBeNull()
    const appended = appendChatText(items, STAGE, 'r1', ' more')
    const appendedRef = protocolAppend(reference, STAGE, 'r1', ' more').find((item) => item.id === 'r1')
    expect(appended.find((item) => item.id === 'r1')!.text).toBe(appendedRef?.kind === 'reasoning' ? appendedRef.text : null)
    expect(appended.find((item) => item.id === 'r1')!.streaming).toBe(true)
    // Not in place: what a page holds is never changed under it.
    expect(items.find((item) => item.id === 'r1')!.text).toBe('hmm')
  })

  it('turns what it cannot read into a notice, and drops what it cannot place', () => {
    const items = parseChatItems([{ ...at, id: 'x', kind: 'hologram' }, { kind: 'user', text: 'no id' }, { ...at, id: 'p', kind: 'approval' }])
    expect(items.map((item) => [item.id, item.kind, item.text])).toEqual([['x', 'notice', '这条内容请在电脑上查看。'], ['p', 'notice', '这条内容请在电脑上查看。']])
  })

  it('draws runs of calls as one row, a call with changes alone, and docks the open question', () => {
    const items = parseChatItems(raw)
    const docked = openRequest(items)
    expect(docked?.id).toBe('q1')
    const rows = chatRows(items, true, docked)
    expect(rows.map((row) => row.kind === 'tools' ? `tools:${row.tools.length}` : row.kind)).toEqual(['item', 'turn', 'item', 'tools:3', 'tools:1', 'item', 'item', 'working'])
    expect(runSummary(rows[3]!.tools)).toBe('读取 1 个文件，搜索 1 次，运行 1 个命令')
  })

  it('words calls, turns and limits as the Android app does', () => {
    const items = parseChatItems(raw)
    expect(toolLabel(items[2]!.tool!)).toBe('读取')
    expect(toolLabel({ ...items[2]!.tool!, name: 'mcp__antumi__browser_click' })).toBe('点击')
    expect(toolLabel({ ...items[2]!.tool!, name: 'mcp__claude_ai_Linear__get_issue' })).toBe('Linear · get_issue')
    expect(toolStatus({ ...items[4]!.tool!, status: 'done', execution: 'failed', exitCode: 2 })).toBe('failed')
    expect(turnText(items[8]!.turn!, 0)).toBe('失败 · 1 分 5 秒 · ↑ 1.2k ↓ 34：boom')
    expect(usageLimitText({ status: 'waiting', resetsAt: null, autoContinue: false, continueAt: null, continuedAt: null }, 0)).toBe('额度已用完')
    expect(modeName('claude', 'acceptEdits')).toBe('自动接受编辑')
    expect(modeName('newagent', 'turbo')).toBe('turbo')
    // Every agent's modes by the names the computer gives them.
    for (const kind of AGENT_KINDS) {
      for (const [mode, { label }] of Object.entries(agentDescriptor(kind).modes)) {
        if (label) expect(modeName(kind, mode), `${kind} ${mode}`).toBe(label)
      }
    }
  })

  it('counts a call\'s added and removed lines apart, to colour them apart', () => {
    const items = parseChatItems(raw)
    expect(diffCounts(items[5]!.tool!)).toEqual({ added: 2, removed: 1 })
    expect(diffCounts(items[2]!.tool!)).toBeNull()
  })

  it('reads a conversation leniently and lists what the Android app lists', () => {
    const base = { id: 'c', title: 't', agent: 'claude', projectPaths: ['/Users/me/web/'], sessionId: 's', updatedAt: 5 }
    const waiting = parseConversation({ ...base, chat: { turn: 'awaiting', request: { requestId: 'r', kind: 'approval', tool: 'Bash', title: 'ls', decisions: ['allow', 'deny'], open: 1 } } })!
    expect(waiting).toMatchObject({ turn: 'awaiting', request: { kind: 'approval', title: 'ls' } })
    expect(where(waiting)).toBe('Claude Code · web')
    expect(listed(parseConversation({ ...base, helperOf: 'p' })!)).toBe(false)
    expect(listed(parseConversation({ ...base, archivedAt: 3 })!)).toBe(false)
    expect(listed(parseConversation({ ...base, parentConversationId: 'p' })!)).toBe(false)
    expect(listed({ ...waiting, parentId: 'p' })).toBe(true)
    expect(parseConversation({ ...base, chat: { turn: 'dancing' } })!.turn).toBe('idle')
    expect(parseConversation({ title: 'no id' })).toBeNull()
  })
})
