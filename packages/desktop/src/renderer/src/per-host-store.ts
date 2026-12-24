import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { HostKey } from '../../shared/backend-location'
import { useHostKey } from './host-scope'
import { perHost } from './hosts'

// A small store of what one host says, beside its core store: a component reads its own host's, and
// code outside one names the host with `of`. As with coreOf, what is told of no host is kept nowhere.
export type PerHostStore<T> = { (): T; <U>(select: (state: T) => U): U; of(host: HostKey | null): UseBoundStore<StoreApi<T>> }

export function createPerHostStore<T>(initial: () => T): PerHostStore<T> {
  const fresh = () => create<T>()(initial)
  const kept = perHost(fresh)
  const of = (host: HostKey | null) => host === null ? fresh() : kept(host)
  function useOfHost(): T
  function useOfHost<U>(select: (state: T) => U): U
  function useOfHost<U>(select?: (state: T) => U): T | U {
    const useHostStore = of(useHostKey())
    return useHostStore((state): T | U => select ? select(state) : state)
  }
  return Object.assign(useOfHost, { of })
}
