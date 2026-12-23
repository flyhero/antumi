import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { UsageTotals } from '@antumi/protocol'
import { USAGE_CARD_KINDS } from '../usage-card'
import type { DashboardSnapshot } from '../usage-report'
import { USAGE_CARD_VARIABLES, UsageCard } from './UsageCard'

const totals = (tokens: number): UsageTotals => ({ requests: 2, input: tokens, output: 0, cacheRead: tokens / 2, cacheWrite: 0, costUsd: 12.5, reportedUsd: null, estimatedUsd: 12.5, priced: 2 })
const span = { runs: 0, decided: 0, accepted: 0, medianRunMs: null, turns: 0, failedTurns: 0, interruptedTurns: 0, tokens: 0 }
const snapshot: DashboardSnapshot = {
  range: 7, usageError: false, usedAgents: ['claude', 'codex'], at: 0,
  drill: { agent: 'claude', account: 'work', identity: 'someone@example.com', project: '/Users/someone/secret-project' },
  stats: { days: [{ day: '2026-12-23', runs: 1, accepted: 0, turns: 4, runTokens: 0, turnTokens: 0 }], current: span, previous: span, models: [] },
  usage: {
    totals: totals(3000), unallocated: totals(0), days: [{ day: '2026-12-22', ...totals(1000) }, { day: '2026-12-23', ...totals(2000) }],
    models: [{ agent: 'claude', model: 'claude-opus-5-6', ...totals(2000) }, { agent: 'codex', model: 'gpt-6', ...totals(1000) }],
    accounts: [{ agent: 'claude', account: 'work', identity: 'someone@example.com', ...totals(3000) }],
    projects: [{ project: '/Users/someone/secret-project', ...totals(2000) }, { project: '/Users/someone/secret-other', ...totals(1000) }],
    sessions: [{ agent: 'claude', session: 'secret-session', cwd: '/Users/someone/secret-project', at: 0, ...totals(3000) }],
    scan: { running: false, updatedAt: null, files: 0, errors: ['/Users/someone/secret-error'] }
  }
}
const html = (kind: (typeof USAGE_CARD_KINDS)[number], money = true) => renderToStaticMarkup(createElement(UsageCard, { snapshot, kind, scheme: 'light', money }))

describe('UsageCard', () => {
  it.each(USAGE_CARD_KINDS)('names no account, folder or conversation on the %s card', (kind) => {
    expect(html(kind)).not.toMatch(/someone|secret|work\b/)
  })

  it.each(USAGE_CARD_KINDS)('shows no amount on the %s card once cost is off', (kind) => {
    expect(html(kind, false)).not.toContain('$')
  })

  it('names projects only when asked, and then by folder', () => {
    const named = renderToStaticMarkup(createElement(UsageCard, { snapshot, kind: 'projects', scheme: 'light', money: true, names: true }))
    expect(named).toContain('secret-project')
    expect(named).not.toContain('someone')
  })

  it('carries over every variable its sheet reads', () => {
    const sheet = readFileSync(new URL('./share-card.css', import.meta.url), 'utf8')
    const read = new Set([...sheet.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]))
    read.delete('--graph')
    expect([...read].sort()).toEqual([...USAGE_CARD_VARIABLES].sort())
  })
})
