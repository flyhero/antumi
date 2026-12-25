import { useMemo } from 'react'
import type { Routine, ScheduledRun } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { useHostForNew } from './front-host'
import { useShownHosts } from './host-filter'
import { useInterruptedHosts, useSeveralHosts } from './host-links'
import { useHosts, type OfHost } from './host-scope'
import { usePreferences } from './preferences'
import { useWindow } from './window-store'
import { openQueueRuns } from './schedules'

// What runs later on every connected computer, the routines and the reservations, as one list each.
// With one computer each is that computer's own, in its order.

export type OnHost<T> = { host: HostKey; item: T }

const ofHost = <T>({ host, value }: OfHost<readonly T[]>): OnHost<T>[] => value.map((item) => ({ host, item }))

// The oldest first, as each computer lists its own.
export function mergedRoutines(each: readonly OfHost<readonly Routine[]>[]): OnHost<Routine>[] {
  const all = each.flatMap(ofHost)
  return each.length > 1 ? all.sort((a, b) => a.item.createdAt - b.item.createdAt) : all
}

// The queues stay one after another: the order runs go in is each computer's own, and says nothing of
// another's. What is over goes by when it was.
export function mergedSchedules(each: readonly OfHost<readonly ScheduledRun[]>[]): { queues: OfHost<ScheduledRun[]>[]; settled: OnHost<ScheduledRun>[] } {
  const queues = each.map(({ host, value }) => ({ host, value: openQueueRuns(value) }))
  // A routine's runs are the routine's to show (RoutinesView), not the queue's.
  const settled = each.flatMap(({ host, value }, i) => ofHost({ host, value: value.filter((run) => !queues[i]?.value.includes(run) && run.target.kind !== 'routine') }))
  const at = ({ item }: OnHost<ScheduledRun>) => item.settledAt ?? item.createdAt
  return { queues, settled: each.length > 1 ? settled.sort((a, b) => at(b) - at(a)) : settled }
}

// One list, or one for each computer that has any.
export function listsOf<T>(rows: readonly OnHost<T>[], byHost: boolean): { host: HostKey | null; rows: readonly OnHost<T>[] }[] {
  if (!byHost) return [{ host: null, rows }]
  return [...new Set(rows.map(({ host }) => host))].map((host) => ({ host, rows: rows.filter((row) => row.host === host) }))
}

// The computers shown and how, and where a new one is made: of those shown, the one the page was opened
// from, else as any new thing; never on one that cannot take it now.
export function useLaterHosts(): { several: boolean; shown: readonly HostKey[]; byHost: boolean; newHost: HostKey } {
  const { hosts, shown } = useShownHosts('laterHiddenHosts')
  const byHost = usePreferences((p) => p.laterByHost)
  const several = useSeveralHosts()
  const interrupted = useInterruptedHosts()
  const opened = useWindow((w) => w.routinesHost)
  const wanted = useHostForNew()
  const able = useHosts((s) => s.rpc?.features.includes('routines') ?? false)
  return useMemo(() => {
    if (!several) return { several, shown: shown.length > 0 ? shown : [wanted], byHost: false, newHost: wanted }
    const takes = (host: HostKey | null): host is HostKey => host !== null && hosts.includes(host) && !interrupted(host) && able.some((each) => each.host === host && each.value)
    const offered = [opened, wanted, ...hosts]
    return { several, shown, byHost, newHost: offered.find((host) => takes(host) && shown.includes(host)) ?? offered.find(takes) ?? wanted }
  }, [hosts, shown, byHost, several, interrupted, opened, wanted, able])
}
