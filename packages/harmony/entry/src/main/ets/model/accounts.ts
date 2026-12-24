import { flagOf, recordOrNull, recordsOf, textOf, textOrNull } from '../link/json'
import type { JsonValue } from '../link/json'
import { say } from './words'

// The accounts each agent signs in to on the computer (the protocol's MobileAccounts), as a phone
// picks one for a conversation. Adding, signing in and switching the active one stay on the computer.
export interface AgentAccount {
  agent: string
  id: string
  // The user's name for it or who signed in; null where neither is known.
  name: string | null
  signedIn: boolean
}

export interface AgentAccounts {
  accounts: AgentAccount[]
  // The account each agent's next start runs on, where a conversation keeps none.
  active: Map<string, string>
}

export interface AccountChoice {
  value: string
  label: string
  detail: string
}

export interface AccountChoices {
  choices: AccountChoice[]
  // The account kept, '' for following the active one.
  current: string
  name: string
}

const DEFAULT_ACCOUNT = 'default'

// The agents with accounts (their descriptor's capabilities.accounts).
const ACCOUNT_AGENTS: string[] = ['claude', 'codex', 'antigravity', 'codebuddy', 'trae', 'workbuddy', 'qoder', 'qodercn']

export function agentTakesAccounts(agent: string): boolean {
  return ACCOUNT_AGENTS.indexOf(agent) >= 0
}

export function parseAccounts(value: JsonValue | undefined): AgentAccounts | null {
  const record = recordOrNull(value)
  if (record === null || !Array.isArray(record['accounts'])) return null
  const accounts: AgentAccount[] = []
  for (const each of recordsOf(record['accounts'])) {
    const agent = textOrNull(each['agent'])
    const id = textOrNull(each['id'])
    if (agent !== null && id !== null) accounts.push({ agent: agent, id: id, name: textOrNull(each['name']), signedIn: flagOf(each['signedIn']) })
  }
  const active = new Map<string, string>()
  const picked = recordOrNull(record['active'])
  if (picked !== null) {
    for (const agent of Object.keys(picked)) active.set(agent, textOf(picked[agent], DEFAULT_ACCOUNT))
  }
  return { accounts: accounts, active: active }
}

export function activeAccount(accounts: AgentAccounts | null, agent: string): string {
  return accounts === null ? DEFAULT_ACCOUNT : accounts.active.get(agent) ?? DEFAULT_ACCOUNT
}

function accountName(account: AgentAccount): string {
  return account.name ?? (account.id === DEFAULT_ACCOUNT ? say('own_account') : account.id)
}

// The accounts a conversation may run on, '' following the computer's active one; null where there
// is nothing to pick, as on the computer: fewer than two signed in and none kept.
export function accountChoices(accounts: AgentAccounts | null, agent: string, kept: string | null): AccountChoices | null {
  if (accounts === null || !agentTakesAccounts(agent)) return null
  const own = accounts.accounts.filter((each: AgentAccount) => each.agent === agent && (each.signedIn || each.id === kept))
  const picked = own.find((each: AgentAccount) => each.id === kept)
  if (own.length < 2 && (picked === undefined || picked.signedIn)) return null
  const active = own.find((each: AgentAccount) => each.id === activeAccount(accounts, agent))
  const choices: AccountChoice[] = [{ value: '', label: say('active_account'), detail: active === undefined ? '' : say('active_account_detail', accountName(active)) }]
  for (const each of own) choices.push({ value: each.id, label: accountName(each), detail: each.signedIn ? '' : say('account_signed_out') })
  return { choices: choices, current: picked === undefined ? '' : picked.id, name: picked === undefined ? say('active_account') : accountName(picked) }
}
