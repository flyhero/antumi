import { describe, expect, it } from 'vitest'
import type { Mention, MentionedText } from './chat-mentions'
import { PromptEnhanceAsk } from '@antumi/protocol'
import { enhancedValue, enhanceQuotes, enhanceSource } from './prompt-enhance'

const file = (text: string, name: string): Mention => {
  const start = text.indexOf(name)
  return { start, end: start + name.length, target: { kind: 'file', path: `/p/${name}`, relative: name } }
}
const named = (value: MentionedText) => value.mentions.map((mention) => value.text.slice(mention.start, mention.end))

function sourceOf(value: MentionedText) {
  const source = enhanceSource(value)
  if (!source) throw new Error('nothing to enhance')
  return source
}

describe('enhancing the composer’s text', () => {
  it('has nothing to rewrite in an empty input, a bare command or mentions alone', () => {
    expect(enhanceSource({ text: '  ', mentions: [] })).toBeNull()
    expect(enhanceSource({ text: '/compact', mentions: [] })).toBeNull()
    expect(enhanceSource({ text: 'a.ts', mentions: [file('a.ts', 'a.ts')] })).toBeNull()
  })

  it('cuts quotes to what core takes', () => {
    const quotes = enhanceQuotes(Array(12).fill({ text: 'x'.repeat(5000), note: 'n'.repeat(900) }))
    expect(quotes).toHaveLength(10)
    expect(PromptEnhanceAsk.safeParse({ text: 'x', agents: [{ agent: 'claude' }], quotes }).success).toBe(true)
  })

  it('leaves a leading command as typed, but not a path', () => {
    const source = sourceOf({ text: '/review 看看', mentions: [] })
    expect(source.text).toBe('看看')
    expect(enhancedValue(source, '检查改动').text).toBe('/review 检查改动')
    expect(sourceOf({ text: '/usr/bin 是什么', mentions: [] }).lead).toBe('')
  })

  it('puts mentions back where the model moved them', () => {
    const text = '把 a.ts 合进 b.ts'
    const source = sourceOf({ text, mentions: [file(text, 'b.ts'), file(text, 'a.ts')] })
    expect(source.text).toBe('把 ⟦1:a.ts⟧ 合进 ⟦2:b.ts⟧')
    const value = enhancedValue(source, '在 ⟦2:b.ts⟧ 里合并 ⟦1⟧ 的内容')
    expect(value.text).toBe('在 b.ts 里合并 a.ts 的内容')
    expect(named(value)).toEqual(['b.ts', 'a.ts'])
    expect(value.mentions.map((mention) => mention.target)).toEqual([file(text, 'b.ts').target, file(text, 'a.ts').target])
  })

  it('keeps a dropped mention, names a repeated one and leaves unknown marks', () => {
    const text = '看 a.ts 和 b.ts'
    const value = enhancedValue(sourceOf({ text, mentions: [file(text, 'a.ts'), file(text, 'b.ts')] }), '看 ⟦1:a.ts⟧，再看 ⟦1:a.ts⟧ ⟦9:x⟧')
    expect(value.text).toBe('看 a.ts，再看 a.ts ⟦9:x⟧ b.ts')
    expect(named(value)).toEqual(['a.ts', 'b.ts'])
    expect(value.mentions).toHaveLength(2)
  })
})
