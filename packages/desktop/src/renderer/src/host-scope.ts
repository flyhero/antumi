import { Component, createContext, createElement, useCallback, useContext, useRef, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import type { StoreApi } from 'zustand'
import type { HostKey } from '../../shared/backend-location'
import type { CoreState } from './host-store'
import { coreOf, hostKeys, subscribeHosts } from './hosts'
import { useWindow, type WindowState } from './window-store'

const ScopeContext = createContext<HostKey | null>(null)

// Everything under it belongs to one host: what useCore reads there, and where its actions go. There
// is none around the whole window: a list or a bar reads every host (useHosts), and a pane, a dialog
// or a row says whose it is (scopes.tsx).
export function HostScope({ host, children }: { host: HostKey; children?: ReactNode }): ReactElement {
  return createElement(ScopeContext.Provider, { value: host }, children)
}

class UnscopedError extends Error {}

// `named`: the host itself, for what is told which one and may stand outside any scope.
export function useHostKey(named?: HostKey): HostKey {
  const scoped = useContext(ScopeContext)
  const host = named ?? scoped
  if (host === null) throw new UnscopedError('no HostScope around this component')
  return host
}

// The scope there is, for what is drawn both inside one and out of any.
export const useHostKeyIfAny = (): HostKey | null => useContext(ScopeContext)

// A component that belongs to no host is a mistake to find while developing, where this lets it take
// the window down. In a release what is inside is left out and the rest of the window stays.
export class ScopeGuard extends Component<{ children?: ReactNode; strict?: boolean }, { error: unknown }> {
  static told = false
  override state: { error: unknown } = { error: null }
  static getDerivedStateFromError(error: unknown) { return { error } }
  override render(): ReactNode {
    const { error } = this.state
    if (error === null) return this.props.children
    if (!(error instanceof UnscopedError) || (this.props.strict ?? import.meta.env.DEV)) throw error
    if (!ScopeGuard.told) {
      ScopeGuard.told = true
      console.error('[antumi] a part of the window belongs to no host and is left out', error)
    }
    return null
  }
}

// What the host of the nearest HostScope says.
export function useCore<T>(select: (state: CoreState) => T): T {
  const useHostStore = coreOf(useHostKey())
  return useHostStore(select)
}

// What a component derives from what the window shows and what its host says together, as the task of
// the selected id is. The two stores change one after the other, so this reads both when it draws; as
// with useCore, the selector answers a plain value or something kept in a store.
export function useWindowAndCore<T>(select: (w: WindowState, s: CoreState) => T): T {
  const core = coreOf(useHostKey())
  const subscribe = useCallback((listener: () => void) => {
    const offWindow = useWindow.subscribe(listener)
    const offCore = core.subscribe(listener)
    return () => { offWindow(); offCore() }
  }, [core])
  return useSyncExternalStore(subscribe, () => select(useWindow.getState(), core.getState()), () => select(useWindow.getInitialState(), core.getInitialState()))
}

export type OfHost<T> = { host: HostKey; value: T }
type StoreOf<S> = (host: HostKey) => Pick<StoreApi<S>, 'getState' | 'subscribe'>

function subscribeEach<S>(storeOf: StoreOf<S>, listener: () => void): () => void {
  let offStores: (() => void)[] = []
  const follow = () => {
    offStores.forEach((off) => off())
    offStores = hostKeys().map((host) => storeOf(host).subscribe(listener))
  }
  follow()
  const offHosts = subscribeHosts(() => { follow(); listener() })
  return () => { offHosts(); offStores.forEach((off) => off()) }
}

// Every host's core store, as they come and go.
export const subscribeCores = (listener: () => void): (() => void) => subscribeEach(coreOf, listener)

type HostsRead<S, T> = { select: (state: S) => T; states: readonly S[]; list: readonly OfHost<T>[] }
type Same = (a: unknown, b: unknown) => boolean

function readEach<S, T>(storeOf: StoreOf<S>, select: (state: S) => T, same: Same, last: HostsRead<S, T> | null): HostsRead<S, T> {
  const keys = hostKeys()
  const states = keys.map((host) => storeOf(host).getState())
  const list = keys.map((host, i): OfHost<T> => {
    const state = storeOf(host).getState()
    const before = last?.list[i]
    const kept = before && before.host === host ? before : null
    if (kept && last?.select === select && last.states[i] === state) return kept
    const value = select(state)
    return kept && same(kept.value, value) ? kept : { host, value }
  })
  const unchanged = last !== null && last.list.length === list.length && list.every((each, i) => each === last.list[i])
  return { select, states, list: unchanged ? last.list : list }
}

// Each host is read only when its own state changed since, and the same list answers while no value
// differs: a change on one host leaves the others' values, and whoever shows them, as they were.
export const readHosts = <T>(select: (state: CoreState) => T, last: HostsRead<CoreState, T> | null): HostsRead<CoreState, T> => readEach(coreOf, select, Object.is, last)

// What each host's own copy of a small store says: a PerHostStore's `of`. `same`: for a selector that
// answers a new object of kept parts (zustand's shallow).
export function useEachHost<S, T>(storeOf: StoreOf<S>, select: (state: S) => T, same: Same = Object.is): readonly OfHost<T>[] {
  const last = useRef<HostsRead<S, T> | null>(null)
  const subscribe = useCallback((listener: () => void) => subscribeEach(storeOf, listener), [storeOf])
  const read = () => (last.current = readEach(storeOf, select, same, last.current)).list
  return useSyncExternalStore(subscribe, read, read)
}

// What every host says, for the lists that show them together. As with useCore, the selector answers
// a plain value or something kept in the store, unless `same` says how its answers are compared.
export const useHosts = <T>(select: (state: CoreState) => T, same: Same = Object.is): readonly OfHost<T>[] => useEachHost(coreOf, select, same)

export function useHostKeys(): readonly HostKey[] {
  return useSyncExternalStore(subscribeHosts, hostKeys, hostKeys)
}

// Work done for each host apart, kept while what that host's went on is the same: a change on one
// leaves the others' results as they were. `beside`: what every host's result depends on too.
export function useWorkedOut<S, T>(each: readonly OfHost<S>[], beside: readonly unknown[], work: (value: S, host: HostKey) => T): readonly OfHost<T>[] {
  const last = useRef<{ from: readonly OfHost<S>[]; beside: readonly unknown[]; list: readonly OfHost<T>[] } | null>(null)
  const before = last.current
  const besideSame = before !== null && before.beside.length === beside.length && beside.every((value, i) => Object.is(value, before.beside[i]))
  if (before && besideSame && before.from === each) return before.list
  const list = each.map((from): OfHost<T> => {
    const at = besideSame ? before.from.indexOf(from) : -1
    return before?.list[at] ?? { host: from.host, value: work(from.value, from.host) }
  })
  last.current = { from: each, beside, list }
  return list
}

// A list put together while drawing, whose entries stay the ones from before where they say the same:
// what several stores say of each host, for useWorkedOut to go on.
export function useKept<T>(list: readonly OfHost<T>[], same: Same): readonly OfHost<T>[] {
  const last = useRef<readonly OfHost<T>[]>([])
  const before = last.current
  const next = list.map((each) => {
    const known = before.find(({ host }) => host === each.host)
    return known && same(known.value, each.value) ? known : each
  })
  if (next.length !== before.length || next.some((each, i) => each !== before[i])) last.current = next
  return last.current
}
