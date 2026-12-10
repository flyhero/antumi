import { compatibleChatReferences, type ChatCommand, type ChatItem, type ChatReference, type ScheduledRun } from '@antumi/protocol'
import type { Connection } from './rpc-server'

type Reader = Pick<Connection, 'reads'>

export function chatCommandsFor(reader: Reader, commands: ChatCommand[]): ChatCommand[] {
  if (reader.reads?.has('inline-skill-references')) return commands
  // A legacy pick can only send /name, which would execute the namesake native command.
  const native = new Set(commands.filter(command => command.kind !== 'skill').map(command => command.name))
  return commands.filter(command => command.kind !== 'skill' || !native.has(command.name))
    .map(command => command.inline ? { ...command, inline: false } : command)
}

function withoutSkills<T extends { references?: ChatReference[] }>(value: T): T {
  if (!value.references?.some(ref => ref.target.kind === 'skill')) return value
  return { ...value, references: compatibleChatReferences(value.references, []) }
}

// Unknown reference targets make older clients drop the entire user or state item.
export function chatItemsFor(reader: Reader, items: ChatItem[]): ChatItem[] {
  if (reader.reads?.has('inline-skill-references')) return items
  return items.map(item => {
    if (item.kind === 'user') return withoutSkills(item)
    if (item.kind !== 'state') return item
    return { ...item, commands: chatCommandsFor(reader, item.commands),
      queued: item.queued ? withoutSkills(item.queued) : null, queue: item.queue.map(withoutSkills) }
  })
}

export function scheduledRunFor(reader: Reader, run: ScheduledRun): ScheduledRun {
  if (reader.reads?.has('inline-skill-references') || run.target.kind !== 'conversation') return run
  return { ...run, target: withoutSkills(run.target) }
}
