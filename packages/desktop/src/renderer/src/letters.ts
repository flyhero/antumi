import type { Milestones } from '@antumi/protocol'
import { z } from 'zod'
import { addDays, dayKey, daysBetween } from './day-key'

// The letters from Antumi's author: on which day of use each comes, and on how many days an agent
// must have worked by then, so that one who only installed it is not thanked for using it.
const LETTERS = [{ day: 7, active: 3 }, { day: 30, active: 8 }, { day: 100, active: 20 }] as const
export type LetterDay = (typeof LETTERS)[number]['day']
// An envelope stays out this many more days, or until opened: longer than a holiday away.
const GRACE_DAYS = 14
const NEVER = '9999-12-31'

export const LetterState = z.object({
  // Core is not asked before this day; empty, it has not been yet.
  askOn: z.string(),
  // The latest letter opened, by its day; 0 for none.
  read: z.number()
}).catch({ askOn: '', read: 0 })
export type LetterState = z.infer<typeof LetterState>

// The letter whose envelope is out today, if any, and the next day worth asking again.
export function planLetter(use: Pick<Milestones, 'startedAt' | 'activeDays'>, read: number, today: string): { due: LetterDay | null; askOn: string } {
  const start = dayKey(new Date(use.startedAt))
  for (const { day, active } of LETTERS) {
    const first = addDays(start, day - 1)
    if (read >= day || today > addDays(first, GRACE_DAYS)) continue
    if (today < first) return { due: null, askOn: first }
    return use.activeDays >= active ? { due: day, askOn: today } : { due: null, askOn: addDays(today, 1) }
  }
  return { due: null, askOn: NEVER }
}

// Which day of use today is, the first being 1.
export const dayOfUse = (startedAt: number, today: string): number => daysBetween(dayKey(new Date(startedAt)), today) + 1
