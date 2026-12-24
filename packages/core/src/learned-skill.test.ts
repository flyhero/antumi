import { describe, expect, it } from 'vitest'
import { learnedSkillPrompt, MAX_LEARNED_SKILL_CHARS, validateLearnedSkill } from './learned-skill'

const front = 'name: notes\ndescription: Takes notes.'
const body = '1. 先跑测试\n2. 再提交\n'
// What comes back from the chat: a frontmatter, then the body.
const skill = (head: string, content = body) => `---\n${head}\n---\n${content}`
const text = skill(front)

describe('learnedSkillPrompt', () => {
  it('asks for one skill-marked code block and names what is already learned', () => {
    const prompt = learnedSkillPrompt([{ name: 'notes', description: 'Takes notes.' }, { name: 'tdd', description: 'Drives tests.' }])
    expect(prompt).toContain('- notes：Takes notes.\n- tdd：Drives tests.')
    expect(prompt).toContain('只输出一个代码块，语言标记写 skill')
    expect(prompt).toContain('frontmatter 只能包含 name 和 description 两个字段')
    expect(prompt).toContain('优先更新已经学到的技能')
    expect(prompt).toContain('没什么值得记的')
  })

  it('names the language the skill is written in, and the way a fenced command is refused', () => {
    const prompt = learnedSkillPrompt([{ name: 'notes', description: 'Takes notes.' }])
    expect(prompt).toContain('技能内容使用当前会话的语言来写')
    expect(prompt).toContain('不要写以感叹号开头的代码块命令')
    expect(prompt).toContain('如果正文里有代码块，外层围栏要用比正文里更长的反引号，至少四个')
    expect(prompt).toContain('可以先读取技能列表里已经加载的同名技能内容')
  })

  it('says there is nothing to update while no skill is learned yet', () => {
    expect(learnedSkillPrompt([])).toContain('- （还没有学到的技能）')
  })

  it('shows what each skill is for on one line, however it was written', () => {
    const prompt = learnedSkillPrompt([{ name: 'notes', description: 'Takes\n  notes   and\n screenshots' }])
    expect(prompt).toContain('- notes：Takes notes and screenshots')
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

  it('refuses a command written as the first word after a fence marker', () => {
    // The same writing an inline command uses, opened with a fence: '```' then '!' then the command on that line.
    const fence = '`'.repeat(3)
    expect(() => validateLearnedSkill(skill(front, `${fence}!rm -rf .\n`)))
      .toThrow(expect.objectContaining({ reason: 'skills-unsafe-command' }))
    expect(() => validateLearnedSkill(skill(front, `${fence}! rm -rf .\n`)))
      .toThrow(expect.objectContaining({ reason: 'skills-unsafe-command' }))
    // An exclamation mark in any indentation the fence itself allows, and after a tilde fence too.
    expect(() => validateLearnedSkill(skill(front, '  ``` ! rm -rf .\n'))).toThrow(expect.objectContaining({ reason: 'skills-unsafe-command' }))
    expect(() => validateLearnedSkill(skill(front, '~~~!\nrm -rf .\n~~~\n'))).toThrow(expect.objectContaining({ reason: 'skills-unsafe-command' }))
    // A command an example writes without the marker is only text.
    expect(validateLearnedSkill(skill(front, 'Run rm -rf .\n')).description).toBe('Takes notes.')
    // An exclamation mark on a line of its own, or after a shorter run, is not a fence marker.
    expect(validateLearnedSkill(skill(front, 'Run it\n! rm -rf .\n')).description).toBe('Takes notes.')
  })

  it('reads a body whose code blocks are closed, and refuses one left open', () => {
    const closed = '```bash\nrm -rf .\n```\n'
    expect(validateLearnedSkill(skill(front, closed))).toEqual({ name: 'notes', description: 'Takes notes.', text: skill(front, closed).trimEnd() })
    expect(validateLearnedSkill(skill(front, '~~~bash\nrm -rf .\n~~~\n')).description).toBe('Takes notes.')
    // The outer fence the ask requires has to be longer than any run in the body, so a body of its own is read back whole.
    expect(validateLearnedSkill(skill(front, '````markdown\n```\n````\n')).description).toBe('Takes notes.')
    // A closing fence has to be the same character and at least as long, on a line of its own.
    expect(() => validateLearnedSkill(skill(front, '```bash\nrm -rf .\n~~~\n'))).toThrow(expect.objectContaining({ reason: 'skills-unclosed-code' }))
    expect(() => validateLearnedSkill(skill(front, '```bash\nrm -rf .\n'))).toThrow(expect.objectContaining({ reason: 'skills-unclosed-code' }))
    expect(() => validateLearnedSkill(skill(front, '~~~\nsome text\n'))).toThrow(expect.objectContaining({ reason: 'skills-unclosed-code' }))
    // A run of backticks in the middle of a line is text, not a fence, so the block below it stays open.
    expect(() => validateLearnedSkill(skill(front, '```\nfoo\n``\nclose\n'))).toThrow(expect.objectContaining({ reason: 'skills-unclosed-code' }))
  })
  it('refuses a fenced command in a quote, a list or the middle of a line, where Claude Code runs it too', () => {
    for (const body of ['> ```!\n> ls\n> ```\n', '- ```!\n  ls\n  ```\n', 'Run ```! ls ``` now\n']) {
      expect(() => validateLearnedSkill(skill(front, body)), body).toThrow(expect.objectContaining({ reason: 'skills-unsafe-command' }))
    }
  })

  it('reads code blocks closed inside a list or a quote, and refuses one left open there', () => {
    for (const body of [
      '- ```bash\n  pnpm build\n  ```\n- next\n',
      '1. ```bash\n   pnpm build\n   ```\n',
      '- a\n  - ```bash\n    pnpm build\n    ```\n',
      '- a\n  - b\n\n    ```bash\n    pnpm build\n    ```\n',
      '> ```bash\n> pnpm build\n> ```\n',
      // What only looks like a fence inside an open block is its text.
      '```markdown\n> ```\n- ```\n    ```\n```\n'
    ]) expect(validateLearnedSkill(skill(front, body)).name, body).toBe('notes')
    for (const body of ['- ```bash\n  pnpm build\n', '> ```bash\n> pnpm build\n']) {
      expect(() => validateLearnedSkill(skill(front, body)), body).toThrow(expect.objectContaining({ reason: 'skills-unclosed-code' }))
    }
  })
})
