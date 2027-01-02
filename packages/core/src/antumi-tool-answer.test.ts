import { describe, expect, it } from 'vitest'
import type { ChatItem } from '@antumi/protocol'
import { antumiAllowsTool, antumiToolAnswer } from './antumi-tool-answer'

describe('antumiAllowsTool', () => {
  it('answers for tools that act inside Antumi, and leaves those that reach past it to the agent\'s mode', () => {
    for (const tool of ['mcp__antumi__device_tap', 'antumi.device_open', 'mcp__antumi__browser_click']) expect(antumiAllowsTool(tool)).toBe(true)
    for (const tool of ['mcp__antumi__browser_upload', 'antumi.browser_upload', 'mcp__antumi__device_app', 'antumi.device_app', 'mcp__antumi__terminal_run', 'mcp__other__device_tap']) expect(antumiAllowsTool(tool)).toBe(false)
  })

  it('leaves the user to answer an agent that asks to upload a file, and answers for them on a click', () => {
    const asks = (tool: string): ChatItem => ({ id: 'a:1', stageId: 'stage', revision: 1, at: 0, kind: 'approval', requestId: '1', tool, title: tool, detail: null, toolItemId: null, decisions: ['allow', 'deny'], resolution: null })
    expect(antumiToolAnswer(asks('mcp__antumi__browser_upload'), 'agent')).toBeNull()
    expect(antumiToolAnswer(asks('mcp__antumi__browser_click'), 'agent')).toEqual({ decision: 'allow' })
    // Antumi's own card about the upload follows: one question, not two.
    expect(antumiToolAnswer(asks('mcp__antumi__browser_upload'), 'antumi')).toEqual({ decision: 'allow' })
    expect(antumiToolAnswer(asks('mcp__antumi__terminal_run'), 'antumi')).toBeNull()
  })
})
