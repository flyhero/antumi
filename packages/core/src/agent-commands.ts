import { parseQuotes, type ChatCommand, type ChatReference } from '@antumi/protocol'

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
