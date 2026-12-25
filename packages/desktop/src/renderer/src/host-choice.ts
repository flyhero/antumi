import { useMemo } from 'react'
import type { ConnectedHost, HostKey } from '../../shared/backend-location'
import { useBackendLocation } from './backend-location-state'
import { useHostKey } from './host-scope'
import { coreOf } from './hosts'

// The hosts there are to choose from where a page or a form asks which one it is about: those switched
// on, this machine first, and one computer once. With fewer than two there is nothing to choose, and nothing asks.
export function hostsToChoose(hosts: readonly ConnectedHost[]): readonly ConnectedHost[] {
  const on = hosts.filter((host) => host.on && host.sameAs === undefined)
  return [...on.filter(({ key }) => key === 'local'), ...on.filter(({ key }) => key !== 'local')]
}

export function useHostsToChoose(): readonly ConnectedHost[] {
  const hosts = useBackendLocation((s) => s.hosts)
  return useMemo(() => hostsToChoose(hosts), [hosts])
}

export const useChoosesHost = (): boolean => useHostsToChoose().length > 1

// Whether what is shown here is another computer's: only then does a page say whose anything on it is.
export function useAnotherChosen(): boolean {
  const host = useHostKey()
  return useChoosesHost() && host !== 'local'
}

// Answering, and speaking this app's language: one that is not can be looked for, not worked on.
export const answers = (host: ConnectedHost): boolean => host.state === 'up' && !host.mismatch

// Before main has told of a host, whether the window is connected to it says as much.
export function hostIsUp(key: HostKey): boolean {
  const told = useBackendLocation.getState().hosts.find((host) => host.key === key)
  return told ? told.on && answers(told) : coreOf(key).getState().connection === 'connected'
}
