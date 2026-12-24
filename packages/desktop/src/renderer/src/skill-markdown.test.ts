import { describe, expect, it } from 'vitest'
import { parseSkillPreview, unifiedSkillDiff } from './skill-markdown'

const skill = (description: string, body = 'Use it.') => `---\nname: notes\ndescription: ${description}\n---\n${body}`
const lines = (count: number) => Array.from({ length: count }, (_, at) => `line ${at}`).join('\n')

describe('parseSkillPreview', () => {
  it('reads the name and the description a skill gives itself', () => {
    expect(parseSkillPreview(skill('Takes notes.'))).toEqual({ name: 'notes', description: 'Takes notes.' })
  })

  it('reads the name and the description out of a text a chat pasted in, whatever its line endings', () => {
    const written = skill('Takes notes.')
    // A BOM, the line endings a chat carries and the whitespace around a text are not part of a name.
    expect(parseSkillPreview(`\uFEFF${written}`)).toEqual({ name: 'notes', description: 'Takes notes.' })
    expect(parseSkillPreview(written.replace(/\n/g, '\r\n'))).toEqual({ name: 'notes', description: 'Takes notes.' })
    expect(parseSkillPreview(written.replace(/\n/g, '\r'))).toEqual({ name: 'notes', description: 'Takes notes.' })
    expect(parseSkillPreview(`  ${written}  `)).toEqual({ name: 'notes', description: 'Takes notes.' })
    expect(parseSkillPreview(`\n\n${written}`)).toEqual({ name: 'notes', description: 'Takes notes.' })
  })

  it('reads a bare value the way core reads it, whatever it starts with', () => {
    // Core reads the text written on the line, so what a YAML reader would call a number, a boolean, a list or an
    // alias is the text this card shows, and a name this card shows is the name the library takes.
    expect(parseSkillPreview('---\nname: 42\ndescription: 42\n---\nUse it.')).toEqual({ name: '42', description: '42' })
    expect(parseSkillPreview('---\nname: true\ndescription: false\n---\nUse it.')).toEqual({ name: 'true', description: 'false' })
    expect(parseSkillPreview('---\nname: 042\ndescription: Takes notes.\n---\nUse it.')).toEqual({ name: '042', description: 'Takes notes.' })
    expect(parseSkillPreview('---\nname: notes\ndescription: [foo]\n---\nUse it.')).toEqual({ name: 'notes', description: '[foo]' })
    expect(parseSkillPreview('---\nname: notes\ndescription: *bar\n---\nUse it.')).toEqual({ name: 'notes', description: '*bar' })
    // A quoted value keeps what is between its quotes, as it did under a YAML reader.
    expect(parseSkillPreview('---\nname: notes\ndescription: "Takes notes."\n---\nUse it.')).toEqual({ name: 'notes', description: 'Takes notes.' })
  })

  it('reads nothing out of a block that is not a skill', () => {
    expect(parseSkillPreview('# 先跑测试')).toEqual({ name: null, description: null })
    // An empty value where a name or a description goes is no name and no description.
    expect(parseSkillPreview('---\nname:\ndescription: Takes notes.\n---\nUse it.')).toEqual({ name: null, description: 'Takes notes.' })
    expect(parseSkillPreview('---\ndescription: Takes notes.\n---\nUse it.')).toEqual({ name: null, description: 'Takes notes.' })
    expect(parseSkillPreview('---\n\n---\nUse it.')).toEqual({ name: null, description: null })
    expect(parseSkillPreview('')).toEqual({ name: null, description: null })
    expect(parseSkillPreview('   ')).toEqual({ name: null, description: null })
  })
})

describe('unifiedSkillDiff', () => {
  it('says nothing when the text did not change', () => {
    expect(unifiedSkillDiff(skill('Takes notes.'), skill('Takes notes.'))).toBe('')
    expect(unifiedSkillDiff('a\nb\n', 'a\nb')).toBe('')
  })

  it('still says nothing when two identical texts exceed the comparison limit', () => {
    const text = lines(1100)
    expect(unifiedSkillDiff(text, text)).toBe('')
  })

  it('names both sides and shows a change as removed then added, with the lines around it', () => {
    const patch = unifiedSkillDiff(skill('Old.'), skill('New.'))
    expect(patch.split('\n').slice(0, 6)).toEqual([
      '--- a/SKILL.md',
      '+++ b/SKILL.md',
      '@@ -1,5 +1,5 @@',
      ' ---',
      ' name: notes',
      '-description: Old.'
    ])
  })

  it('counts the lines a hunk shows on each side, and leaves a count of one out', () => {
    // Four lines with one of them changed: three shown on each side, so both counts are written out.
    expect(unifiedSkillDiff('a\nb\nc', 'a\nb\nd\nc')).toContain('@@ -1,3 +1,4 @@')
    // A one-line file changed in place shows one line on each side, which git writes without a count.
    const patch = unifiedSkillDiff('a\nb\nc', 'a\nb\nd\nc').split('\n')
    expect(patch.filter((row) => row.startsWith('@@'))).toEqual(['@@ -1,3 +1,4 @@'])
  })

  it('numbers an emptied or a new file from zero', () => {
    expect(unifiedSkillDiff('a\nb\nc', '')).toContain('@@ -1,3 +0,0 @@')
    expect(unifiedSkillDiff('', 'a\nb')).toContain('@@ -0,0 +1,2 @@')
  })

  it('shows the lines a change touches, and the ones around it, in order', () => {
    const patch = unifiedSkillDiff('a\nb\nc', 'a\nc')
    expect(patch.split('\n')).toEqual(['--- a/SKILL.md', '+++ b/SKILL.md', '@@ -1,3 +1,2 @@', ' a', '-b', ' c'])
  })

  it('splits a change far enough from the last one into its own hunk', () => {
    const before = lines(40)
    const after = before.replace('line 20\n', 'x\n').replace('line 35\n', 'y\n')
    const patch = unifiedSkillDiff(before, after)
    expect(patch.match(/^@@.*$/gm)).toEqual(['@@ -18,7 +18,7 @@', '@@ -33,7 +33,7 @@'])
    expect(patch).toContain('-line 20')
    expect(patch).toContain('+x')
    expect(patch).toContain('-line 35')
    expect(patch).toContain('+y')
  })

  it('reads a comparison of two large texts as a whole replacement rather than one hunk per line', () => {
    const before = lines(2200)
    const after = before.replace('line 2199', 'changed')
    const patch = unifiedSkillDiff(before, after)
    expect(patch.startsWith('--- a/SKILL.md\n+++ b/SKILL.md\n@@ -1,2200 +1,2200 @@')).toBe(true)
    expect(patch.split('\n')).toHaveLength(3 + 2200 * 2)
  })
})