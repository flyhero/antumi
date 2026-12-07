import { describe, expect, it } from 'vitest'
import { applySidebarOrder, moveSidebarItem } from './sidebar-order'

const ids = (id: string) => id

describe('sidebar manual order', () => {
  it('keeps the saved order and appends new entries in their incoming order', () => {
    expect(applySidebarOrder(['new', 'first', 'second', 'more'], ['second', 'missing', 'first'], ids))
      .toEqual(['second', 'first', 'new', 'more'])
  })

  it('keeps the saved positions of hidden entries when moving a visible row', () => {
    const saved = ['a', 'hidden', 'b', 'c']
    const visible = ['c', 'a', 'b', 'new']
    const moved = moveSidebarItem(saved, visible, 'c', 'b', 'before')
    expect(moved).toEqual(['a', 'hidden', 'c', 'b', 'new'])
    expect(moveSidebarItem(moved ?? [], visible, 'c', 'new', 'after')).toEqual(['a', 'hidden', 'b', 'new', 'c'])
  })

  it('ignores drops on the dragged row or outside the active order', () => {
    expect(moveSidebarItem(['a'], ['a'], 'a', 'a', 'after')).toBeUndefined()
    expect(moveSidebarItem(['a', 'elsewhere'], ['a'], 'a', 'elsewhere', 'before')).toBeUndefined()
  })
})
