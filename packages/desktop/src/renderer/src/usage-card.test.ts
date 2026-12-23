import { describe, expect, it } from 'vitest'
import type { AgentKind, DashboardStats, UsageHistory, UsageTotals } from '@antumi/protocol'
import { busiestDay, modelShares, usageCardKinds } from './usage-card'

const totals = (tokens: number, costUsd: number | null = null): UsageTotals => ({
  requests: tokens ? 1 : 0, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, costUsd, reportedUsd: null, estimatedUsd: costUsd, priced: costUsd === null ? 0 : 1
})
const model = (agent: AgentKind, name: string | null, tokens: number, costUsd: number | null = null) => ({ agent, model: name, ...totals(tokens, costUsd) })
const usage = (models: UsageHistory['models']): UsageHistory => ({
  totals: totals(models.reduce((sum, row) => sum + row.input, 0)), unallocated: totals(0), days: [], models, accounts: [], sessions: [],
  scan: { running: false, updatedAt: null, files: 0, errors: [] }
})
const span = { runs: 0, decided: 0, accepted: 0, medianRunMs: null, turns: 0, failedTurns: 0, interruptedTurns: 0, tokens: 0 }
const stats = (turns: number): DashboardStats => ({
  days: [{ day: '2026-12-23', runs: 0, accepted: 0, turns, runTokens: 0, turnTokens: 0 }], current: span, previous: span, models: []
})

describe('usageCardKinds', () => {
  it('offers nothing without usage', () => {
    expect(usageCardKinds({ usage: null, drill: {}, stats: stats(3) })).toEqual([])
    expect(usageCardKinds({ usage: usage([]), drill: {}, stats: stats(3) })).toEqual([])
  })

  it('offers every card for work of several agents', () => {
    expect(usageCardKinds({ usage: usage([model('claude', 'opus', 5), model('codex', 'gpt', 3)]), drill: {}, stats: stats(3) })).toEqual(['overview', 'models', 'agents', 'activity'])
  })

  it('leaves out the split between agents, and the unfiltered activity, for one agent', () => {
    expect(usageCardKinds({ usage: usage([model('claude', 'opus', 5)]), drill: { agent: 'claude' }, stats: stats(3) })).toEqual(['overview', 'models'])
  })

  it('offers projects once there are two, and not on the page of one', () => {
    const report = { ...usage([model('claude', 'opus', 5)]), projects: [{ project: '/a', ...totals(3) }, { project: '/b', ...totals(1) }, { project: null, ...totals(1) }] }
    expect(usageCardKinds({ usage: report, drill: {}, stats: stats(3) })).toEqual(['overview', 'models', 'projects', 'activity'])
    expect(usageCardKinds({ usage: report, drill: { project: '/a' }, stats: stats(3) })).toEqual(['overview', 'models'])
    expect(usageCardKinds({ usage: { ...report, projects: report.projects.slice(1) }, drill: {}, stats: stats(3) })).toEqual(['overview', 'models', 'activity'])
  })

  it('leaves out models nobody named and a year without activity', () => {
    expect(usageCardKinds({ usage: usage([model('claude', null, 5)]), drill: {}, stats: stats(0) })).toEqual(['overview'])
  })
})

describe('modelShares', () => {
  it('counts a model once across agents, under the one that ran it most', () => {
    expect(modelShares([model('codex', 'gpt', 9), model('claude', 'opus', 4, 1), model('opencode', 'opus', 6, 2), model('claude', 'idle', 0)])).toEqual([
      { model: 'opus', agent: 'opencode', tokens: 10, costUsd: 3, partCost: false },
      { model: 'gpt', agent: 'codex', tokens: 9, costUsd: null, partCost: true }
    ])
  })
})

describe('busiestDay', () => {
  it('is the day of most tokens, or none when all are empty', () => {
    const days = [{ day: '2026-12-21', ...totals(2) }, { day: '2026-12-22', ...totals(8) }, { day: '2026-12-23', ...totals(5) }]
    expect(busiestDay(days)?.day).toBe('2026-12-22')
    expect(busiestDay([{ day: '2026-12-21', ...totals(0) }])).toBeNull()
  })
})
