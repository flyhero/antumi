import { Rejection } from './rejection'
import { commandOf, parseQuotes, validChatReferences, type ChatCommand, type ChatReference } from '@antumi/protocol'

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

// Only the composer can say which words the user picked. Resolve those ranges against the
// original message before adding startup notes or translating the agent's wire syntax.
export function selectedSkills(text: string, references: readonly ChatReference[] = []) {
  if (!references.some(ref => ref.target.kind === 'skill')) return []
  const { body } = parseQuotes(text)
  const bodyStart = text.lastIndexOf(body)
  return validChatReferences(text, references).flatMap(({ start, end, target }) =>
    target.kind === 'skill' && start >= bodyStart ? [{ name: target.name, start, end }] : [])
}

// The driver opts in after classifying its catalog. Prefix-only skills that would invoke a
// different control command cannot be picked. File and native skill inputs disambiguate them.
export function inlineCommands(commands: ChatCommand[], allowed: boolean, multiple = false, files?: ReadonlyMap<string, string>): ChatCommand[] {
  const controls = new Set(commands.filter(command => command.kind !== 'skill').map(command => command.name))
  const seen = new Set<string>()
  return commands.flatMap(command => {
    if (command.kind !== 'skill') return [command]
    if (seen.has(command.name) || (controls.has(command.name) && !multiple && !files?.has(skillCommandKey(command.name, command.description)))) return []
    seen.add(command.name)
    return [allowed ? { ...command, inline: true, ...(multiple ? { inlineMultiple: true } : {}) } : command]
  })
}

export function skillPrompt(
  text: string, commands: readonly ChatCommand[], references: readonly ChatReference[] = [],
  { note = '', files, dollar = false }: { note?: string; files?: ReadonlyMap<string, string>; dollar?: boolean } = {}
): string {
  const picks = selectedSkills(text, references)
  if (!picks.length) return note + text
  const selected = picks.map(pick => {
    const skill = commands.find(command => command.inline && command.name === pick.name)
    if (!skill) throw new Rejection('chat-skill-unavailable', '当前会话已无法使用技能 /' + pick.name)
    return { ...pick, skill }
  })
  if (dollar) {
    let message = text
    for (const { start } of selected) message = message.slice(0, start) + '$' + message.slice(start + 1)
    return note + message
  }
  if (selected.length > 1) throw new Rejection('chat-skill-limit', '当前 Agent 每条消息只支持选择一个技能')
  const { name, start, end, skill } = selected[0]!
  const file = files?.get(skillCommandKey(name, skill.description))
  if (file) return note + 'Read and use the requested skill at ' + JSON.stringify(file) + '.\n\n' + text
  const atHead = start === text.search(/\S/)
  const leading = atHead ? null : commandOf(text)
  if (leading && commands.some(command => command.name === leading.name)
    && !references.some(ref => ref.start === text.search(/\S/) && ref.target.kind !== 'skill'))
    throw new Rejection('chat-skill-limit', '当前 Agent 无法同时执行开头命令和所选技能')
  const args = note + (atHead ? text.slice(end).trimStart() : text)
  return '/' + name + (args ? ' ' + args : '')
}
