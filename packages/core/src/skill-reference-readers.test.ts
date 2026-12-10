import { expect, it } from 'vitest'
import { ChatItem, ScheduledRun, type ChatCommand, type ChatReference } from '@antumi/protocol'
import { chatCommandsFor, chatItemsFor, scheduledRunFor } from './skill-reference-readers'

const modern = { reads: new Set(['inline-skill-references']) }
const skill: ChatReference = { start: 0, end: 6, target: { kind: 'skill', name: 'check' } }
const file: ChatReference = { start: 7, end: 11, target: { kind: 'file', path: '/foo', relative: null } }
const text = '$check /foo'

it('shows a namesake skill only to clients that can send its identity', () => {
  const native: ChatCommand = { name: 'review', description: 'Native review', argumentHint: null }
  const namesake: ChatCommand = { ...native, description: 'Skill review', kind: 'skill', inline: true }
  const other: ChatCommand = { ...namesake, name: 'check' }
  const commands = [namesake, other, native]
  expect(chatCommandsFor({}, commands)).toEqual([{ ...other, inline: false }, native])
  expect(chatCommandsFor(modern, commands)).toEqual([namesake, other, native])
})

it('keeps text and file references in the chat and both queue representations for older readers', () => {
  const base = { id: 'u:1', stageId: 'stage', at: 1, revision: 0 }
  const queued = { ref: 'q', held: false, text, references: [skill, file] }
  const items = [
    ChatItem.parse({ ...base, kind: 'user', text, references: [skill, file] }),
    ChatItem.parse({ ...base, id: 'state', kind: 'state', permissionMode: null, permissionModes: [], model: null,
      models: [], effort: null, context: null, todos: [], activity: null, queued, queue: [queued],
      commands: [{ name: 'check', description: '', argumentHint: null, kind: 'skill', inline: true }] })
  ]
  expect(chatItemsFor({}, items)).toMatchObject([
    { text, references: [file] },
    { commands: [{ inline: false }], queued: { text, references: [file] }, queue: [{ text, references: [file] }] }
  ])
  expect(chatItemsFor(modern, items)).toBe(items)
  expect(items[0]).toMatchObject({ references: [skill, file] })
})

it('keeps a scheduled conversation readable without modifying its stored target', () => {
  const id = '0bf1dbe0-fdc6-4191-846b-4cc2b0ee1942'
  const run = ScheduledRun.parse({ id, target: { kind: 'conversation', conversationId: id, text, references: [skill, file] },
    title: 'Check', agent: 'codex', notBefore: null, resetsAt: null, status: 'waiting', conversationId: id,
    attempts: 0, error: null, createdAt: 1, settledAt: null })
  expect(scheduledRunFor({}, run).target).toMatchObject({ text, references: [file] })
  expect(scheduledRunFor(modern, run)).toBe(run)
  expect(run.target).toMatchObject({ references: [skill, file] })
})
