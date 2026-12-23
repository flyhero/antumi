import { beforeAll, describe, expect, it } from 'vitest'
import { AGENT_KINDS, agentDescriptor } from '@antumi/protocol'
import { accountChoices, agentTakesAccounts, parseAccounts } from '../entry/src/main/ets/model/accounts'
import { useResourceWords } from './words'

beforeAll(() => useResourceWords())

const accounts = (active: string, work = true) => parseAccounts({
  accounts: [
    { agent: 'codex', id: 'default', name: null, signedIn: true },
    { agent: 'codex', id: 'work', name: 'Work', signedIn: work },
    { agent: 'claude', id: 'default', name: 'me@example.com', signedIn: true }
  ],
  active: { codex: active }
})

describe('a conversation\'s account', () => {
  it('knows the agents with accounts as the protocol does', () => {
    expect(AGENT_KINDS.filter((agent) => agentTakesAccounts(agent))).toEqual(AGENT_KINDS.filter((agent) => agentDescriptor(agent).capabilities.accounts))
  })

  it('offers the active account to follow, then each signed-in one', () => {
    expect(accountChoices(accounts('work'), 'codex', null)).toEqual({
      choices: [{ value: '', label: '当前账号', detail: '跟随电脑的当前账号（Work）' }, { value: 'default', label: '本机账号', detail: '' }, { value: 'work', label: 'Work', detail: '' }],
      current: '', name: '当前账号'
    })
    expect(accountChoices(accounts('work'), 'codex', 'work')).toMatchObject({ current: 'work', name: 'Work' })
  })

  it('offers nothing with one account, without the list, or for an agent that has none', () => {
    expect(accountChoices(accounts('default'), 'claude', null)).toBeNull()
    expect(accountChoices(accounts('default', false), 'codex', null)).toBeNull()
    expect(accountChoices(null, 'codex', null)).toBeNull()
    expect(accountChoices(accounts('default'), 'cursor', null)).toBeNull()
    expect(parseAccounts([])).toBeNull()
  })

  it('keeps the way back from a kept account that has signed out, and drops one that is gone', () => {
    expect(accountChoices(accounts('default', false), 'codex', 'work')).toMatchObject({ current: 'work' })
    expect(accountChoices(accounts('default'), 'codex', 'gone')?.current).toBe('')
  })
})
