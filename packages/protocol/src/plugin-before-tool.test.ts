import { describe, expect, it } from 'vitest'
import { ChatItem } from './chat'
import { beforeToolText, PluginBeforeToolAnswer, PluginBeforeToolDeclaration } from './plugin-before-tool'
import { PluginManifest } from './plugin'

const manifest = (changes: { access?: string[]; entry?: boolean; match?: unknown } = {}) => ({
  id: 'com.example.guard', version: '1.0.0', engines: { antumi: '*' },
  contributes: { beforeTool: { label: '强制推送', match: changes.match ?? { kinds: ['command'], keywords: ['push'] } } },
  ...(changes.entry === false ? {} : { entry: { runtime: 'node', main: 'main.mjs' } }),
  access: { antumi: (changes.access ?? ['conversations:content', 'tools:refuse']).map((scope) => ({ scope })) }
})

describe('beforeTool', () => {
  it('needs an entry and both scopes', () => {
    expect(PluginManifest.safeParse(manifest()).error).toBeUndefined()
    expect(PluginManifest.safeParse(manifest({ entry: false })).success).toBe(false)
    expect(PluginManifest.safeParse(manifest({ access: ['conversations:content'] })).success).toBe(false)
    expect(PluginManifest.safeParse(manifest({ access: ['tools:refuse'] })).success).toBe(false)
  })

  it('matches by kind alone, or with keywords and a pattern the linear matcher runs', () => {
    const match = (value: unknown) => PluginBeforeToolDeclaration.safeParse({ label: 'x', match: value }).success
    expect(match({ kinds: ['command', 'edit', 'other'] })).toBe(true)
    expect(match({ kinds: ['edit'], pattern: '\\.env$' })).toBe(true)
    expect(match({ kinds: [] })).toBe(false)
    expect(match({ kinds: ['edit', 'edit'] })).toBe(false)
    expect(match({ kinds: ['shell'] })).toBe(false)
    expect(match({ keywords: ['push'] })).toBe(false)
    expect(match({ kinds: ['command'], pattern: '(a+)+$' })).toBe(false)
  })

  it('takes a refusal, a note or nothing, and never a yes', () => {
    expect(PluginBeforeToolAnswer.parse(null)).toBeNull()
    expect(PluginBeforeToolAnswer.parse({ deny: 'no' })).toEqual({ deny: 'no' })
    expect(PluginBeforeToolAnswer.parse({ note: 'careful', allow: true })).toEqual({ note: 'careful' })
    for (const answer of [{ allow: true }, { decision: 'allow' }, { deny: ' ' }, {}, true, { deny: 'x'.repeat(501) }]) expect(PluginBeforeToolAnswer.safeParse(answer).success).toBe(false)
  })

  it('looks at a command, else the paths, else the name and title', () => {
    expect(beforeToolText({ tool: 'Bash', title: 't', command: 'git push' })).toBe('git push')
    expect(beforeToolText({ tool: 'Edit', title: 't', paths: ['a', 'b'] })).toBe('a\nb')
    expect(beforeToolText({ tool: 'mcp__db__drop', title: 'users' })).toBe('mcp__db__drop\nusers')
  })

  it('keeps an approval whose remarks a client cannot read', () => {
    const approval = { id: 'a', stageId: 's', revision: 1, at: 1, kind: 'approval', requestId: 'r', tool: 'Bash', title: 'x', detail: null, decisions: ['allow', 'deny'], resolution: 'denied' }
    const refusedBy = { plugin: 'com.example.guard', name: 'Guard', text: 'no' }
    expect(ChatItem.parse({ ...approval, refusedBy, notes: [refusedBy] })).toMatchObject({ refusedBy, notes: [refusedBy] })
    expect(ChatItem.parse({ ...approval, refusedBy: 'Guard', notes: 3 })).toMatchObject({ kind: 'approval', resolution: 'denied' })
  })
})
