import { ConnectedHost, type HostKey } from '../../shared/backend-location'
import { useBackendLocation } from './backend-location-state'

// Hosts as main tells the window of them, for what draws or decides by their state.
export function told(key: HostKey, state: ConnectedHost['state'] = 'up', patch: Partial<ConnectedHost> = {}): ConnectedHost {
  const location = key === 'local' ? { kind: 'local' } : { kind: 'ssh', host: key.slice(4) }
  return ConnectedHost.parse({
    key, location, name: null, on: true, state, problem: null, version: null, newer: false, mismatch: null, distro: null,
    access: state === 'up' ? { where: key === 'local' ? null : location, filesHere: key === 'local' } : null, ...patch
  })
}

export const tellHosts = (...hosts: ConnectedHost[]): void => { useBackendLocation.setState({ hosts }) }
