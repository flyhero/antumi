import { ChatItem } from '@antumi/protocol'
import { describe, expect, it } from 'vitest'
import { approvalToolCall, toolCallFacts, toolCallKind } from './plugin-tool-call'

const approval = (tool: string, title: string) => {
  const item = ChatItem.parse({ id: 'a', stageId: 's', revision: 1, at: 1, kind: 'approval', requestId: 'r', tool, title, detail: null, decisions: ['allow', 'deny'], resolution: null })
  if (item.kind !== 'approval') throw new Error('not an approval')
  return item
}
const card = (fields: Record<string, unknown>) => {
  const item = ChatItem.parse({ id: 't', stageId: 's', revision: 1, at: 1, kind: 'tool', name: 'x', title: 'x', input: null, status: 'running', output: null, diffs: [], ...fields })
  if (item.kind !== 'tool') throw new Error('not a tool')
  return item
}

describe('what a plugin is told of a call', () => {
  it('sorts the agents\' names for tools into commands, edits and the rest', () => {
    for (const tool of ['Bash', 'Monitor', 'commandExecution', 'mcp__antumi__terminal_run']) expect(toolCallKind(tool), tool).toBe('command')
    for (const tool of ['Write', 'Edit', 'NotebookEdit', 'fileChange', 'delete', 'move']) expect(toolCallKind(tool), tool).toBe('edit')
    for (const tool of ['WebFetch', 'mcpToolCall', 'mcp__github__create_issue', 'pi-extension', 'read']) expect(toolCallKind(tool), tool).toBe('other')
  })

  it('takes the whole command from the card, as itself or as JSON, else the title', () => {
    const asked = approval('commandExecution', 'cd app')
    expect(approvalToolCall(asked, card({ input: 'cd app\nrm -rf /' })).command).toBe('cd app\nrm -rf /')
    expect(approvalToolCall(asked, card({ input: '{"command":"cd app && ls"}' })).command).toBe('cd app && ls')
    expect(approvalToolCall(asked, card({ input: '{ cd app; ls; }' })).command).toBe('{ cd app; ls; }')
    expect(approvalToolCall(asked, null).command).toBe('cd app')
    const long = approvalToolCall(asked, card({ input: 'x'.repeat(20_000) }))
    expect(long).toMatchObject({ truncated: true })
    expect(long.command).toHaveLength(16_000)
  })

  it('goes by what a tool of the agent\'s own is given where its name says nothing, but not an MCP tool', () => {
    expect(toolCallFacts('run_shell', 'x', { command: 'ls' })).toMatchObject({ kind: 'command', command: 'ls' })
    expect(toolCallFacts('patch', 'x', {}, ['/p/a.ts'])).toMatchObject({ kind: 'edit', paths: ['/p/a.ts'] })
    expect(toolCallFacts('mcp__ops__run', 'x', { command: 'ls' })).toEqual({ kind: 'other', tool: 'mcp__ops__run', title: 'x' })
  })

  it('names the files of an edit once each, and none where the agent gave none', () => {
    const diff = { path: '/p/a.ts', change: 'update', patch: '' }
    expect(approvalToolCall(approval('fileChange', 'a.ts'), card({ diffs: [diff], input: '{"path":"/p/a.ts"}' }))).toEqual({ kind: 'edit', tool: 'fileChange', title: 'a.ts', paths: ['/p/a.ts'] })
    expect(toolCallFacts('Write', '/p/.env', { file_path: '/p/.env', content: 'SECRET' })).toEqual({ kind: 'edit', tool: 'Write', title: '/p/.env', paths: ['/p/.env'] })
    expect(approvalToolCall(approval('fileChange', 'a.ts'), null)).toEqual({ kind: 'edit', tool: 'fileChange', title: 'a.ts' })
  })
})
