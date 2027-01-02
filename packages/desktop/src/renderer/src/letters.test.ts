import { describe, expect, it } from 'vitest'
import { dayOfUse, LetterState, letterYear, planLetter, unreadSpring, unreadYear, yearLetterDue } from './letters'

const startedAt = new Date(2026, 8, 28, 23, 30).getTime()
const plan = (today: string, activeDays = 50, read = 0, openedOn = '') => planLetter({ startedAt, activeDays }, { read, openedOn }, today)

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
    expect(LetterState.parse({ askOn: 3 })).toEqual({ askOn: '', read: 0, yearRead: 0, openedOn: '' })
  })
})

describe('the letter at the end of a year', () => {
  it('is out from the last days of December to two weeks into January', () => {
    expect(['2026-12-27', '2026-12-28', '2027-01-14', '2027-01-15'].map(letterYear)).toEqual([null, 2026, 2026, null])
  })

  it('comes only for a year it was written for', () => {
    expect(['2026-01-05', '2027-12-29', '2028-01-05'].map(letterYear)).toEqual([null, null, null])
  })

  it('goes to those who used it in that year, and keeps what was read before it was known', () => {
    expect(yearLetterDue({ startedAt, activeDays: 3 }, 2026)).toBe(true)
    expect(yearLetterDue({ startedAt, activeDays: 2 }, 2026)).toBe(false)
    expect(yearLetterDue({ startedAt: new Date(2027, 0, 2).getTime(), activeDays: 9 }, 2026)).toBe(false)
    expect(LetterState.parse({ askOn: '2027-01-05', read: 30 })).toEqual({ askOn: '2027-01-05', read: 30, yearRead: 0, openedOn: '' })
  })

  it('keeps three days from another letter, either way round', () => {
    const year = (today: string, openedOn: string) => unreadYear({ yearRead: 0, openedOn }, today)
    expect(['2027-01-05', '2027-01-07', '2027-01-08'].map((today) => year(today, '2027-01-05'))).toEqual([null, null, 2026])
    expect(plan('2027-01-05', 50, 30, '2027-01-04')).toEqual({ due: null, askOn: '2027-01-07' })
    expect(plan('2027-01-07', 50, 30, '2027-01-04').due).toBe(100)
    expect(unreadYear({ yearRead: 2026, openedOn: '' }, '2027-01-05')).toBeNull()
  })

  it('does not wait where that would lose the letter, or for a day still to come', () => {
    expect(unreadYear({ yearRead: 0, openedOn: '2027-01-12' }, '2027-01-12')).toBe(2026)
    expect(plan('2027-01-18', 50, 30, '2027-01-17').due).toBe(100)
    expect(unreadYear({ yearRead: 0, openedOn: '2027-06-01' }, '2027-01-05')).toBe(2026)
  })
})

describe('Spring Festival letter', () => {
  const saved = LetterState.parse({ read: 100, yearRead: 2026, askOn: '9999-12-31' })
  const spring = (today: string, openedOn = '') => unreadSpring({ ...saved, openedOn }, today, 'zh-CN')

  it('reaches Chinese readers from New Year’s Eve through the Lantern Festival even after the last milestone', () => {
    expect(spring('2027-02-04')).toBeNull()
    expect(spring('2027-02-05')).toEqual({ letter: 'spring', year: 2027, day: 0 })
    expect(spring('2027-02-06')?.day).toBe(1)
    expect(spring('2027-02-20')?.day).toBe(15)
    expect(spring('2027-02-21')).toBeNull()
    expect(unreadSpring(saved, '2027-02-06', 'en')).toBeNull()
  })

  it('comes back next year, and keeps the usual gap unless the letter would expire', () => {
    const read = { ...saved, springRead: 2027 }
    expect(unreadSpring(read, '2027-02-20', 'zh-CN')).toBeNull()
    expect(unreadSpring(read, '2028-01-26', 'zh-CN')?.year).toBe(2028)
    expect(spring('2027-02-06', '2027-02-05')).toBeNull()
    expect(spring('2027-02-08', '2027-02-05')?.day).toBe(3)
    expect(spring('2027-02-20', '2027-02-19')?.day).toBe(15)
  })

  it('keeps a milestone that coincides with the greeting', () => {
    const use = { startedAt: new Date(2027, 0, 31).getTime(), activeDays: 5 }
    const state = { read: 0, openedOn: '2027-02-06' }
    expect(planLetter(use, state, '2027-02-06')).toEqual({ due: null, askOn: '2027-02-09' })
    expect(planLetter(use, state, '2027-02-09').due).toBe(7)
  })
})
