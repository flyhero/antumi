import { accountsSupported, activeAccount, DEFAULT_ACCOUNT, usageAccount, type AgentKind, type AgentUsage, type MobileAccounts } from '@antumi/protocol'
import { t } from './i18n'

export type AccountChoices = { choices: { value: string; label: string; detail?: string }[]; current: string; name: string }

function accountName(account: MobileAccounts['accounts'][number]): string {
  return account.name ?? (account.id === DEFAULT_ACCOUNT ? t('ownAccount') : account.id)
}

// The accounts a conversation may run on, '' following the computer's active one; null where there
// is nothing to pick, as on the computer: fewer than two signed in and none kept.
export function accountChoices(accounts: MobileAccounts | null, agent: AgentKind, kept: string | null | undefined): AccountChoices | null {
  if (!accounts || !accountsSupported(agent)) return null
  const own = accounts.accounts.filter((account) => account.agent === agent && (account.signedIn || account.id === kept))
  const picked = own.find((account) => account.id === kept)
  if (own.length < 2 && (!picked || picked.signedIn)) return null
  const active = own.find((account) => account.id === activeAccount(accounts, agent))
  return {
    choices: [
      { value: '', label: t('activeAccount'), detail: active ? t('activeAccountDetail', { name: accountName(active) }) : undefined },
      ...own.map((account) => ({ value: account.id, label: accountName(account), detail: account.signedIn ? undefined : t('accountSignedOut') }))
    ],
    current: picked?.id ?? '',
    name: picked ? accountName(picked) : t('activeAccount')
  }
}

// The reading of the account a start would spend: the one kept, else the active one. A computer
// that does not say which is active leaves several readings undecided, and none is given.
export function startUsage(usage: readonly AgentUsage[] | null, accounts: MobileAccounts | null, agent: AgentKind, kept: string | null | undefined): AgentUsage | undefined {
  const own = (usage ?? []).filter((each) => each.agent === agent)
  if (!accounts) return own.length === 1 ? own[0] : undefined
  const id = accounts.accounts.some((account) => account.agent === agent && account.id === kept) ? kept : activeAccount(accounts, agent)
  return own.find((each) => usageAccount(each) === id)
}
