import type { ConnectedHost, HostKey, HostPlaces } from '../../shared/backend-location'
import type { StatusLevel } from './components/RowStatus'
import { useBackendLocation } from './backend-location-state'
import { t } from './i18n'

// What a host is called: the name the user gave it, else its place.
export function hostLabel(host: Pick<ConnectedHost, 'name' | 'location'>): string {
  if (host.name) return host.name
  switch (host.location.kind) {
    case 'local': return t('BackendLocation.local')
    case 'wsl': return t('BackendLocation.wsl', { distro: host.location.distro })
    case 'ssh': return t('BackendLocation.ssh', { host: host.location.host })
  }
}

export function useHostOf(key: HostKey): ConnectedHost | null {
  return useBackendLocation(({ hosts }) => hosts.find((host) => host.key === key) ?? null)
}

// The host already connected that this one is the same computer as.
export function sameComputer(host: ConnectedHost): string | null {
  if (host.sameAs === undefined) return null
  const first = useBackendLocation.getState().hosts.find(({ key }) => key === host.sameAs)
  return first ? hostLabel(first) : host.sameAs
}

// How a host fares, in a word or two; one that cannot talk to this app says that before anything else.
export function hostStatus(host: ConnectedHost): string {
  const same = sameComputer(host)
  if (same !== null) return t('HostNotice.sameComputer', { host: same })
  if (host.mismatch && (host.state === 'up' || host.state === 'interrupted')) return t('BackendLocation.stateMismatch')
  switch (host.state) {
    case 'off': return t('BackendLocation.stateOff')
    case 'starting': return t('BackendLocation.stateStarting')
    case 'up': return host.browserProblem === undefined ? t('BackendLocation.stateUp') : t('HostNotice.noBrowser')
    case 'interrupted': return t('BackendLocation.stateInterrupted')
    case 'failed': return t('BackendLocation.stateFailed')
  }
}

export function hostLevel(host: ConnectedHost): StatusLevel {
  if (host.sameAs !== undefined) return 'warning'
  switch (host.state) {
    case 'off': return 'muted'
    case 'starting': return 'progress'
    case 'up': return host.mismatch || host.browserProblem !== undefined ? 'warning' : 'ok'
    case 'interrupted': return 'warning'
    case 'failed': return 'danger'
  }
}

// What the page says can be connected, by what this computer can reach: WSL only exists on Windows,
// and naming it elsewhere promises rows that never come.
export function placesDescription(places: HostPlaces | null): string {
  const wsl = places !== null && places.wsl !== 'no'
  if (wsl && places.ssh) return t('BackendLocation.description')
  return wsl ? t('BackendLocation.descriptionWsl') : t('BackendLocation.descriptionServers')
}
