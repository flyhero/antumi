import { describe, expect, it } from 'vitest'
import { dayOfUse, LetterState, planLetter } from './letters'

const startedAt = new Date(2026, 8, 28, 23, 30).getTime()
const plan = (today: string, activeDays = 50, read = 0) => planLetter({ startedAt, activeDays }, read, today)

describe('planLetter', () => {
  it('asks again only on the day a letter may come', () => {
    expect(plan('2026-09-28')).toEqual({ due: null, askOn: '2026-10-04' })
    expect(plan('2026-10-19')).toEqual({ due: null, askOn: '2026-10-27' })
    expect(plan('2026-11-20')).toEqual({ due: null, askOn: '2027-01-05' })
    expect(plan('2027-01-20')).toEqual({ due: null, askOn: '9999-12-31' })
  })

  it('gives each letter on its day, or in the two weeks after', () => {
    expect(plan('2026-10-04').due).toBe(7)
    expect(plan('2026-10-27').due).toBe(30)
    expect(plan('2027-01-05').due).toBe(100)
    expect(plan('2027-01-19').due).toBe(100)
    expect(dayOfUse(startedAt, '2027-01-05')).toBe(100)
  })

  it('waits for use, a day at a time', () => {
    expect(plan('2026-10-04', 2)).toEqual({ due: null, askOn: '2026-10-05' })
    expect(plan('2027-01-05', 19).due).toBeNull()
  })

  it('leaves an envelope out until it is opened, or its two weeks are up', () => {
    expect(plan('2026-10-18').due).toBe(7)
    expect(plan('2026-10-19').due).toBeNull()
    expect(plan('2026-10-04', 5, 7)).toEqual({ due: null, askOn: '2026-10-27' })
    expect(plan('2026-10-27', 9, 7).due).toBe(30)
    expect(plan('2027-01-05', 50, 100)).toEqual({ due: null, askOn: '9999-12-31' })
  })

  it('starts over from saved state it cannot read', () => {
    expect(LetterState.parse({ askOn: 3 })).toEqual({ askOn: '', read: 0 })
  })
})
