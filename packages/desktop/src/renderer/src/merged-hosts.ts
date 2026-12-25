import { useMemo, useRef } from 'react'
import type { WorkFailureNotice } from '@antumi/protocol'
import { useHosts, type OfHost } from './host-scope'
import type { CoreState } from './host-store'

type Records<T> = Readonly<Record<string, T>>

// What several hosts list by id, as one; an id two of them have is the first's, as hostOf says. With one host it is that host's own record,
// so nothing is copied and what is derived from it is kept as before.
export function mergedRecords<T>(each: readonly OfHost<Records<T>>[]): Records<T> {
  const [first] = each
  if (each.length <= 1) return first?.value ?? {}
  const all: Record<string, T> = {}
  for (const { value } of each) for (const [id, record] of Object.entries(value)) if (!Object.hasOwn(all, id)) all[id] = record
  return all
}

const NONE: Records<never> = {}

// Lists already in order, as one in that order. One host's is that very list.
export function inOrder<T>(lists: readonly (readonly T[])[], order: (a: T, b: T) => number): readonly T[] {
  return lists.length === 1 && lists[0] ? lists[0] : lists.flat().sort(order)
}

// For the small windows, which hold only what waits or works: the lists of the main window go over
// each host apart instead (usePerHostMemo).
export function useMerged<T>(select: (state: CoreState) => Records<T>): Records<T> {
  const each = useHosts(select)
  return useMemo(() => each.length === 0 ? NONE : mergedRecords(each), [each])
}

const workFailure = (state: CoreState) => state.workFailure

// The failure told of last, from whichever host.
export function useLatestWorkFailure(): WorkFailureNotice | null {
  const each = useHosts(workFailure)
  const last = useRef<{ each: typeof each; failure: WorkFailureNotice | null }>({ each: [], failure: null })
  if (last.current.each !== each) {
    const before = last.current
    const came = each.find((now) => now.value && !before.each.some(({ value }) => value === now.value))
    const kept = each.some(({ value }) => value === before.failure) ? before.failure : null
    last.current = { each, failure: came?.value ?? kept }
  }
  return last.current.failure
}
