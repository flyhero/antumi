import { getLanguage, t, tr } from '../i18n'
import { useState } from 'react'
import { accountUsage, accountsSupported, activeAccount, isHelper, pickAccount, quotaVerdict, type AgentAccount, type AgentAccounts, type AgentKind, type AgentUsage, type ChatItem, type Conversation } from '@antumi/protocol'
import { accountName, accountsOf } from '../agent-accounts'
import { useHostPlace } from '../host-place'
import { useInstalledAgents } from '../installed-agents'
import { selectTask, useCore, useUsageLimitSupported, usePerform } from '../core-store'
import { setSchedulesOpen, useWindow } from '../window-store'
import { usePreferences } from '../preferences'
import { scheduleTime, UNATTENDED_LABEL } from '../schedules'
import { agentLabel } from '../labels'
import { formatClock, useNow } from '../usage-format'
import { accountQuotaStatus } from './AccountPicker'
import { useChatSurface } from './chat-surface'

export type UsageLimitItem = Extract<ChatItem, { kind: 'usageLimit' }>

// Whether a reading says the account can take work: an account with no word on it is not offered.
function knownToHaveQuota(reading: AgentUsage | undefined, now: number): boolean {
  if (!reading || reading.status === 'signed-out') return false
  const { state } = quotaVerdict(reading, now)
  if (state !== 'unknown') return state !== 'exhausted'
  const { wallet, subscription } = reading
  return Boolean(wallet?.unlimited || wallet?.hasCredits) || subscription?.status === 'active' || subscription?.status === 'unlimited'
}

// The account the user chose for the conversation, while its agent still has it, as core reads it;
// null follows the agent's active one.
function chosenAccount(accounts: AgentAccounts, { agent, chatOptions }: Pick<Conversation, 'agent' | 'chatOptions'>): string | null {
  return accountsOf(accounts, agent).find((each) => each.id === chatOptions?.account)?.id ?? null
}

// The account a limit card offers to go on on: another of the agent's, known to have quota. None where
// the conversation has already left `spent`, the account the stopped turn ran on, for one not known to
// be used up: retrying goes on there. Nor while `spent` is unknown.
export function availableSwitchAccount(
  accounts: AgentAccounts | null,
  readings: readonly AgentUsage[],
  conversation: Pick<Conversation, 'agent' | 'modelProvider' | 'squadRunId' | 'parentConversationId' | 'helperOf' | 'chatOptions'>,
  spent: string | null,
  now: number
): AgentAccount | null {
  const { agent } = conversation
  if (!accounts || !spent || !accountsSupported(agent)) return null
  if (conversation.modelProvider || conversation.squadRunId || conversation.parentConversationId || isHelper(conversation)) return null
  const current = chosenAccount(accounts, conversation) ?? activeAccount(accounts, agent)
  if (current !== spent && quotaVerdict(accountUsage(readings, agent, current), now).state !== 'exhausted') return null
  const open = accounts.accounts.filter((each) => each.id !== spent && knownToHaveQuota(accountUsage(readings, agent, each.id), now))
  return pickAccount(open, readings, agent, current, now)
}

export function usageLimitOpen(item: UsageLimitItem, now: number): boolean {
  if (item.status === 'retrying') return true
  return item.status === 'waiting' && (item.resetsAt === null || item.resetsAt > now || Boolean(item.error))
}

// The name of the account core moved the agent to, to go on at once; null where it did not.
function useSwitchedTo(item: UsageLimitItem, agent: AgentKind | undefined): string | null {
  const accounts = useCore((s) => s.accounts)
  const at = useHostPlace()
  const account = agent && item.switchedTo ? accountsOf(accounts, agent).find((each) => each.id === item.switchedTo) : undefined
  return account ? accountName(account, at) : null
}

// What became of a turn the usage limit stopped, in the conversation's flow: one line, as a
// request's is, saying when it goes on or went on, and on which account where it moved to one.
export function usageLimitText(item: UsageLimitItem, now: number, switchedTo: string | null = null): string {
  if (switchedTo && item.status === 'continued') return t('AgentAccounts.switchedTo', { value1: switchedTo })
  if (switchedTo && (item.status === 'retrying' || (item.status === 'waiting' && item.autoContinue))) return t('AgentAccounts.switchingTo', { value1: switchedTo })
  switch (item.status) {
    case 'retrying':
      return t('ChatUsageLimit.quotaExhaustedResuming')
    case 'continued':
      return item.continuedAt === null ? t('ChatUsageLimit.quotaExhaustedResumed') : t('ChatUsageLimit.quotaExhaustedResumedAt', { value1: formatClock(item.continuedAt, now) })
    case 'waiting':
      if (item.autoContinue && item.continueAt !== null) return t('ChatUsageLimit.quotaExhaustedAutoResumeAt', { value1: formatClock(item.continueAt, now) })
  }
  if (item.resetsAt !== null && item.resetsAt <= now) return t('ChatUsageLimit.quotaRestored')
  return item.resetsAt === null ? t('ChatUsageLimit.quotaExhausted') : t('ChatUsageLimit.quotaExhaustedResets', { value1: formatClock(item.resetsAt, now) })
}

export function ChatUsageLimitLine({ item, agent }: { item: UsageLimitItem; agent?: AgentKind }) {
  const now = useNow(60_000)
  const switchedTo = useSwitchedTo(item, agent)
  const waiting = item.status === 'waiting' && item.autoContinue
  return (
    <div className="chat-request-line" data-waiting={waiting || undefined}>
      {usageLimitText(item, now, switchedTo)}
    </div>
  )
}

// While the chat waits on a usage limit, in the flow right after the turn it stopped. It does not
// take the composer's place as a request does: writing to the agent is still how the user goes on
// another way, and that drops the wait.
export function ChatUsageLimitCard({ conversation, item, spentAccount }: { conversation: Conversation; item: UsageLimitItem; spentAccount: string | null }) {
  const perform = usePerform()
  const at = useHostPlace()
  const surface = useChatSurface()
  const supported = useUsageLimitSupported()
  const now = useNow(30_000)
  const [busy, setBusy] = useState(false)
  // What the user just ticked, shown until core's word on it comes back with the item.
  const [wanted, setWanted] = useState<boolean | null>(null)
  const installed = useInstalledAgents()
  const usage = useCore((s) => s.usage)
  const accounts = useCore((s) => s.accounts)
  const accountReadings = useCore((s) => s.accountUsage)
  const chosen = accounts ? chosenAccount(accounts, conversation) : null
  const canSwitchAccount = useCore((s) => s.rpc?.features.includes(chosen ? 'conversation-accounts' : 'agent-accounts') ?? false)
  const usageDisplay = usePreferences((s) => s.usageDisplay)
  // The run that continues it, as the schedule list has it; a run the user scheduled in this chat
  // may have taken the limit over: it continues at its time, in the unattended mode, and is the
  // user's to manage, so the checkbox (which would only cancel their run) gives way to a link.
  const run = useCore((s) => (item.runId ? s.schedules.find((each) => each.id === item.runId) : undefined))
  const mode = useCore((s) => s.chatSettings?.unattendedMode ?? 'acceptEdits')
  const switchedTo = useSwitchedTo(item, conversation.agent)
  if (!supported) return null
  const takenOver = run?.target.kind === 'conversation' && item.status === 'waiting' && item.autoContinue ? run : null
  const nextAccount = !switchedTo && canSwitchAccount ? availableSwitchAccount(accounts, accountReadings, conversation, spentAccount, now) : null
  // Without an account of its own the conversation moves by moving its agent, and the others with it.
  const nextAccountHint = nextAccount ? [
    accountQuotaStatus(accountUsage(accountReadings, conversation.agent, nextAccount.id), true, usageDisplay, now)?.status,
    chosen ? null : t('ChatUsageLimit.switchesActiveAccount', { value1: agentLabel(conversation.agent) })
  ].filter(Boolean).join('\n') : undefined
  // Handing off is offered to the first other agent with room to take the work; the composer's
  // picker then lets the user choose any of them.
  const other = installed.find((agent) => agent !== conversation.agent && ['ok', 'tight'].includes(quotaVerdict(usage?.[agent], now).state)) ?? null
  const handoff = surface.handoff && other ? () => surface.handoff?.(other) : null
  const target = { id: conversation.id, stageId: item.stageId, itemId: item.id }
  const retrying = busy || item.status === 'retrying'
  const toggle = async (autoContinue: boolean) => {
    setWanted(autoContinue)
    await perform((rpc) => rpc.call('conversations.setUsageLimitAutoContinue', { ...target, autoContinue }))
    setWanted(null)
  }
  const retry = async () => {
    setBusy(true)
    await perform((rpc) => rpc.call('conversations.retryUsageLimit', target))
    setBusy(false)
  }
  const switchAndRetry = async (account: AgentAccount) => {
    setBusy(true)
    try {
      const switched = chosen
        ? await perform((rpc) => rpc.call('conversations.setAccount', { id: conversation.id, account: account.id }))
        : await perform((rpc) => rpc.call('accounts.activate', { agent: conversation.agent, id: account.id }))
      if (!switched) return
      await perform((rpc) => rpc.call('conversations.retryUsageLimit', target))
    } finally {
      setBusy(false)
    }
  }
  const detail = switchedTo && (retrying || item.status === 'waiting')
    ? t('AgentAccounts.switchingTo', { value1: switchedTo })
    : retrying
    ? t('ChatUsageLimit.retrying')
    : takenOver
      ? takenOver.notBefore !== null
        ? t('ChatUsageLimit.willResumeAtUnattendedInMode', { time: scheduleTime(takenOver.notBefore, now), value2: UNATTENDED_LABEL[mode] })
        : t('ChatUsageLimit.willResumeWhenQuotaResetsUnattendedInMode', { value2: UNATTENDED_LABEL[mode] })
    : item.autoContinue && item.continueAt !== null
      ? t('ChatUsageLimit.willAutoResumeAt', { value1: formatClock(item.continueAt, now) })
      : item.resetsAt !== null
        ? item.resetsAt <= now
          ? t('ChatUsageLimit.quotaRestored')
          : t('ChatUsageLimit.quotaResets', { value1: formatClock(item.resetsAt, now) })
        : t('ChatUsageLimit.quotaResetTimeIsUnknown')
  return (
    <div className="chat-request chat-usage-limit" role="status">
      <div className="chat-request-title">{item.throttled ? t('ChatUsageLimit.usedTooOften') : t('ChatUsageLimit.conversationQuotaExhausted')}</div>
      <p className="chat-request-detail muted">{detail}</p>
      {item.throttled && !switchedTo && !retrying && <p className="chat-request-detail muted">{t('ChatUsageLimit.otherModelsMayWork')}</p>}
      {item.error && !retrying && <p className="chat-request-detail chat-usage-limit-error">{tr('ChatUsageLimit.lastResumeFailed', { value1: item.error })}</p>}
      {item.autoContinueStopped && !item.autoContinue && !retrying && <p className="chat-request-detail chat-usage-limit-error">{t('ChatUsageLimit.autoResumeStopped')}</p>}
      <div className="chat-request-actions">
        {takenOver ? (
          <button type="button" className="link-button settings-link" onClick={() => setSchedulesOpen(true)}>{t('ChatDock.manageSchedule')}</button>
        ) : (
          <label className="conversation-confirm">{tr('ChatUsageLimit.autoResumeWhenQuotaResets', { value1: <input type="checkbox" checked={wanted ?? item.autoContinue} disabled={retrying} onChange={(event) => void toggle(event.target.checked)} /> })}</label>
        )}
        {!takenOver && item.runId && item.autoContinue && item.status === 'waiting' && (
          <button type="button" className="link-button" onClick={() => setSchedulesOpen(true)}>{t('ChatUsageLimit.viewInSchedules')}</button>
        )}
        <span className="chat-dock-spacer" />
        {nextAccount && (
          <button type="button" className="button" disabled={retrying} title={nextAccountHint} onClick={() => void switchAndRetry(nextAccount)}>
            {t('ChatUsageLimit.switchAccountAndRetry', { value1: accountName(nextAccount, at) })}
          </button>
        )}
        {handoff && other && (
          <button type="button" className="button" disabled={retrying} onClick={handoff}>{tr('ChatComposer.handOffTo', { value1: agentLabel(other) })}</button>
        )}
        <button type="button" className="button primary" disabled={retrying} onClick={() => void retry()}>
          {retrying ? t('ChatUsageLimit.retrying') : t('ChatUsageLimit.retryNow')}
        </button>
      </div>
    </div>
  )
}

function UsageLimitNotice({ item, squadRunId }: { item: UsageLimitItem; squadRunId?: string | null }) {
  const taskId = useCore((s) => squadRunId ? s.squadRuns[squadRunId]?.taskId : undefined)
  const resetsAt = item.resetsAt === null ? null : new Date(item.resetsAt).toLocaleString(getLanguage(), {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short'
  })
  const openTeam = () => {
    if (!taskId) return
    const state = useWindow.getState()
    if (state.section !== 'tasks' || state.selectedId !== taskId || state.view !== 'chat') selectTask(taskId, 'chat')
    useWindow.setState({ inspectorOpen: true, taskInspectorTab: 'squad' })
  }
  return (
    <div className="chat-request chat-usage-limit" role="status">
      <div className="chat-request-title">{item.rateLimited ? t('ChatUsageLimit.workbuddyRateLimited') : item.throttled ? t('ChatUsageLimit.usedTooOften') : t('ChatUsageLimit.conversationQuotaExhausted')}</div>
      {resetsAt && <p className="chat-request-detail muted">{t('ChatUsageLimit.limitResetsAt', { time: resetsAt })}</p>}
      {item.message && <p className="chat-request-detail muted">{item.message}</p>}
      {taskId && <div className="chat-request-actions">
        <button type="button" className="link-button settings-link" onClick={openTeam}>{t('TaskChat.viewSquadInInspector')}</button>
      </div>}
    </div>
  )
}

// In the conversation's flow: the card while the chat waits on the limit, then the line it leaves.
// spentAccount: the agent account the stopped turn ran on; null on a provider, or while unknown.
export function ChatUsageLimitEntry({ conversationId, item, spentAccount = null }: { conversationId: string; item: UsageLimitItem; spentAccount?: string | null }) {
  const conversation = useCore((s) => s.conversations[conversationId])
  const supported = useUsageLimitSupported()
  const now = useNow(30_000)
  const open = usageLimitOpen(item, now)
  if (item.rateLimited || conversation?.squadRunId) return <UsageLimitNotice item={item} squadRunId={conversation?.squadRunId} />
  return conversation && supported && open ? <ChatUsageLimitCard conversation={conversation} item={item} spentAccount={spentAccount} /> : <ChatUsageLimitLine item={item} agent={conversation?.agent} />
}
