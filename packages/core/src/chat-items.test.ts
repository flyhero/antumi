import { describe, expect, it } from 'vitest'
import { PREVIEW_FILES_MAX, previewRequest } from '@antumi/protocol'
import { inputText } from './agents/claude/claude-stream'
import { ChatItems, clipInput } from './chat-items'

const files = Array.from({ length: PREVIEW_FILES_MAX }, (_, i) => ({ path: `/Users/someone/project/${'screenshots/'.repeat(20)}${i}.png`, title: `第 ${i + 1} 张` }))

describe('clipInput', () => {
  it('keeps a preview call whole, so the card reads every file back', () => {
    for (const name of ['mcp__antumi__show_preview', 'antumi.show_preview']) {
      expect(previewRequest(clipInput(name, { files }), '').files).toEqual(files)
    }
    expect(previewRequest(inputText('mcp__antumi__show_preview', { files }), '').files).toEqual(files)
  })

  it('cuts any other call that runs long', () => {
    expect(clipInput('mcp__other__show_preview', { files })).toContain('已截断')
  })
})

describe('mcpUnreachable', () => {
  it('says Antumi\'s own tool server is down apart from a user\'s MCP server', () => {
    const items = new ChatItems('stage-1')
    items.mcpUnreachable('antumi', 1)
    items.mcpUnreachable('github', 2)
    expect(items.list()).toMatchObject([
      { id: 'mcp:antumi', text: expect.stringContaining('Antumi 的工具服务没连上') },
      { id: 'mcp:github', text: expect.stringContaining('MCP 服务器 github 没连上') }
    ])
  })
})
