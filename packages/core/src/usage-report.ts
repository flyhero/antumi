import type { DatabaseSync } from 'node:sqlite'
import { UsageEvent, type AgentKind, type ModelPrice, type UsageFilter, type UsageHistory, type UsageTotals } from '@antumi/protocol'
import { calendarDays } from './dashboard-stats'
import { estimatedCost } from './usage-events'

const DAY_MS = 86400_000
const QUARTER_MS = 15 * 60_000
const SESSIONS = 100
// Recorded as the session's running total before UsageEvent.ownTurn. Their own logs have every turn.
const TOTALS_AS_TURNS: ReadonlySet<AgentKind> = new Set<AgentKind>(['claude'])

// A ledger row as a report counts it: `requests` is how many model requests it stands for, one
// where absent.
export type CountedEvent = UsageEvent & { requests?: number }

// A list price is worked out as the report is read, so a model priced since its use was recorded
// is priced, and a corrected price holds for the days before the correction. `routed` names the
// sessions on a model provider, whose rows from before UsageEvent.unpriced have no cost and no mark.
function priced(event: UsageEvent, routed: ReadonlySet<string>, listed: readonly ModelPrice[]): UsageEvent {
  if (event.unpriced || (event.costKind === null && event.session !== null && routed.has(event.session))) return { ...event, costUsd: null, costKind: null, unpriced: true }
  if (event.costKind === 'reported') return event
  const costUsd = estimatedCost(event, listed)
  return { ...event, costUsd, costKind: costUsd === null ? null : 'estimated' }
}

// The ledger's events since then, each counted once: a request several logs hold, and a live turn
// whose native requests have been written since.
export function usageEvents(db: DatabaseSync, since: number, routed: ReadonlySet<string> = new Set(), listed: readonly ModelPrice[] = []): CountedEvent[] {
  const canonical = new Map<string, UsageEvent>()
  for (const row of db.prepare('SELECT data FROM usage_records WHERE at >= ? ORDER BY file,id').all(since)) {
    const event = priced(UsageEvent.parse(JSON.parse(String(row.data))), routed, listed)
    if (event.origin === 'live' && !event.ownTurn && TOTALS_AS_TURNS.has(event.agent)) continue
    const key = `${event.agent}/${event.id}`
    const previous = canonical.get(key)
    if (!previous) canonical.set(key, event)
    else {
      const owner = previous.account === null && event.account !== null ? event : previous
      const measured = event.input + event.output > previous.input + previous.output ? event : previous
      const { input, output, cacheRead, cacheWrite, cacheWrite1h, requestInputs } = measured
      // Unpriced in one log is unpriced: the same request, read from a copy no conversation owns.
      const cost = previous.unpriced || event.unpriced ? { costUsd: null, costKind: null, unpriced: true } as const : { costUsd: measured.costUsd, costKind: measured.costKind }
      canonical.set(key, { ...owner, model: measured.model ?? owner.model, input, output, cacheRead, cacheWrite, cacheWrite1h, ...cost, requestInputs })
    }
  }
  const events = [...canonical.values()]
  const suppressed = new Set<string>()
  const requests = new Map<string, number>()
  const native = new Map<string, UsageEvent[]>()
  for (const event of events) if (event.origin === 'transcript' || event.origin === 'cursor') {
    const key = `${event.agent}/${event.session}`
    const group = native.get(key) ?? []; group.push(event); native.set(key, group)
  }
  for (const group of native.values()) group.sort((a, b) => a.at - b.at)
  const liveGroups = new Map<string, UsageEvent[]>()
  for (const event of events.filter((entry) => entry.origin === 'live')) {
    const key = `${event.agent}/${event.session}/${event.turn}`
    const group = liveGroups.get(key) ?? []; group.push(event); liveGroups.set(key, group)
  }
  const sessions = new Map<string, Array<{ at: number; start: number; live: UsageEvent[] }>>()
  for (const live of liveGroups.values()) {
    const first = live[0]
    if (!first?.session) continue
    const key = `${first.agent}/${first.session}`
    const turns = sessions.get(key) ?? []; turns.push({ at: first.at, start: first.startedAt ?? first.at, live }); sessions.set(key, turns)
  }
  const total = (list: readonly UsageEvent[]) => list.reduce((sum, event) => sum + event.input + event.output, 0)
  for (const [key, turns] of sessions) {
    const group = native.get(key)
    if (!group) continue
    turns.sort((a, b) => a.at - b.at)
    let covered: number | null = null
    for (const { at, start, live } of turns) {
      // A turn is weighed against the requests since the turn before it, not only its own: an
      // agent's running count also takes in what a subagent spent in between, and counting those
      // requests beside the turn would count them twice.
      const from: number = covered === null ? start : covered + 1
      covered = at + 2000
      let low = 0, high = group.length
      while (low < high) { const middle = (low + high) >>> 1; if ((group[middle]?.at ?? Infinity) < from) low = middle + 1; else high = middle }
      const matching: UsageEvent[] = []
      for (let index = low; index < group.length; index++) {
        const event = group[index]
        if (!event || event.at > covered) break
        if (event.precision === 'request') matching.push(event)
      }
      if (!matching.length) continue
      if (total(matching) >= total(live)) { for (const event of live) suppressed.add(`${event.agent}/${event.id}`); continue }
      for (const event of matching) suppressed.add(`${event.agent}/${event.id}`)
      // The turn stands for the requests it replaces, so a count of requests stays one of requests.
      for (const event of live) requests.set(`${event.agent}/${event.id}`, Math.max(1, matching.filter((request) => request.model === event.model).length))
    }
  }
  return events.flatMap((event): CountedEvent[] => {
    const key = `${event.agent}/${event.id}`
    if (suppressed.has(key)) return []
    const count = requests.get(key)
    return [count === undefined ? event : { ...event, requests: count }]
  })
}

export type LedgerReport = Omit<UsageHistory, 'scan'>
type Scope = {
  now: number
  // Which project an event belongs to, null when it has none.
  project: (event: UsageEvent) => string | null
  // The ledger's oldest record: a period it does not reach back over is not compared with.
  since: number | null
}

// How far back a report reads: its own days, as many before them, and the edges of a time zone.
export const usageReach = (filter: Pick<UsageFilter, 'range'>, now: number) => now - (filter.range * 2 + 2) * DAY_MS

export function usageReport(all: readonly CountedEvent[], filter: UsageFilter, { now, project, since }: Scope): LedgerReport {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: filter.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  // Formatting a date costs far more than the rest of a row, and every time zone changes its day
  // on a quarter of an hour, so the events of one quarter share the answer.
  const quarters = new Map<number, string>()
  const key = (at: number) => {
    const quarter = Math.floor(at / QUARTER_MS)
    const known = quarters.get(quarter)
    if (known !== undefined) return known
    const parts = Object.fromEntries(date.formatToParts(quarter * QUARTER_MS).map((part) => [part.type, part.value]))
    const day = `${parts.year}-${parts.month}-${parts.day}`
    quarters.set(quarter, day)
    return day
  }
  const calendar = calendarDays(key(now), filter.range * 2)
  const days = calendar.slice(-filter.range)
  const current = new Set(days), before = new Set(calendar.slice(0, filter.range))
  const wanted = all.filter((event) =>
    (filter.agent === undefined || event.agent === filter.agent) && (filter.account === undefined || event.account === filter.account) &&
    (filter.identity === undefined || event.identity === filter.identity) && (filter.model === undefined || event.model === filter.model) &&
    (filter.source === undefined || event.source === filter.source) && (filter.project === undefined || project(event) === filter.project))
  const matched = wanted.filter((event) => current.has(key(event.at)))
  const events = matched.filter((event) => event.precision === 'request')
  const grouped = (by: (event: UsageEvent) => string) => {
    const groups = new Map<string, CountedEvent[]>()
    for (const event of events) { const name = by(event); const group = groups.get(name) ?? []; group.push(event); groups.set(name, group) }
    return [...groups.values()].flatMap((group) => group[0] ? [{ first: group[0], group }] : [])
  }
  const byDay = new Map(grouped((event) => key(event.at)).map(({ first, group }) => [key(first.at), group]))
  const byTokens = (a: UsageTotals, b: UsageTotals) => b.input + b.output - a.input - a.output
  return {
    totals: usageTotals(events), unallocated: usageTotals(matched.filter((event) => event.precision === 'session')),
    ...(since !== null && key(since) < (calendar[0] ?? '') ? { previous: usageTotals(wanted.filter((event) => event.precision === 'request' && before.has(key(event.at)))) } : {}),
    days: days.map((day) => ({ day, ...usageTotals(byDay.get(day) ?? []) })),
    models: grouped((event) => JSON.stringify([event.agent, event.model])).map(({ first, group }) => ({ agent: first.agent, model: first.model, ...usageTotals(group) })).sort(byTokens),
    accounts: grouped((event) => JSON.stringify([event.agent, event.account, event.identity])).map(({ first, group }) => ({ agent: first.agent, account: first.account, identity: first.identity, ...usageTotals(group) })).sort(byTokens),
    projects: grouped((event) => JSON.stringify(project(event))).map(({ first, group }) => ({ project: project(first), ...usageTotals(group) })).sort(byTokens),
    sessions: grouped((event) => JSON.stringify([event.agent, event.session])).map(({ first, group }) => ({ agent: first.agent, session: first.session, cwd: first.cwd, at: group.reduce((last, event) => Math.max(last, event.at), 0), ...usageTotals(group) })).sort((a, b) => b.at - a.at).slice(0, SESSIONS)
  }
}

export function usageTotals(events: readonly CountedEvent[]): UsageTotals {
  const priced = events.filter((event) => event.costUsd !== null)
  const count = (list: readonly CountedEvent[]) => list.reduce((sum, event) => sum + (event.requests ?? 1), 0)
  const money = (kind?: UsageEvent['costKind']) => {
    const known = priced.filter((event) => kind === undefined || event.costKind === kind)
    return known.length ? known.reduce((sum, event) => sum + (event.costUsd ?? 0), 0) : null
  }
  return { requests: count(events), input: events.reduce((sum, event) => sum + event.input, 0), output: events.reduce((sum, event) => sum + event.output, 0),
    cacheRead: events.reduce((sum, event) => sum + (event.cacheRead ?? 0), 0), cacheWrite: events.reduce((sum, event) => sum + (event.cacheWrite ?? 0), 0),
    costUsd: money(), reportedUsd: money('reported'), estimatedUsd: money('estimated'), priced: count(priced) }
}
