import { vi } from 'vitest'
import type { ChatItem } from '@antumi/protocol'
import { memoryBlock } from './added-block'
import { MessageAdditions } from './message-additions'
import { PluginMemory, type MemoryRoots, type PluginMemoryDeps } from './plugin-memory'
import { PluginRateLimits } from './plugin-rate-limits'

// A memory store that always remembers one thing, over the conversations a test has.
export const REMEMBERED = memoryBlock('Mem0', 'Prefers pnpm.')
export function memoryFixture(roots: Pick<MemoryRoots, 'conversation'> & Partial<MemoryRoots>) {
  const recall = vi.fn<PluginMemoryDeps['recall']>(async () => ({ text: 'Prefers pnpm.' }))
  const remember = vi.fn<PluginMemoryDeps['remember']>(async () => {})
  const memory = new PluginMemory({
    store: () => ({ id: 'acme.mem', declaration: { label: 'Mem0', remember: true }, readsConversations: true }), recall, remember, project: async () => null,
    roots: { squadRun: () => null, outsideTask: () => false, taskCaller: () => null, ...roots },
    limits: new PluginRateLimits(), putText: async () => '/pasted/memory.txt', changed() {}, log() {}
  })
  memory.rebuild()
  return { memory, additions: new MessageAdditions(undefined, memory), recall, remember, asked: () => recall.mock.calls.map((call) => call[1].text) }
}

// What the references marked as memory cover in each of the user's messages.
export function memoriesIn(items: readonly ChatItem[]): string[][] {
  return items.flatMap((item) => item.kind === 'user' ? [(item.references ?? []).flatMap((reference) =>
    reference.target.kind === 'file' && reference.target.pasted?.origin?.memory ? [item.text.slice(reference.start, reference.end)] : [])] : [])
}
