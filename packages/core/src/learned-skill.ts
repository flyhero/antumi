import { SkillName } from '@antumi/protocol'
import { redact } from './channel-output'
import { parseSkillFrontmatter } from './skill-manifest'
import { Rejection } from './rejection'

// A skill summarized from a conversation: the fixed ask, and what a saved answer must pass.
export const MAX_LEARNED_SKILL_CHARS = 100_000

// The one message core sends for 总结成技能; the conversation's own content stays out of it,
// so nothing the user said here can shape the ask, and no memory review runs on it.
export function learnedSkillPrompt(names: readonly string[]): string {
  const learned = names.length > 0 ? names.map((name) => `- ${name}`).join('\n') : '- （还没有学到的技能）'
  return [
    '请把当前会话里值得复用的经验总结成一个 Agent Skill（SKILL.md），以后遇到同类任务时可以直接照着做。只根据当前会话已经发生的内容总结，不要执行新的操作或修改文件。',
    '',
    '要求：',
    '- 只输出一个代码块，语言标记写 skill（三个反引号后紧跟 skill），里面是完整的 SKILL.md；不要输出其他代码块。',
    '- frontmatter 只能包含 name 和 description 两个字段。name 只能用小写字母、数字和连字符，最长 64 个字符；description 用一句话说明什么时候使用这个技能，不超过 1024 个字符。',
    '- 正文写清楚步骤、判断点和踩过的坑；坑要写成以后也适用的规则和原因，不要写具体日期、PR/issue 编号或一次性的经过。',
    '- 只写 Markdown 文本，不要写脚本，不要写以感叹号紧跟反引号开头的行内命令，不要包含密钥、令牌或账号信息。',
    '- 优先更新已经学到的技能：如果要总结的内容属于下面列出的某个技能，name 就沿用那个名字，并在原内容的基础上整理；否则用一个类级别的名字新建。',
    '',
    '已经学到的技能：',
    learned,
    '',
    '如果当前会话里没有值得沉淀的可复用经验，直接回复「没什么值得记的」，不要输出代码块。'
  ].join('\n')
}

const KEY_LINE = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/
const BLOCK_SCALAR = /^[|>][+-]?$/

// The single file a learned repository holds, checked the way the library checks an imported
// folder: frontmatter with only name and description, a non-empty body, and nothing that reads
// as a secret. The user confirms what is saved; core only refuses what it must.
export function validateLearnedSkill(raw: string): { name: string; description: string; text: string } {
  const text = raw.replace(/^\uFEFF+/, '').replace(/\r+\n|\r/g, '\n').trim()
  const opening = /^(?:[^\S\n]*\n)*---[ \t]*\n/.exec(text)
  if (!opening) throw new Rejection('skills-no-frontmatter', 'SKILL.md 需要以 --- 开头的 frontmatter，包含 name 和 description')
  const closing = /(?<=\n)(?:---|\.\.\.)[ \t]*(?=\n|$)/g
  closing.lastIndex = opening[0].length
  const end = closing.exec(text)
  if (!end) throw new Rejection('skills-no-frontmatter', 'SKILL.md 需要以 --- 开头的 frontmatter，包含 name 和 description')
  const head = text.slice(opening[0].length, end.index)
  const body = text.slice(closing.lastIndex)
  const keys = new Set<string>()
  // An indented line carries the value of the key above it, not a key of its own. Only a `|` or `>` block has a
  // value an indented line can belong to, so an indented line under any other field is a field the user wrote wrong.
  let block = false
  for (const line of head.split('\n')) {
    if (line.trim() === '') continue
    if (/^\s/.test(line)) {
      if (!block) throw new Rejection('skills-invalid-frontmatter', 'frontmatter 格式不正确')
      continue
    }
    const match = KEY_LINE.exec(line)
    if (!match) throw new Rejection('skills-invalid-frontmatter', 'frontmatter 格式不正确')
    const key = match[1] ?? ''
    if (key !== 'name' && key !== 'description') throw new Rejection('skills-invalid-frontmatter', 'frontmatter 只能包含 name 和 description，请删掉其他字段')
    if (keys.has(key)) throw new Rejection('skills-invalid-frontmatter', 'frontmatter 只能包含 name 和 description，请删掉其他字段')
    keys.add(key)
    // A space after the marker is still a block: `description: > ` opens the same block as `description: >`.
    block = BLOCK_SCALAR.test((match[2] ?? '').trim())
  }
  const fields = parseSkillFrontmatter(text)
  const name = fields?.name ?? ''
  const description = fields?.description ?? ''
  if (!SkillName.safeParse(name).success) throw new Rejection('skills-invalid-name', 'name 只能用小写字母、数字和连字符，最长 64 个字符')
  if (!description || description.length > 1024) throw new Rejection('skills-invalid-description', 'description 不能为空，且不超过 1024 个字符')
  if (body.trim() === '') throw new Rejection('skills-empty-body', 'SKILL.md 正文不能为空')
  if (body.includes('!`')) throw new Rejection('skills-unsafe-command', 'SKILL.md 正文不能包含以感叹号紧跟反引号开头的命令写法')
  if (text.length > MAX_LEARNED_SKILL_CHARS) throw new Rejection('skills-too-large', '技能内容过长')
  if (redact(text).redacted) throw new Rejection('skills-secret', '内容里有像密钥或令牌的文字，不能保存为技能。去掉后再保存')
  return { name, description, text }
}