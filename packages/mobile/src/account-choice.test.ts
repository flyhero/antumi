import { describe, expect, it } from 'vitest'
import type { AgentUsage, MobileAccounts } from '@antumi/protocol'
import { accountChoices, startUsage } from './account-choice'
import { t } from './i18n'

const accounts = (active: string, work = true): MobileAccounts => ({
  accounts: [
    { agent: 'codex', id: 'default', name: null, signedIn: true },
    { agent: 'codex', id: 'work', name: 'Work', signedIn: work },
    { agent: 'claude', id: 'default', name: 'me@example.com', signedIn: true }
  ],
  active: { codex: active }
})
const reading = (account: string | undefined, usedPercent: number): AgentUsage => ({
  agent: 'codex', ...(account ? { account } : {}), status: 'ok', plan: null, error: null, updatedAt: 0, resetCredits: null,
  windows: [{ kind: 'weekly', model: null, usedPercent, windowMinutes: 10_080, resetsAt: null }]
})

describe('account choices', () => {
  it('offers the active account to follow, then each signed-in one', () => {
    const found = accountChoices(accounts('work'), 'codex', null)
    expect(found?.choices.map((each) => [each.value, each.label])).toEqual([['', t('activeAccount')], ['default', t('ownAccount')], ['work', 'Work']])
    expect(found?.choices[0]?.detail).toBe(t('activeAccountDetail', { name: 'Work' }))
    expect(found?.current).toBe('')
    expect(accountChoices(accounts('work'), 'codex', 'default')).toMatchObject({ current: 'default', name: t('ownAccount') })
  })

  it('offers nothing with one account, without the list, or for an agent that has none', () => {
    expect(accountChoices(accounts('default'), 'claude', null)).toBeNull()
    expect(accountChoices(accounts('default', false), 'codex', null)).toBeNull()
    expect(accountChoices(null, 'codex', null)).toBeNull()
    expect(accountChoices(accounts('default'), 'cursor', null)).toBeNull()
  })

  it('keeps the way back from a kept account that has signed out, and drops one that is gone', () => {
    expect(accountChoices(accounts('default', false), 'codex', 'work')).toMatchObject({ current: 'work' })
    expect(accountChoices(accounts('default'), 'codex', 'gone')?.current).toBe('')
  })
})

describe('the reading a start spends', () => {
  const usage = [reading(undefined, 100), reading('work', 10)]
  it('is the active account\'s, not the first one read', () => {
    expect(startUsage(usage, accounts('work'), 'codex', null)).toBe(usage[1])
    expect(startUsage(usage, accounts('default'), 'codex', null)).toBe(usage[0])
  })
  it('is the kept account\'s while the computer has it', () => {
    expect(startUsage(usage, accounts('work'), 'codex', 'default')).toBe(usage[0])
    expect(startUsage(usage, accounts('work'), 'codex', 'gone')).toBe(usage[1])
  })
  it('is left out where an older computer does not say which of several is active', () => {
    expect(startUsage(usage, null, 'codex', null)).toBeUndefined()
    expect(startUsage([usage[0]!], null, 'codex', null)).toBe(usage[0])
  })
})
