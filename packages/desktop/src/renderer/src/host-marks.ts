import { useMemo } from 'react'
import type { HostKey } from '../../shared/backend-location'
import { useInterruptedHosts, useListedHosts } from './host-links'
import type { Preferences } from './preferences'

// Where a list says which computer something is on. This computer's goes without saying: what has no
// mark is on it. A heading that says it says it for the rows under it.

const THIS_COMPUTER: HostKey = 'local'

// `name`: which computer, and that it is out of reach where it is; `state`: only that, of one that
// needs no naming; `hosts`: every computer of a group that is on several.
export type RowMark = 'name' | 'state' | null
export type HeadingMark = RowMark | 'hosts'
export type HostMarks = { heading: HeadingMark; row: (host: HostKey) => RowMark }

export type MarkedHosts = { listed: readonly HostKey[]; interrupted: (host: HostKey) => boolean }
// `host` and `project` as a conversation group has them: the one computer it is of, and its project.
export type MarkedGroup = { hosts: readonly HostKey[]; host?: HostKey; project?: string | null }

const NONE: HostMarks = { heading: null, row: () => null }

export function hostMarks({ listed, interrupted }: MarkedHosts, by: Preferences['conversationGroup'], group: MarkedGroup | null): HostMarks {
  if (listed.length < 2) return NONE
  const lost = (host: HostKey): RowMark => interrupted(host) ? 'state' : null
  const row = (host: HostKey): RowMark => host === THIS_COMPUTER ? lost(host) : 'name'
  const [host] = group?.hosts ?? []
  // By computer, the heading's own text is the name.
  if (by === 'host' && group?.host) return { heading: lost(group.host), row: () => null }
  if (by !== 'project' || !group?.project || !host) return { heading: null, row }
  return group.hosts.length > 1 ? { heading: 'hosts', row } : { heading: row(host), row: () => null }
}

export function useHostMarks(): (by: Preferences['conversationGroup'], group: MarkedGroup | null) => HostMarks {
  const listed = useListedHosts()
  const interrupted = useInterruptedHosts()
  return useMemo(() => (by, group) => hostMarks({ listed, interrupted }, by, group), [listed, interrupted])
}

// For what stands under no heading that names a computer.
export const useRowMark = (): ((host: HostKey) => RowMark) => {
  const marks = useHostMarks()
  return useMemo(() => marks('none', null).row, [marks])
}
