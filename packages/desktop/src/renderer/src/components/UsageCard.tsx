import type { ReactNode, Ref } from 'react'
import { PROJECT_GITHUB_REPOSITORY, PROJECT_GITHUB_URL } from '@antumi/protocol'
import { useHostKey } from '../host-scope'
import appIcon from '../assets/antumi-icon-96.png?inline'
import { activity, dayLabel, heatLevels, monthLabels, streaks, weeks } from '../dashboard-model'
import { getLanguage, t } from '../i18n'
import { agentLabel } from '../labels'
import { dollars, headlineDollars } from '../model-cost-format'
import { compact, finePercent } from '../stat-format'
import { agentCardShares, busiestDay, daySpan, modelShares, partlyPriced, spentProjects, type UsageCardKind, type UsageCardShare } from '../usage-card'
import { agentGraph, cacheHit, usageTokens, type DashboardSnapshot, type UsageDrill } from '../usage-report'
import { PairingQrCode } from './PairingQrCode'
import { projectLabels } from './UsageTables'
import styles from './share-card.css?raw'

export const USAGE_CARD = { width: 540, height: 720 } as const

// The page's variables the sheet reads.
export const USAGE_CARD_VARIABLES = [
  '--palette-surface', '--text', '--text-muted', '--text-3', '--border-2', '--fill-2', '--info', '--font',
  '--graph-1', '--graph-2', '--graph-3', '--graph-4', '--graph-5', '--graph-6'
] as const

const TOP_MODELS = 3
const LISTED = 6
const HEAT_WEEKS = 26

type Row = Pick<UsageCardShare, 'tokens' | 'costUsd' | 'partCost'> & { key: string; label: string; graph?: number }

// An amount that leaves out unpriced requests says it is more than that.
const amount = (text: string, part: boolean) => part ? `${text}+` : text

// The longest rows by name and what is left of them as one, so the shares still add up.
function listed(rows: readonly Row[], most: number): Row[] {
  if (rows.length <= most) return [...rows]
  const rest = rows.slice(most - 1)
  const priced = rest.filter((row) => row.costUsd !== null)
  return [...rows.slice(0, most - 1), {
    key: 'rest', label: t('UsageShare.others', { count: rest.length }), tokens: rest.reduce((sum, row) => sum + row.tokens, 0),
    partCost: rest.some((row) => row.partCost), costUsd: priced.length ? priced.reduce((sum, row) => sum + (row.costUsd ?? 0), 0) : null
  }]
}

function Shares({ rows, total, money }: { rows: readonly Row[]; total: number; money: boolean }) {
  return (
    <ul className="share-card-list">
      {rows.map((row) => (
        <li key={row.key} data-graph={row.graph}>
          <span>{row.label}</span>
          <span>{compact(row.tokens)}{money && row.costUsd !== null && ` · ${amount(dollars(row.costUsd), row.partCost)}`}<b>{finePercent(row.tokens / total)}</b></span>
          <span className="share-card-track"><span style={{ width: `${Math.max(1, (row.tokens / total) * 100)}%` }} /></span>
        </li>
      ))}
    </ul>
  )
}

function Figures({ figures }: { figures: ReadonlyArray<{ label: string; value: string }> }) {
  return <dl className="share-card-figures">{figures.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
}

const modelRows = (models: Parameters<typeof modelShares>[0]): Row[] => modelShares(models).map((row) => ({
  key: row.model ?? 'unknown', label: row.model ?? t('UsageAnalytics.unknownModel'), tokens: row.tokens, costUsd: row.costUsd, partCost: row.partCost, graph: agentGraph(row.agent)
}))

type Usage = NonNullable<DashboardSnapshot['usage']>

function Overview({ usage, money }: { usage: Usage; money: boolean }) {
  const { totals, days } = usage
  const total = usageTokens(totals)
  const hit = cacheHit(totals)
  const busiest = busiestDay(days)
  const most = busiest ? usageTokens(busiest) : 1
  return <>
    <p className="share-card-hero"><b>{compact(total)}</b><span>{t('UsageShare.tokens')}</span></p>
    <Figures figures={[
      ...(money && totals.costUsd !== null ? [{ label: t('UsageShare.estimatedCost'), value: amount(headlineDollars(totals.costUsd), partlyPriced(totals)) }] : []),
      ...(hit === null ? [] : [{ label: t('DashboardKpis.cacheHit'), value: finePercent(hit) }]),
      { label: t('UsageTables.requests'), value: totals.requests.toLocaleString(getLanguage()) }
    ]} />
    <div className="share-card-days" data-density={days.length > 31 ? 'quarter' : days.length > 14 ? 'month' : undefined}>
      {days.map((day) => <span key={day.day} data-graph="1" data-busiest={day === busiest || undefined} style={{ height: `${(usageTokens(day) / most) * 100}%` }} />)}
    </div>
    {busiest && <p className="share-card-note">{t('UsageShare.busiestDay', { day: dayLabel(busiest.day), tokens: compact(most) })}</p>}
    <Shares rows={modelRows(usage.models).slice(0, TOP_MODELS)} total={total} money={false} />
  </>
}

function Models({ usage, money }: { usage: Usage; money: boolean }) {
  const total = usageTokens(usage.totals)
  const rows = modelRows(usage.models)
  const top = rows.find((row) => row.key !== 'unknown')
  return <>
    {top && <>
      <p className="share-card-name">{top.label}</p>
      <p className="share-card-note">{t('UsageShare.shareOfTokens', { share: finePercent(top.tokens / total), tokens: compact(top.tokens) })}</p>
    </>}
    <Shares rows={listed(rows, LISTED)} total={total} money={money} />
  </>
}

// A circumference of 100, so each part's length is its percentage.
const RADIUS = 15.9155

function Agents({ usage, money }: { usage: Usage; money: boolean }) {
  const total = usageTokens(usage.totals)
  const agents = agentCardShares(usage.models)
  let before = 0
  return <>
    <div className="share-card-ring">
      <svg viewBox="0 0 36 36">
        {agents.map((row) => {
          const share = (row.tokens / total) * 100
          const length = Math.max(0.6, share - 0.8)
          const arc = <circle key={row.agent} data-graph={agentGraph(row.agent)} r={RADIUS} cx="18" cy="18" strokeDasharray={`${length} ${100 - length}`} strokeDashoffset={-before} />
          before += share
          return arc
        })}
      </svg>
      <div><b>{compact(total)}</b><span>{t('UsageShare.tokens')}</span></div>
    </div>
    <Shares rows={listed(agents.map((row) => ({ key: row.agent, label: agentLabel(row.agent), tokens: row.tokens, costUsd: row.costUsd, partCost: row.partCost, graph: agentGraph(row.agent) })), LISTED - 1)} total={total} money={money} />
  </>
}

// Numbered by rank unless their names are asked for: a project's name may be a client's or a secret.
function Projects({ usage, money, names }: { usage: Usage; money: boolean; names: boolean }) {
  const host = useHostKey()
  const total = usageTokens(usage.totals)
  const projects = spentProjects(usage)
  const rank = new Map(projects.map((row, index) => [row.project, index + 1]))
  const label = projectLabels(host, usage.projects ?? [])
  const rows = (usage.projects ?? []).filter((row) => usageTokens(row) > 0).map((row): Row => ({
    key: row.project ?? 'none', label: row.project === null || names ? label(row.project) : t('UsageShare.projectNumber', { number: rank.get(row.project) ?? 0 }),
    tokens: usageTokens(row), costUsd: row.costUsd, partCost: partlyPriced(row), graph: 1
  }))
  return <>
    <p className="share-card-hero"><b>{projects.length.toLocaleString(getLanguage())}</b><span>{t('UsageShare.projects', { count: projects.length })}</span></p>
    <Shares rows={listed(rows, LISTED)} total={total} money={money} />
  </>
}

function Activity({ days }: { days: DashboardSnapshot['stats']['days'] }) {
  const heat = heatLevels(days.map(activity))
  const levels = new Map(days.map((day, index) => [day.day, heat[index] ?? 0]))
  const columns = weeks(days).slice(-HEAT_WEEKS * 2)
  const months = monthLabels(columns)
  const { active, longest } = streaks(days)
  const sum = (of: (day: (typeof days)[number]) => number) => days.reduce((total, day) => total + of(day), 0)
  return <>
    <p className="share-card-hero"><b>{active.toLocaleString(getLanguage())}</b><span>{t('UsageShare.activeDays', { count: active })}</span></p>
    <Figures figures={[
      { label: t('UsageShare.longestStreak'), value: t('DashboardPanel.days', { range: longest }) },
      { label: t('DashboardKpis.conversationTurns'), value: sum((day) => day.turns).toLocaleString(getLanguage()) },
      { label: t('DashboardKpis.taskRuns'), value: sum((day) => day.runs).toLocaleString(getLanguage()) }
    ]} />
    <div className="share-card-heat">
      {[0, HEAT_WEEKS].map((from) => (
        <div key={from}>
          {columns.slice(from, from + HEAT_WEEKS).map((_, index) => <small key={index}>{months[from + index]}</small>)}
          {columns.slice(from, from + HEAT_WEEKS).map((column, index) => (
            <div key={index} className="share-card-week">
              {Array.from({ length: 7 }, (_, row) => {
                const day = column[row]
                return <i key={row} data-level={day ? levels.get(day.day) : undefined} data-none={day ? undefined : ''} />
              })}
            </div>
          ))}
        </div>
      ))}
    </div>
  </>
}

// What the page was narrowed to. An account or a project is said to be one, never which: the picture is for others.
function scopeOf(drill: UsageDrill): string {
  return [
    ...(drill.project === undefined ? [] : [t('UsageShare.oneProject')]),
    ...(drill.agent === undefined ? [] : [agentLabel(drill.agent)]),
    ...(drill.model === undefined ? [] : [drill.model ?? t('UsageAnalytics.unknownModel')]),
    ...(drill.account === undefined ? [] : [t('UsageShare.oneAccount')]),
    ...(drill.source === undefined ? [] : [t(drill.source === 'antumi' ? 'UsageShare.insideAntumi' : 'UsageShare.outsideAntumi')])
  ].join(' · ')
}

const TITLES = {
  overview: () => t('UsageShare.overviewTitle'), models: () => t('UsageShare.modelsTitle'),
  agents: () => t('UsageShare.agentsTitle'), projects: () => t('UsageShare.projectsTitle'), activity: () => t('UsageShare.activityTitle')
} satisfies Record<UsageCardKind, () => string>

// A picture of the report for others: figures and the names of agents and models, so no
// account, folder or conversation can be read off it; projects are named only where `names` says so.
export function UsageCard({ snapshot, kind, scheme, money, names = false, ref }: { snapshot: DashboardSnapshot; kind: UsageCardKind; scheme: 'light' | 'dark'; money: boolean; names?: boolean; ref?: Ref<HTMLDivElement> }) {
  const { usage, stats, drill, range } = snapshot
  const activityCard = kind === 'activity'
  let body: ReactNode = null
  if (activityCard) body = <Activity days={stats.days} />
  else if (usage && kind === 'overview') body = <Overview usage={usage} money={money} />
  else if (usage && kind === 'models') body = <Models usage={usage} money={money} />
  else if (usage && kind === 'agents') body = <Agents usage={usage} money={money} />
  else if (usage) body = <Projects usage={usage} money={money} names={names} />
  return (
    <div ref={ref} className="share-card" data-kind={kind} lang={getLanguage()} style={{ colorScheme: scheme }}>
      <style>{styles}</style>
      <header className="share-card-head">
        <h3>{TITLES[kind]()}</h3>
        <span>{activityCard ? t('UsageShare.pastYear') : `${t('UsageShare.lastDays', { range })} · ${daySpan(usage?.days ?? [])}`}</span>
      </header>
      <p className="share-card-scope">{activityCard ? t('UsageShare.insideAntumi') : scopeOf(drill)}</p>
      {body}
      <footer className="share-card-foot">
        <img src={appIcon} alt="" />
        <div><b>Antumi</b>{t('UsageShare.tagline')}<br />github.com/{PROJECT_GITHUB_REPOSITORY}</div>
        <PairingQrCode text={PROJECT_GITHUB_URL} label={PROJECT_GITHUB_URL} />
      </footer>
    </div>
  )
}
