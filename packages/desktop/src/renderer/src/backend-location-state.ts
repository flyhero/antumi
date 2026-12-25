import { useEffect } from 'react'
import { create } from 'zustand'
import type { ConnectedHost, HostChange, HostKey, HostPlaces } from '../../shared/backend-location'
import { addServer, editServer, hostPlaces, readHosts, removeServer, setHostOn, watchHosts } from './desktop-bridge'

// The hosts as main last told of them, on or off, for the settings page, the main menu and whoever
// needs a host's name. Main keeps them; what is here only shows them.
type Hosts = {
  hosts: readonly ConnectedHost[]
  // Where else the app can connect; null until main has said, and where it cannot.
  places: HostPlaces | null
  // Whether wsl.exe is being asked which distros there are.
  reading: boolean
  // The host whose details are open in the settings page.
  open: HostKey | null
  // The host being moved to where the app has one at a time (HarmonyOS), whose page is replaced then.
  movingTo: HostKey | null
}

export const useBackendLocation = create<Hosts>()(() => ({ hosts: [], places: null, reading: false, open: null, movingTo: null }))

export async function readHostPlaces(): Promise<void> {
  useBackendLocation.setState({ reading: true })
  try {
    const places = await hostPlaces()
    if (places) useBackendLocation.setState({ places })
  } finally {
    useBackendLocation.setState({ reading: false })
  }
}

export function useBackendLocationFeed(): void {
  useEffect(() => {
    void readHostPlaces()
    return watchHosts((hosts) => useBackendLocation.setState({ hosts }))
  }, [])
}

// Whether there is any host to choose besides this machine, now or by adding one.
export function useBackendLocationShown(): boolean {
  return useBackendLocation(({ hosts, places }) => elsewhere(hosts, places))
}

export const elsewhere = (hosts: readonly ConnectedHost[], places: HostPlaces | null): boolean =>
  (places !== null && (places.ssh || places.wsl !== 'no')) || hosts.some(({ key }) => key !== 'local')

// Asked again after a change: not every main tells of one by itself.
async function change(asked: Promise<HostChange>): Promise<HostChange> {
  const result = await asked
  const hosts = await readHosts()
  if (hosts) useBackendLocation.setState({ hosts })
  return result
}

// Where the app has one host at a time, switching another on moves the page there: it is covered until
// it is replaced, or shown again if the move did not land.
export async function switchHost(host: HostKey, on: boolean): Promise<HostChange> {
  const moves = on && window.antumi?.platform === 'ohos'
  if (moves) useBackendLocation.setState({ movingTo: host })
  const result = await change(setHostOn(host, on))
  if (moves && (result !== 'done' || useBackendLocation.getState().hosts.some(({ key, state }) => key === host && state === 'failed'))) useBackendLocation.setState({ movingTo: null })
  return result
}

export const connectServer = async (host: string, name: string): Promise<HostChange> => change(addServer({ host, ...(name ? { name } : {}) }))
export const renameServer = (key: HostKey, name: string): Promise<HostChange> => change(editServer({ key, name }))
export const allowSharedStorage = (key: HostKey, allow: boolean): Promise<HostChange> => change(editServer({ key, allowSharedStorage: allow }))
export const forgetServer = (key: HostKey): Promise<HostChange> => change(removeServer(key))

// The last host switched on stays on: without one there would be no app to use.
export const isLastOn = (hosts: readonly ConnectedHost[], host: ConnectedHost): boolean =>
  host.on && hosts.filter(({ on }) => on).length === 1

// Whether a host can be switched on: a distro only where wsl.exe says it is WSL 2.
export const canConnect = (host: ConnectedHost): boolean => host.location.kind !== 'wsl' || host.distro?.version === 2
