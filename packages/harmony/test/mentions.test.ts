import { describe, expect, it } from 'vitest'
import { AGENT_KINDS, agentDescriptor } from '@antumi/protocol'
import { agentPicks, commandPicks, expandSaved, expandedSkills, filePicks, placePick, placeSuggestion, rankPicks, pathText, readsPathMentions, savedCommands, shiftSkillSelections, squadPicks, squadText, suggestionLabel, triggerAt } from '../entry/src/main/ets/model/mentions'
import type { Suggestion } from '../entry/src/main/ets/model/mentions'

// The phone's @ and / as the desktop's composer has them (chat-mentions.ts, chat-commands.ts).
describe('the HarmonyOS @ and / menus', () => {
  it('knows which agents read @path, as their descriptors say', () => {
    for (const kind of AGENT_KINDS) expect(readsPathMentions(kind), kind).toBe(agentDescriptor(kind).capabilities.pathMentions)
  })

  it('finds the @word or /word at the caret', () => {
    expect(triggerAt('look at @src/ma', 15)).toEqual({ kind: 'mention', start: 8, end: 15, query: 'src/ma' })
    // Chinese runs straight into it; an address is no mention.
    expect(triggerAt('看看@READ', 7)).toEqual({ kind: 'mention', start: 2, end: 7, query: 'READ' })
    expect(triggerAt('mail me@host', 12)).toBeNull()
    // Only the part before the caret is replaced.
    expect(triggerAt('@abc def', 2)).toEqual({ kind: 'mention', start: 0, end: 2, query: 'a' })
    // Command and skill lookups preserve following text.
    expect(triggerAt('/rev', 4)).toEqual({ kind: 'command', start: 0, end: 4, query: 'rev' })
    expect(triggerAt('/review the diff', 7)?.query).toBe('review')
    expect(triggerAt('see /tmp', 8)).toEqual({ kind: 'command', start: 4, end: 8, query: 'tmp' })
    expect(triggerAt('see /tmp/re', 11)).toBeNull()
    expect(placePick('请看@然后继续', triggerAt('请看@然后继续', 3)!, 'a.ts')).toEqual({ text: '请看 a.ts 然后继续', caret: 8 })
  })

  it('keeps prefix-only skills at the start and inserts consecutive inline skills before existing prose', () => {
    const inline = { name: 'check', description: '', argumentHint: null, skill: true, inline: true }
    const prefix = { name: 'skill:review', description: '', argumentHint: null, skill: true }
    const commands = [inline, prefix, { ...prefix, name: 'compact', skill: false }]
    expect(commandPicks(triggerAt('/', 1)!, commands, []).map((pick) => pick.name)).toEqual(['check', 'skill:review', 'compact'])
    const collision = commandPicks(triggerAt('$', 1)!, [...commands, { ...inline, skill: false }], [])
    expect(collision[0]?.text).toBe('$check')
    const text = '/check 再用 /ch复核'
    const range = triggerAt(text, text.indexOf('复'))!
    expect(commandPicks(triggerAt('$', 1)!, commands, []).map(pick => pick.name)).toEqual(['check'])
    expect(commandPicks(triggerAt('帮我使用 $ 请检查', 6)!, commands, []).map(pick => pick.name)).toEqual(['check'])
    expect(triggerAt('帮我使用$ 请检查', 5)).toBeNull()
    const picks = commandPicks(range, commands, [])
    expect(picks.map((pick) => pick.name)).toEqual(['check'])
    expect(placePick(text, range, picks[0]!.text).text).toBe('/check 再用 /check 复核')
    const twice = '请看 a.ts @然后继续'
    expect(placePick(twice, triggerAt(twice, twice.indexOf('@') + 1)!, 'b.ts').text).toBe('请看 a.ts b.ts 然后继续')
  })

  it('ranks names that start with the query first, then names and details with it', () => {
    const pick = (name: string, detail = ''): Suggestion => ({ kind: 'command', name, detail, text: `/${name}`, takesArguments: false })
    const ranked = rankPicks([pick('preview'), pick('review'), pick('compact', 'make a review short'), pick('init')], 'rev')
    expect(ranked.map((each) => each.name)).toEqual(['review', 'preview', 'compact'])
  })

  it('tracks the chosen word through draft edits, leaving typed or pasted names literal', () => {
    const text = '先 $ch 后用 $check'
    const trigger = triggerAt(text, 5)!
    const command = { name: 'check', description: '', argumentHint: null, skill: true, inline: true }
    const pick = commandPicks(trigger, [command], [])[0]!
    const result = placeSuggestion(text, trigger, pick)
    expect(result).toEqual({ text: '先 $check 后用 $check', caret: 9, skill: { start: 2, end: 8, name: 'check' } })
    const skills = shiftSkillSelections(text, result.text, [], result.skill)
    expect(shiftSkillSelections(result.text, '再' + result.text, skills)).toEqual([{ start: 3, end: 9, name: 'check' }])
    expect(shiftSkillSelections(result.text, result.text.replace('先 ', '先'), skills)).toEqual([])
    expect(shiftSkillSelections(result.text, result.text.replace('check', 'checks'), skills)).toEqual([])
    expect(shiftSkillSelections('', result.text, [])).toEqual([])
  })

  it('shows and sends distinct entries for namesake agent commands, saved commands and skills', () => {
    const skill = { name: 'Review', description: '', argumentHint: null, skill: true, inline: true }
    const command = { ...skill, name: 'review', skill: false }
    const saved = [{ name: 'REVIEW', description: '', projectPath: null, prompt: 'Saved $ARGUMENTS' }]
    const trigger = triggerAt('/', 1)!
    for (const custom of [[], saved]) {
      const picks = commandPicks(trigger, [command, skill], custom)
      const native = picks.find(pick => pick.kind === 'command')!
      const chosen = picks.find(pick => pick.kind === 'skill')!
      expect(suggestionLabel(native)).toBe('/review')
      expect(suggestionLabel(chosen)).toBe('$Review')
      expect(placeSuggestion('/', trigger, native)).not.toHaveProperty('skill')
      const placed = placeSuggestion('/', trigger, chosen)
      expect(placed).toEqual({ text: '$Review ', caret: 8, skill: { name: 'Review', start: 0, end: 7 } })
      expect(expandSaved(placed.text, custom)).toBeNull()
    }
    const savedOnly = commandPicks(trigger, [skill], saved)
    expect(savedOnly.map(suggestionLabel)).toEqual(['/REVIEW', '$Review'])
    expect(expandSaved('  /Review task', saved, [2])).toBeNull()
  })

  it('only combines multi-select skills and keeps ordinary leading commands on older cores', () => {
    const multi = { name: 'one', description: '', argumentHint: null, skill: true, inline: true, inlineMultiple: true }
    const solo = { ...multi, name: 'solo', inlineMultiple: false }
    const commands = [multi, { ...multi, name: 'two' }, solo, { ...solo, name: 'help', skill: false }]
    const inline = triggerAt('再选 $', 4)!
    expect(commandPicks(inline, commands, [], ['solo'])).toEqual([])
    expect(commandPicks(inline, commands, [], ['one']).map(pick => pick.name)).toEqual(['two'])
    expect(commandPicks(inline, commands, [], [], false)).toEqual([])
    const leading = triggerAt('/', 1)!
    expect(commandPicks(leading, commands, [], ['solo']).map(pick => pick.name)).toEqual(['help'])
    expect(commandPicks(leading, commands, [], [], false).every(pick => !pick.inlineSkill)).toBe(true)
  })

  it('writes a file as each agent reads it, and puts it in apart from what runs into it', () => {
    const found = [
      { path: '/w/app/src/main.ts', root: '/w/app', relative: 'src/main.ts', kind: 'file' },
      { path: '/w/api/my docs', root: '/w/api', relative: 'my docs', kind: 'directory' }
    ]
    expect(filePicks(found, 'claude', '/w/app').map((each) => each.text)).toEqual(['@src/main.ts', '@"/w/api/my docs/"'])
    expect(filePicks(found, 'codex', '/w/app').map((each) => [each.name, each.detail, each.text])).toEqual([['main.ts', 'src', 'src/main.ts'], ['my docs/', '', '`/w/api/my docs/`']])
    expect(pathText('/review', null, false, 'codex')).toBe('`/review`')
    const trigger = triggerAt('fix @ma please', 7)!
    expect(placePick('fix @ma please', trigger, '@src/main.ts')).toEqual({ text: 'fix @src/main.ts please', caret: 17 })
    // A pick into text that runs straight into the word (Chinese) is set apart from it.
    expect(placePick('看看@ma', triggerAt('看看@ma', 5)!, '@src/main.ts')).toEqual({ text: '看看 @src/main.ts ', caret: 16 })
    expect(placePick('@ma', triggerAt('@ma', 3)!, '@src/main.ts')).toEqual({ text: '@src/main.ts ', caret: 13 })
  })

  it('names the agents and teams a conversation may call as core reads them', () => {
    expect(agentPicks([{ name: '审查员', description: 'reviews' }, { description: 'no name' }]).map((each) => [each.name, each.text])).toEqual([['审查员', '@审查员']])
    const team = '33333333-3333-4333-8333-333333333333'
    expect(squadPicks([{ squad: { id: team, name: 'Web [beta]', description: 'ships' } }])[0]).toMatchObject({ name: 'Web [beta]', detail: 'ships', text: `[@Web \\[beta\\]](antumi://squad/${team})` })
    expect(squadText(team, 'Ops')).toBe(`[@Ops](antumi://squad/${team})`)
  })

  it('offers the user\'s own commands where their project matches, and expands one sent by name', () => {
    const saved = savedCommands([
      { name: 'review', description: 'Review', prompt: 'Review $ARGUMENTS carefully', projectPath: null },
      { name: 'ship', description: '', prompt: 'Ship it', projectPath: '/w/app' },
      { name: 'other', description: '', prompt: 'x', projectPath: '/w/elsewhere' },
      { description: 'nameless', prompt: 'x' }
    ], ['/w/app'])
    expect(saved.map((each) => each.name)).toEqual(['review', 'ship'])
    const local = { name: 'local', description: '', prompt: 'Local', projectPath: 'C:\\code' }
    expect(savedCommands([local], ['C:\\code\\repo'])).toHaveLength(1)
    expect(savedCommands([local], ['C:\\'])).toHaveLength(0)
    expect(expandSaved('/review the login page', saved)?.text).toBe('Review the login page carefully')
    expect(expandSaved('/Ship', saved)?.text).toBe('Ship it')
    expect(expandSaved('/compact', saved)).toBeNull()
    expect(expandSaved('not a command', saved)).toBeNull()
  })

  it('carries the selected argument through a saved template with surrounding text', () => {
    const original = ' /wrap  用 $check 读  '
    const start = original.indexOf('$check')
    const picks = [{ start, end: start + 6, name: 'check' }]
    const template = (prompt: string) => expandSaved(original, [{ name: 'wrap', description: '', projectPath: null, prompt }])!
    for (const expanded of [template('  $check before $ARGUMENTS after $ARGUMENTS'), template('Preamble')]) {
      const at = expanded.text.indexOf('用 $check') + 2
      expect(expandedSkills(expanded, picks)).toEqual([{ start: at, end: at + 6, name: 'check' }])
    }
  })
})
