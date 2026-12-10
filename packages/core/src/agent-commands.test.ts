import { expect, it } from 'vitest'
import type { ChatCommand } from '@antumi/protocol'
import { skillPrompt } from './agent-commands'
import { skillPick } from './skill-fixtures'

const catalog: ChatCommand[] = ['one', 'two'].map(name => ({ name, description: '', argumentHint: null, kind: 'skill', inline: true }))

it('leaves ordinary prose alone and sends a prefix-only pick with the surrounding text', () => {
  const text = '解释 /one 和 $two 的含义'
  expect(skillPrompt(text, catalog)).toBe(text)
  expect(skillPrompt(text, catalog, [skillPick(text, '/one')], { note: 'Plan.\n\n' })).toBe('/one Plan.\n\n' + text)
  expect(skillPrompt('$one 请检查', catalog, [skillPick('$one 请检查', '$one')])).toBe('/one 请检查')
  expect(() => skillPrompt(text, catalog, [skillPick(text, '/one'), skillPick(text, '$two')])).toThrow('一个技能')
})

it('checks a pick against the text and the current catalog before invoking it', () => {
  const quoted = '<!-- quote 1 -->\n> /one\n\n\n请解释'
  expect(skillPrompt(quoted, catalog, [skillPick(quoted, '/one')])).toBe(quoted)
  const word = '提及/one'
  expect(skillPrompt(word, catalog, [skillPick(word, '/one')])).toBe(word)
  expect(skillPrompt('/one-more', catalog, [skillPick('/one-more', '/one')])).toBe('/one-more')
  expect(() => skillPrompt('/gone', catalog, [skillPick('/gone', '/gone')])).toThrow('无法使用')
})
