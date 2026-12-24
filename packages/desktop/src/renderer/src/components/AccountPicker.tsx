import { getLocale, t } from '../i18n'
import { accountAuthState, accountUsage, accountsSupported, activeAccount, agentDescriptor, quotaVerdict, usageLevel, type AgentAccount, type AgentAccounts, type AgentKind, type AgentUsage, type UsageLevel } from '@antumi/protocol'
import { useCore, useHostKey } from '../core-store'
import { openHostSettings } from '../front-host'
import { accountName, accountsOf } from '../agent-accounts'
import { HERE, useHostPlace } from '../host-place'
import { usePreferences, type Preferences } from '../preferences'
import { percentText, subscriptionText, useNow, walletText, windowLabel } from '../usage-format'
import { ChatPicker, type PickerOption, type PickerSize } from './ChatPicker'

export type AccountPickerQuota = {
  usage: readonly AgentUsage[]
  display: Preferences['usageDisplay']
  now: number
}

// Compact quota line for an account row, matching the status bar's account list.
export function accountQuotaStatus(usage: AgentUsage | undefined, hasAgentUsage: boolean, display: Preferences['usageDisplay'], now: number): { status: string; level?: UsageLevel } | null {
  if (!usage) return hasAgentUsage ? { status: t('AgentAccounts.noUsage') } : null
  if (usage.status === 'signed-out') return null
  const verdict = quotaVerdict(usage, now)
  const stale = verdict.stale ? t('AgentQuota.mayBeOutdated') : ''
  if (verdict.state === 'exhausted') return { status: `${t('AgentAccounts.spent')}${stale}`, level: 'critical' }
  if (verdict.window) return { status: `${windowLabel(verdict.window)} ${percentText(verdict.window, display)}${stale}`, level: usageLevel(verdict.window.usedPercent) }
  if (usage.windows.some((window) => window.model === null && window.resetsAt !== null && window.resetsAt <= now)) {
    return { status: `${t('UsageBar.resettingSoon')}${stale}`, level: 'normal' }
  }
  if (usage.wallet) {
    return { status: `${walletText(usage.wallet)}${stale}`, level: !usage.wallet.unlimited && !usage.wallet.hasCredits ? 'critical' : 'normal' }
  }
  if (usage.subscription) {
    return { status: `${subscriptionText(usage.subscription)}${stale}`, level: usage.subscription.status === 'none' ? 'critical' : 'normal' }
  }
  return hasAgentUsage ? { status: t('AgentAccounts.noUsage') } : null
}

function accountStatusSuffix(account: AgentAccount): string | null {
  const authState = accountAuthState(account)
  if (authState === 'checking') return t('InstalledAgentsSettings.signInChecking')
  if (authState === 'failed') return t('InstalledAgentsSettings.signInCheckFailed')
  if (authState === 'signed-out') return t('InstalledAgentsSettings.notSignedIn')
  return null
}

// What a row says of an account besides its name: the edition its API key is for, else who signed in and, for an agent with
// several sites (TRAE's), the one its sign-in is at.
export function accountDetail(account: AgentAccount): string | null {
  if (!account.edition) {
    const site = account.site ? agentDescriptor(account.agent, getLocale()).accountSites?.find((each) => each.id === account.site)?.label : undefined
    return [account.label ? account.email : null, site].filter(Boolean).join(' · ') || null
  }
  const edition = agentDescriptor(account.agent, getLocale()).accountKeys?.editions.find((each) => each.id === account.edition)?.label ?? account.edition
  // An account signed in in the browser (or not yet signed in, where the agent has that sign-in) holds no key: its site alone.
  if (agentDescriptor(account.agent).accountCredits && !account.signedIn) return edition
  if (account.creditsFrom === 'browser') return edition
  return t('AgentAccounts.keyAccount', { value1: edition })
}

export function accountPickerOptions(accounts: AgentAccounts, agent: AgentKind, value: string | null, at = HERE, quota?: AccountPickerQuota): {
  options: PickerOption[]
  picked: string | null
} | null {
  const own = accountsOf(accounts, agent).filter((account) => account.signedIn || accountAuthState(account) === 'checking' || account.id === value)
  const picked = own.some((account) => account.id === value) ? value : null
  const pickedUnconfirmed = picked !== null && !own.find((account) => account.id === picked)?.signedIn
  if (own.length < 2 && !pickedUnconfirmed) return null
  const active = own.find((account) => account.id === activeAccount(accounts, agent))
  const hasAgentUsage = Boolean(quota?.usage.some((each) => each.agent === agent))
  const quotaOf = (account: AgentAccount | undefined) => (quota && account?.signedIn
    ? accountQuotaStatus(accountUsage(quota.usage, agent, account.id), hasAgentUsage, quota.display, quota.now)
    : null)
  return {
    picked,
    options: [
      { value: '', label: t('AccountPicker.followActive'), description: active ? t('AccountPicker.followActiveDescription', { value1: accountName(active, at) }) : null, ...quotaOf(active) },
      ...own.map((account) => ({
        value: account.id,
        label: accountName(account, at),
        description: [accountDetail(account), accountStatusSuffix(account)].filter(Boolean).join(' · ') || null,
        ...quotaOf(account),
        disabled: !account.signedIn
      }))
    ]
  }
}

// Which of its agent's accounts a conversation runs on, kept for it; '' follows the agent's active
// account. Shown only where the agent has more than one signed in and core keeps the choice.
export function AccountPicker({ agent, value, onChange, disabled = false, title, placement, size }: {
  agent: AgentKind
  value: string | null
  onChange: (account: string | null) => void
  disabled?: boolean
  title?: string
  placement?: 'above' | 'below'
  size?: PickerSize
}) {
  const at = useHostPlace()
  const host = useHostKey()
  const supported = useCore((s) => s.rpc?.features.includes('conversation-accounts') ?? false)
  const accounts = useCore((s) => s.accounts)
  const accountReadings = useCore((s) => s.accountUsage)
  const usageDisplay = usePreferences((s) => s.usageDisplay)
  const now = useNow(60_000)
  if (!supported || !accounts || !accountsSupported(agent)) return null
  const resolved = accountPickerOptions(accounts, agent, value, at, { usage: accountReadings, display: usageDisplay, now })
  if (!resolved) return null
  return (
    <ChatPicker
      label={t('AccountPicker.label')}
      value={resolved.picked ?? ''}
      placeholder={t('AccountPicker.followActive')}
      disabled={disabled}
      title={title}
      placement={placement}
      size={size}
      options={resolved.options}
      onChange={(next) => onChange(next || null)}
      footer={(close) => (
        <button type="button" role="menuitem" className="menu-item" onClick={() => { close(); openHostSettings(host, 'accounts') }}>{t('AgentAccounts.manage')}</button>
      )}
    />
  )
}
