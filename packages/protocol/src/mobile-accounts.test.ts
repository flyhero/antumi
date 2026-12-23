import { expect, it } from 'vitest'
import { mobileAccounts } from './agent-account'

it('tells a phone an account by name and sign-in only', () => {
  const base = { agent: 'codex' as const, plan: 'plus', signedIn: true, createdAt: 1, credits: true, loginNote: 'renewal failed' }
  expect(mobileAccounts({
    accounts: [{ ...base, id: 'default', label: null, email: 'me@example.com' }, { ...base, id: 'work', label: 'Work', email: 'w@example.com' }, { ...base, id: 'new', label: null, email: null, signedIn: false }],
    active: { codex: 'work' }
  })).toEqual({
    accounts: [{ agent: 'codex', id: 'default', name: 'me@example.com', signedIn: true }, { agent: 'codex', id: 'work', name: 'Work', signedIn: true }, { agent: 'codex', id: 'new', name: null, signedIn: false }],
    active: { codex: 'work' }
  })
})
