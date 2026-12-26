import { useEffect, useState } from 'react'
import type { Milestones } from '@antumi/protocol'
import { dayKey } from './day-key'
import { useHosts } from './host-scope'
import type { CoreState } from './host-store'
import { planLetter, type LetterDay } from './letters'
import { setPreference, usePreferences } from './preferences'

export type DueLetter = { letter: LetterDay; use: Milestones; today: string }

// Undefined until the host is there to ask; null where its core is from before letters.
const milestonesRpc = (state: CoreState) => state.connection !== 'connected' || !state.rpc ? undefined : state.rpc.features.includes('milestones') ? state.rpc : null

// The letter waiting today, or undefined until that is known. Asks core only from the day one may be due, and of several computers
// goes by the one used longest.
export function useDueLetter(): DueLetter | null | undefined {
  const hosts = useHosts(milestonesRpc)
  const [due, setDue] = useState<DueLetter | null | undefined>(() => usePreferences.getState().letters.askOn > dayKey(new Date()) ? null : undefined)
  useEffect(() => {
    const today = dayKey(new Date())
    const rpcs = hosts.flatMap(({ value }) => value ? [value] : [])
    if (usePreferences.getState().letters.askOn > today) return
    if (rpcs.length === 0) {
      if (hosts.every(({ value }) => value === null)) setDue(null)
      return
    }
    let live = true
    void Promise.allSettled(rpcs.map((rpc) => rpc.call('milestones.get', {}))).then((replies) => {
      const [first, ...others] = replies.flatMap((reply) => reply.status === 'fulfilled' ? [reply.value] : [])
      if (!live) return
      if (!first) { setDue(null); return }
      const use = others.reduce((longest, next) => next.startedAt < longest.startedAt ? next : longest, first)
      const { letters } = usePreferences.getState()
      const plan = planLetter(use, letters.read, today)
      if (plan.askOn !== letters.askOn) setPreference('letters', { ...letters, askOn: plan.askOn })
      setDue(plan.due === null ? null : { letter: plan.due, use, today })
    })
    return () => { live = false }
  }, [hosts])
  return due
}

export function markLetterRead(letter: LetterDay): void {
  setPreference('letters', { ...usePreferences.getState().letters, read: letter })
}
