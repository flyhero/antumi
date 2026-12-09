import { commandOf, parseQuotes, type ChatCommand, type ChatReference } from '@antumi/protocol'

// A skill's description is written for the model and runs to paragraphs; the composer's list
// shows a line, and the stage state carries every command on each update.
const MAX_DESCRIPTION = 160

export function offeredCommand(name: string, description: string | null | undefined, argumentHint: string | null | undefined): ChatCommand {
  const line = (description ?? '').trim().split('\n')[0]?.trim() ?? ''
  const hint = argumentHint?.trim()
  return {
    name,
    description: line.length > MAX_DESCRIPTION ? `${line.slice(0, MAX_DESCRIPTION - 1)}…` : line,
    argumentHint: hint ? hint : null
  }
}

// ACP may advertise a built-in command and a file-backed skill under the same name.
export function skillCommandKey(name: string, description: string): string {
  return name + '\n' + description.replace(/\s+/g, ' ').trim()
}

// Match the same standalone skill words the composer offers, skipping quoted replies and file chips.
export function* skillMentions(text: string, references: readonly ChatReference[]) {
  if (!/[/$]/.test(text)) return
  const { body } = parseQuotes(text)
  const offset = text.lastIndexOf(body)
  for (const match of body.matchAll(/(?:^|\s)[/$]([^\s/]+)(?=\s|$)/g)) {
    const name = match[1]!
    const end = offset + match.index + match[0].length
    const start = end - name.length - 1
    if (!references.some(ref => ref.start < end && ref.end > start)) yield { name, start }
  }
}

// Only the wire prompt is translated. The log keeps what the composer supplied, including references.
// Agents with prefix-only skills receive the same native slash invocation as a leading pick.
export function skillPrompt(
  text: string, commands: readonly ChatCommand[], references: readonly ChatReference[] = [],
  { note = '', files, dollar = false, literal = false }: {
    note?: string; files?: ReadonlyMap<string, string>; dollar?: boolean; literal?: boolean
  } = {}
): string {
  if (!commands.length || !/[/$]/.test(text)) return note + text
  const firstWord = text.search(/\S/)
  let leadingSkillEnd = 0
  let message = text
  const paths = new Set<string>()
  const names = new Set<string>()
  for (const { name, start } of skillMentions(text, references)) {
    const skill = commands.find(command => command.inline && command.name === name)
    if (!skill) continue
    if (start === firstWord && text[start] === '/' && !literal && !note) continue
    if (dollar) {
      if (text[start] === '/') message = message.slice(0, start) + '$' + message.slice(start + 1)
      continue
    }
    const file = files?.get(skillCommandKey(name, skill.description))
    if (file) paths.add(file)
    else {
      if (start === firstWord) leadingSkillEnd = start + name.length + 1
      names.add(name)
    }
  }
  const [first, ...rest] = names
  // Preserve a leading command or file path. Where names clash, the native slash could run the command.
  const invoke = first && !literal && (leadingSkillEnd > 0 || !commandOf(text))
    && !commands.some(command => command.name === first && command.kind !== 'skill')
  const args = note + (invoke && leadingSkillEnd ? text.slice(leadingSkillEnd).trimStart() : message)
  message = invoke ? '/' + first + (args ? ' ' + args : '') : args
  if (paths.size) message += '\n\nRead and use the skills requested above:\n' + [...paths].map(file => '- ' + JSON.stringify(file)).join('\n')
  const additional = invoke ? rest : [...names]
  if (additional.length) message += '\n\nUse these requested skills: ' + additional.map(name => '/' + name).join(', ')
  return message
}
