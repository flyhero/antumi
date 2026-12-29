import { useState, type ComponentProps } from 'react'
import { useHostKeyIfAny, useHostKeys } from '../host-scope'
import { coreOf, perHost } from '../hosts'

// Counts jump as a connection loads what it holds, and that is no news; only a change once it has
// settled is marked.
const SETTLE_MS = 2000
const settlingOf = perHost((host) => {
  const core = coreOf(host)
  const from = (connection: ReturnType<typeof core.getState>['connection']) => connection === 'connected' ? Date.now() + SETTLE_MS : Number.POSITIVE_INFINITY
  const settling = { until: from(core.getState().connection) }
  core.subscribe((next, previous) => {
    if (next.connection !== previous.connection) settling.until = from(next.connection)
  })
  return settling
})

// A count of several hosts together has settled once each that is connected has.
function settled(settling: readonly { until: number }[]): boolean {
  const connected = settling.filter(({ until }) => until !== Number.POSITIVE_INFINITY)
  return connected.length > 0 && connected.every(({ until }) => Date.now() >= until)
}

type CountChange = { up: boolean; n: number }

// How a count moving from `previous` to `next` is marked; `n` grows so each change restarts.
export function countChange(previous: number, next: number, last: CountChange | null, isSettled: boolean): CountChange | null {
  return isSettled ? { up: next > previous, n: (last?.n ?? 0) + 1 } : null
}

// A sidebar entry's count. A rise sends a ring out once and rolls the new number in; a fall only
// rolls it, as less to do needs no one's attention. Kept mounted at zero, so the first one arriving
// is a rise too.
export function CountBadge({ count, displayMax, className, ...props }: { count: number; displayMax?: number } & Omit<ComponentProps<'span'>, 'children'>) {
  const own = useHostKeyIfAny()
  const every = useHostKeys()
  const settling = (own ? [own] : every).map(settlingOf)
  const [seen, setSeen] = useState(count)
  const [change, setChange] = useState<CountChange | null>(null)
  if (count !== seen) {
    setSeen(count)
    setChange(countChange(seen, count, change, settled(settling)))
  }
  if (count <= 0) return null
  // A new key restarts the animation on every change, even one following straight on another.
  return (
    <span key={change?.n} className={`inbox-entry-count${className ? ` ${className}` : ''}`} data-change={change ? (change.up ? 'up' : 'down') : undefined} {...props}>
      <span className="inbox-entry-count-digits">{displayMax !== undefined && count > displayMax ? `${displayMax}+` : count}</span>
    </span>
  )
}
