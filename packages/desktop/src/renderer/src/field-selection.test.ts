import { expect, it } from 'vitest'
import { selectionOf, within } from './field-selection'

const field = (selectionStart: number, selectionEnd: number, selectionDirection: 'forward' | 'backward' | 'none' = 'none') => ({ value: 'a new title', selectionStart, selectionEnd, selectionDirection })

it('keeps where the cursor is and which end of a selection moves', () => {
  expect(selectionOf(field(3, 3))).toEqual({ anchor: 3, head: 3 })
  expect(selectionOf(field(2, 5, 'forward'))).toEqual({ anchor: 2, head: 5 })
  expect(selectionOf(field(2, 5, 'backward'))).toEqual({ anchor: 5, head: 2 })
  expect(selectionOf(null)).toBeUndefined()
})

it('goes to the end of a text that is shorter by now', () => {
  expect(within({ anchor: 2, head: 9 }, 5)).toEqual({ anchor: 2, head: 5 })
  expect(within({ anchor: 9, head: 9 }, 0)).toEqual({ anchor: 0, head: 0 })
})
