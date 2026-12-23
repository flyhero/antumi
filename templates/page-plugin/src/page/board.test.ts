import { describe, expect, it } from 'vitest'
import { filterFrom, statusLabel, visibleRows } from './board.js'

const row = (id: string, status: string) => ({ id, title: id, status, projects: [], awaitingInput: false })

describe('board', () => {
  it('filters by status', () => {
    const rows = [row('a', 'running'), row('b', 'review')]
    expect(visibleRows(rows, 'all')).toEqual(rows)
    expect(visibleRows(rows, 'review').map((item) => item.id)).toEqual(['b'])
  })

  it('restores the filter, or shows all when what was kept is not one', () => {
    expect(filterFrom({ filter: 'review' })).toBe('review')
    for (const state of [null, 'review', {}, { filter: 'gone' }]) expect(filterFrom(state)).toBe('all')
  })

  it('names a status in the interface language, and one it does not know as it is', () => {
    expect(statusLabel('review', 'zh-CN')).toBe('评审')
    expect(statusLabel('review', 'pt-BR')).toBe('Review')
    expect(statusLabel('paused', 'en')).toBe('paused')
  })
})
