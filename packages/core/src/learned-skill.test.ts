import { describe, expect, it } from 'vitest'
import { learnedSkillPrompt, MAX_LEARNED_SKILL_CHARS, validateLearnedSkill } from './learned-skill'

const front = 'name: notes\ndescription: Takes notes.'
const body = '1. 先跑测试\n2. 再提交\n'
// What comes back from the chat: a frontmatter, then the body.
const skill = (head: string, content = body) => `---\n${head}\n---\n${content}`
const text = skill(front)

describe('learnedSkillPrompt', () => {
  it('asks for one skill-marked code block and names what is already learned', () => {
    const prompt = learnedSkillPrompt(['notes', 'tdd'])
    expect(prompt).toContain('- notes\n- tdd')
    expect(prompt).toContain('只输出一个代码块，语言标记写 skill')
    expect(prompt).toContain('frontmatter 只能包含 name 和 description 两个字段')
    expect(prompt).toContain('优先更新已经学到的技能')
    expect(prompt).toContain('没什么值得记的')
  })

  it('says there is nothing to update while no skill is learned yet', () => {
    expect(learnedSkillPrompt([])).toContain('- （还没有学到的技能）')
  })
})

describe('validateLearnedSkill', () => {
  it('reads name and description out of a valid skill, and normalizes what came back from the chat', () => {
    const saved = { name: 'notes', description: 'Takes notes.', text: text.trimEnd() }
    expect(validateLearnedSkill(text)).toEqual(saved)
    expect(validateLearnedSkill(text.replace(/\n/g, '\r\n'))).toEqual(saved)
    expect(validateLearnedSkill(`\uFEFF${text}`)).toEqual(saved)
    expect(validateLearnedSkill(`  ${text}  `)).toEqual(saved)
  })

  it('reads a description written as a block scalar, joined the way the library joins it', () => {
    const head = 'name: notes\ndescription: >\n  Takes notes\n  and screenshots'
    expect(validateLearnedSkill(skill(head))).toEqual({ name: 'notes', description: 'Takes notes and screenshots', text: skill(head).trimEnd() })
    expect(validateLearnedSkill(skill('name: notes\ndescription: |\n  Takes notes\n  and screenshots')).description).toBe('Takes notes\nand screenshots')
    // A space after the marker opens the same block, so a value written with one is not a mistake.
    expect(validateLearnedSkill(skill('name: notes\ndescription: > \n  Takes notes\n  and screenshots')).description).toBe('Takes notes and screenshots')
    expect(validateLearnedSkill(skill('name: notes\ndescription: | \n  Takes notes\n  and screenshots')).description).toBe('Takes notes\nand screenshots')
  })

  it('refuses a file without frontmatter', () => {
    expect(() => validateLearnedSkill('# 先跑测试\n')).toThrow(expect.objectContaining({ reason: 'skills-no-frontmatter' }))
    expect(() => validateLearnedSkill('---\nname: notes\ndescription: Takes notes.\n')).toThrow(expect.objectContaining({ reason: 'skills-no-frontmatter' }))
  })

  it('refuses a field it does not know and a field written twice', () => {
    expect(() => validateLearnedSkill(skill(`${front}\nallowed-tools: Bash`)))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-frontmatter' }))
    expect(() => validateLearnedSkill(skill('name: notes\nname: tdd\ndescription: Takes notes.')))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-frontmatter' }))
    expect(() => validateLearnedSkill(skill('name notes\ndescription: Takes notes.')))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-frontmatter' }))
    // Indentation must not let another frontmatter field slip past the allowlist.
    expect(() => validateLearnedSkill(skill('name: notes\ndescription: Takes notes.\n\tallowed-tools: Bash')))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-frontmatter' }))
    expect(() => validateLearnedSkill(skill('name: notes\ndescription: Takes notes.\n  allowed-tools: Bash')))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-frontmatter' }))
  })

  it('refuses a name or a description the library would not accept', () => {
    expect(() => validateLearnedSkill(skill('description: Takes notes.')))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-name' }))
    expect(() => validateLearnedSkill(skill('name: Notes\n\ndescription: Takes notes.')))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-name' }))
    expect(() => validateLearnedSkill(skill('name: notes\ndescription:')))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-description' }))
    expect(() => validateLearnedSkill(skill(`name: notes\ndescription: ${'d'.repeat(1025)}`)))
      .toThrow(expect.objectContaining({ reason: 'skills-invalid-description' }))
  })

  it('refuses an empty body, a command line, a secret and oversized text', () => {
    expect(() => validateLearnedSkill(skill(front, '  \n'))).toThrow(expect.objectContaining({ reason: 'skills-empty-body' }))
    expect(() => validateLearnedSkill(skill(front, 'Run !`rm -rf .`\n'))).toThrow(expect.objectContaining({ reason: 'skills-unsafe-command' }))
    expect(() => validateLearnedSkill(skill(front, 'Token sk-abcdefghijklmnopqrstuvwx\n'))).toThrow(expect.objectContaining({ reason: 'skills-secret' }))
    expect(() => validateLearnedSkill(skill(front, 'x'.repeat(MAX_LEARNED_SKILL_CHARS)))).toThrow(expect.objectContaining({ reason: 'skills-too-large' }))
  })
})