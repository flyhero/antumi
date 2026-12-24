import { describe, expect, it, vi } from 'vitest'
import { MessageAdditions } from './message-additions'
import { MEMORY_RECALL_MS } from './plugin-memory'
import type { PromptAddition } from './plugin-prompt-context'

const addition = (text: string): PromptAddition => ({ text: `\n\n${text}`, references: [{ start: 2, end: 2 + text.length, target: { kind: 'file', path: `/${text}`, relative: null } }] })

describe('what goes after a message', () => {
  it('puts what the memory store remembers after plugins\' context, each reference over its own block', async () => {
    const both = new MessageAdditions({ prepare: async () => addition('context') }, { recall: async () => addition('memory') })
    const ready = await both.prepare('c1', 'hi')
    expect(ready?.text).toBe('\n\ncontext\n\nmemory')
    expect(ready?.references.map(({ start, end }) => ready.text.slice(start, end))).toEqual(['context', 'memory'])
    expect(await new MessageAdditions({ prepare: async () => null }, { recall: async () => addition('memory') }).prepare('c1', 'hi')).toEqual(addition('memory'))
    expect(await new MessageAdditions({ prepare: () => null }, { recall: async () => null }).prepare('c1', 'hi')).toBeNull()
  })

  it('asks both at once', () => {
    const recall = vi.fn(() => new Promise<null>(() => {}))
    void new MessageAdditions({ prepare: () => new Promise(() => {}) }, { recall }).prepare('c1', 'hi')
    expect(recall).toHaveBeenCalledTimes(1)
  })

  it('keeps instructions in line with what is typed to the same agent', async () => {
    const answers: Array<(value: null) => void> = []
    const additions = new MessageAdditions(undefined, { recall: () => new Promise((resolve) => { answers.push(resolve) }) })
    const sent: string[] = []
    void additions.instructed('c1', 'steer')?.then(() => sent.push('steer'))
    void additions.prepare('c1', 'typed')?.then(() => sent.push('typed'))
    answers[1]!(null)
    await new Promise((resolve) => setTimeout(resolve))
    expect(sent).toEqual([])
    answers[0]!(null)
    await new Promise((resolve) => setTimeout(resolve))
    expect(sent).toEqual(['steer', 'typed'])
  })

  it('has nothing to wait for when neither is asked', () => {
    expect(new MessageAdditions().prepare('c1', 'hi')).toBeNull()
    expect(new MessageAdditions({ prepare: () => null }, { recall: () => null }).prepare('c1', 'hi')).toBeNull()
  })

  it('keeps a conversation\'s messages in the order they were sent, and holds up no other', async () => {
    const answers = new Map<string, (value: null) => void>()
    const additions = new MessageAdditions(undefined, { recall: (_id, text) => text.startsWith('/') ? null : new Promise((resolve) => { answers.set(text, resolve) }) })
    const sent: string[] = []
    void additions.prepare('c1', 'first')?.then(() => sent.push('first'))
    void additions.prepare('c1', 'second')?.then(() => sent.push('second'))
    // Nothing to ask about, but still behind the two.
    void additions.prepare('c1', '/third')?.then(() => sent.push('third'))
    expect(additions.prepare('c2', '/elsewhere')).toBeNull()
    answers.get('second')!(null)
    await new Promise((resolve) => setTimeout(resolve))
    expect(sent).toEqual([])
    answers.get('first')!(null)
    await new Promise((resolve) => setTimeout(resolve))
    expect(sent).toEqual(['first', 'second', 'third'])
    expect(additions.prepare('c1', '/later')).toBeNull()
  })

  it('holds a message until the one before it has gone, or failed to', async () => {
    let answer = (_value: null) => {}
    const additions = new MessageAdditions(undefined, { recall: (_id, text) => text === 'first' ? new Promise((resolve) => { answer = resolve }) : text === 'later' ? null : Promise.resolve(null) })
    const gone: string[] = []
    const settle = () => new Promise((resolve) => setTimeout(resolve))
    const ways = new Map<string, { resolve(): void; reject(error: Error): void }>()
    const send = (text: string) => additions.sending('c1', additions.prepare('c1', text)!, () => new Promise<void>((resolve, reject) => {
      gone.push(text)
      ways.set(text, { resolve, reject })
    }))
    const first = send('first')
    const second = send('second')
    const third = send('third')
    answer(null)
    await settle()
    expect(gone).toEqual(['first'])
    ways.get('first')!.resolve()
    await first
    await settle()
    expect(gone).toEqual(['first', 'second'])
    ways.get('second')!.reject(new Error('refused'))
    await expect(second).rejects.toThrow('refused')
    await settle()
    expect(gone).toEqual(['first', 'second', 'third'])
    ways.get('third')!.resolve()
    await third
    await settle()
    expect(additions.prepare('c1', 'later')).toBeNull()
  })

  it('lets later messages go when one before them is stuck on its way', async () => {
    vi.useFakeTimers()
    try {
      const additions = new MessageAdditions(undefined, { recall: async () => null })
      const gone: string[] = []
      void additions.sending('c1', additions.prepare('c1', 'stuck')!, () => new Promise(() => {}))
      void additions.sending('c1', additions.prepare('c1', 'next')!, async () => { gone.push('next') })
      await vi.advanceTimersByTimeAsync(MEMORY_RECALL_MS - 1)
      expect(gone).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(gone).toEqual(['next'])
    } finally { vi.useRealTimers() }
  })
})
