import { expect, it } from 'vitest'
import type { ChatCommand, ChatReference } from '@antumi/protocol'
import { skillPrompt } from './agent-commands'

const catalog: ChatCommand[] = ['one', 'two'].map(name => ({ name, description: '', argumentHint: null, kind: 'skill', inline: true }))

it('preserves notes and surrounding prose when invoking a prefix-only skill', () => {
  const text = '帮我使用 /one 请检查'
  expect(skillPrompt(text, catalog, [], { note: 'Plan first.\n\n' })).toBe('/one Plan first.\n\n' + text)
  expect(skillPrompt('$one 请检查', catalog)).toBe('/one 请检查')
  expect(skillPrompt('/one 请检查', catalog)).toBe('/one 请检查')
  expect(skillPrompt('帮我使用/one 请检查', catalog)).toBe('帮我使用/one 请检查')
})

it('carries additional named skills once without displacing a leading command', () => {
  const commands: ChatCommand[] = [...catalog, { name: 'compact', kind: 'command', description: '', argumentHint: null }]
  const text = '用 /one 和 $two 再用 /two'
  expect(skillPrompt(text, commands)).toBe('/one ' + text + '\n\nUse these requested skills: /two')
  const control = '/compact with /one'
  expect(skillPrompt(control, commands)).toBe(control + '\n\nUse these requested skills: /one')
})

it('ignores quoted text and file reference ranges, including when the body has trailing whitespace', () => {
  const text = '<!-- quote 1 -->\n> /one\n\n\n检查 /two  '
  const start = text.indexOf('/two')
  const references: ChatReference[] = [{ start, end: start + 4, target: { kind: 'file', path: '/two', relative: null } }]
  expect(skillPrompt(text, catalog, references)).toBe(text)
})
