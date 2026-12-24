import { describe, expect, it } from 'vitest'
import { JUMP_PAGES, jumpToEntry } from './chat-jump'

// A chat whose pages, newest first, hold entries on the page or inside a closed fold.
function chat(pages: readonly { shown?: readonly string[]; folded?: Readonly<Record<string, string>> }[], over: { failsAt?: number; leavesAt?: number } = {}) {
  let loaded = 1
  const opened = new Set<string>()
  const visible = (key: string) => pages.slice(0, loaded).some((page) => page.shown?.includes(key) || opened.has(page.folded?.[key] ?? ''))
  return {
    opened,
    loaded: () => loaded,
    show: visible,
    foldOf: (key: string) => pages.slice(0, loaded).map((page) => page.folded?.[key]).find((fold) => fold !== undefined) ?? null,
    open: (fold: string) => { opened.add(fold) },
    settled: async () => {},
    loadOlder: async () => {
      if (loaded === over.failsAt) return 'failed' as const
      if (loaded >= pages.length) return 'done' as const
      loaded++
      return 'loaded' as const
    },
    left: () => over.leavesAt !== undefined && loaded >= over.leavesAt
  }
}

describe('jumpToEntry', () => {
  it('goes straight to an entry on the page, loading nothing', async () => {
    const here = chat([{ shown: ['a'] }, { shown: ['b'] }])
    expect(await jumpToEntry('a', here)).toBe('shown')
    expect(here.loaded()).toBe(1)
  })

  it('opens the fold that holds it first', async () => {
    const here = chat([{ folded: { a: 'fold:1' } }])
    expect(await jumpToEntry('a', here)).toBe('shown')
    expect([...here.opened]).toEqual(['fold:1'])
  })

  it('loads older messages until it is there, folded or not', async () => {
    const here = chat([{}, {}, { folded: { a: 'fold:1' } }, {}])
    expect(await jumpToEntry('a', here)).toBe('shown')
    expect(here.loaded()).toBe(3)
  })

  it('says when the chat does not have it, or the history did not load', async () => {
    expect(await jumpToEntry('gone', chat([{}, {}]))).toBe('missing')
    expect(await jumpToEntry('a', chat([{}, { shown: ['a'] }], { failsAt: 1 }))).toBe('failed')
  })

  it('stops after so many pages, and once the user has moved on', async () => {
    const long = chat(Array.from({ length: JUMP_PAGES + 5 }, () => ({})))
    expect(await jumpToEntry('gone', long)).toBe('missing')
    expect(long.loaded()).toBe(JUMP_PAGES + 1)
    expect(await jumpToEntry('a', chat([{}, { shown: ['a'] }], { leavesAt: 2 }))).toBe('left')
  })
})
