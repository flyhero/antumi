import type { HostKey } from '../../shared/backend-location'
import { useBackendLocation } from './backend-location-state'
import { hostsToChoose, useChoosesHost } from './host-choice'
import { hostName, useHostLinks } from './host-links'
import { useHostKey } from './host-scope'

// Where something kept on a host is, for a text that says where: `there` is on another computer, by
// its name; else it is on this one, as the text says to a window that is on one host only.
export type HostPlace = { place: 'here' | 'there'; host: string }
// For what is said of no host in particular.
export const HERE: HostPlace = { place: 'here', host: '' }

const placeOf = (host: HostKey, several: boolean): HostPlace => ({ place: several && host !== 'local' ? 'there' : 'here', host: hostName(host) })

export const hostPlace = (host: HostKey): HostPlace => placeOf(host, hostsToChoose(useBackendLocation.getState().hosts).length > 1)

export function useHostPlace(): HostPlace {
  useHostLinks((links) => links)
  return placeOf(useHostKey(), useChoosesHost())
}

// For a control with room for a few words, where a long name would push what is said of the computer
// out of view. Its form or title names it in full.
const SHORT_NAME = 18
export function inShort(at: HostPlace): HostPlace {
  const name = [...at.host]
  return name.length <= SHORT_NAME ? at : { ...at, host: `${name.slice(0, SHORT_NAME - 1).join('').trimEnd()}…` }
}
