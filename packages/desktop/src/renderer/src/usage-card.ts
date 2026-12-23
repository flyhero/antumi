import type { AgentKind, UsageHistory, UsageTotals } from '@antumi/protocol'
import { activity } from './dashboard-model'
import { getLanguage } from './i18n'
import { usageTokens, type DashboardSnapshot } from './usage-report'

export const USAGE_CARD_KINDS = ['overview', 'models', 'agents', 'projects', 'activity'] as const
export type UsageCardKind = (typeof USAGE_CARD_KINDS)[number]

// The cards a report has something to show on. Activity is Antumi's own work over the past year,
// which no filter narrows, so a page narrowed to one agent or project does not offer it.
export function usageCardKinds({ usage, drill, stats }: Pick<DashboardSnapshot, 'usage' | 'drill' | 'stats'>): UsageCardKind[] {
  if (!usage || usageTokens(usage.totals) === 0) return []
  return USAGE_CARD_KINDS.filter((kind) => {
    if (kind === 'models') return usage.models.some((row) => row.model !== null && usageTokens(row) > 0)
    if (kind === 'agents') return agentCardShares(usage.models).length > 1
    if (kind === 'projects') return drill.project === undefined && spentProjects(usage).length > 1
    if (kind === 'activity') return drill.agent === undefined && drill.project === undefined && stats.days.some((day) => activity(day) > 0)
    return true
  })
}

export const spentProjects = ({ projects = [] }: Pick<UsageHistory, 'projects'>) => projects.filter((row) => row.project !== null && usageTokens(row) > 0)

// partCost: some of its requests have no known price, so the amount is only part of what it cost.
export type UsageCardShare = { model: string | null; agent: AgentKind; tokens: number; costUsd: number | null; partCost: boolean }

export const partlyPriced = (totals: Pick<UsageTotals, 'priced' | 'requests'>) => totals.priced < totals.requests

function shares(models: UsageHistory['models'], key: (row: UsageHistory['models'][number]) => string | null): UsageCardShare[] {
  const byKey = new Map<string | null, UsageCardShare & { most: number }>()
  for (const row of models) {
    const tokens = usageTokens(row)
    if (tokens === 0) continue
    const entry = byKey.get(key(row))
    if (!entry) {
      byKey.set(key(row), { model: row.model, agent: row.agent, tokens, costUsd: row.costUsd, partCost: partlyPriced(row), most: tokens })
      continue
    }
    entry.tokens += tokens
    entry.partCost ||= partlyPriced(row)
    if (row.costUsd !== null) entry.costUsd = (entry.costUsd ?? 0) + row.costUsd
    if (tokens > entry.most) { entry.agent = row.agent; entry.model = row.model; entry.most = tokens }
  }
  return [...byKey.values()].map(({ most: _most, ...share }) => share).sort((a, b) => b.tokens - a.tokens)
}

// Each model once, however many agents ran it, under the agent that ran it most.
export const modelShares = (models: UsageHistory['models']) => shares(models, (row) => row.model)
export const agentCardShares = (models: UsageHistory['models']) => shares(models, (row) => row.agent)

export function busiestDay(days: UsageHistory['days']): UsageHistory['days'][number] | null {
  return days.reduce<UsageHistory['days'][number] | null>((best, day) => usageTokens(day) > (best ? usageTokens(best) : 0) ? day : best, null)
}

// The first and last of the days, as the language writes a span of dates.
export function daySpan(days: ReadonlyArray<{ day: string }>): string {
  const first = days[0], last = days.at(-1)
  if (!first || !last) return ''
  const format = new Intl.DateTimeFormat(getLanguage(), { month: 'short', day: 'numeric', timeZone: 'UTC' })
  return format.formatRange(new Date(`${first.day}T00:00:00Z`), new Date(`${last.day}T00:00:00Z`))
}
