import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { AgentAccounts, AgentUsage, Conversation } from '@antumi/protocol'
import { ChatUsageLimitEntry, availableSwitchAccount, usageLimitOpen, usageLimitText, type UsageLimitItem } from './components/ChatUsageLimit'
import { renderToStaticMarkup } from './test-host'

const NOW = Date.parse('2026-10-09T07:30:00Z')
const conversation: Conversation = {
  id: 'conv',
  title: 'Test',
  titleLocked: false,
  agent: 'claude',
  projectPaths: [],
  workspacePath: '/p',
  managedWorkspace: false,
  sessionId: null,
  taskId: null,
  createdAt: NOW - 120_000,
  updatedAt: NOW - 60_000,
  archivedAt: null
}
const store = vi.hoisted(() => {
  const conversations: Record<string, Conversation> = {}
  return {
    conversations,
    squadRuns: { 'run-1': { taskId: 'task-1' } },
    schedules: [],
    usage: null,
    accounts: null as AgentAccounts | null,
    accountUsage: [] as AgentUsage[],
    rpc: null as { features: string[] } | null,
    chatSettings: null
  }
})
vi.mock('./core-store', () => ({
  usePerform: () => vi.fn(),
  setSchedulesOpen: vi.fn(),
  useCore: (select: (state: typeof store) => unknown) => select(store),
  useUsageLimitSupported: () => true
}))
vi.mock('./installed-agents', () => ({ useInstalledAgents: () => [] }))
vi.mock('./components/chat-surface', () => ({ useChatSurface: () => ({ handoff: null }) }))
vi.mock('./usage-format', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./usage-format')>()
  return { ...actual, useNow: () => NOW }
})

const item = (fields: Partial<UsageLimitItem> = {}): UsageLimitItem => ({
  id: 'limit:turn',
  stageId: 'stage',
  revision: 1,
  at: NOW - 60_000,
  kind: 'usageLimit',
  message: 'usage limit reached',
  resetsAt: NOW + 60_000,
  autoContinue: false,
  status: 'waiting',
  continueAt: null,
  continuedAt: null,
  error: null,
  runId: null,
  ...fields
})

it('collapses a waiting usage-limit card when its reset time arrives', () => {
  expect(usageLimitOpen(item(), NOW)).toBe(true)
  expect(usageLimitOpen(item({ resetsAt: NOW }), NOW)).toBe(false)
  expect(usageLimitText(item({ resetsAt: NOW }), NOW)).toBe('额度已恢复')
})

it('keeps a card open when the recovery time is unknown', () => {
  expect(usageLimitOpen(item({ resetsAt: null }), NOW)).toBe(true)
})

it('keeps a failed or retrying card open past its reset time with the error and retry button', () => {
  const failed = item({ resetsAt: NOW - 60_000, error: 'start-failed' })
  expect(usageLimitOpen(failed, NOW)).toBe(true)
  expect(usageLimitOpen(item({ resetsAt: NOW, error: 'start-failed' }), NOW)).toBe(true)
  expect(usageLimitOpen(item({ resetsAt: NOW - 60_000, status: 'retrying', error: null }), NOW)).toBe(true)
  expect(usageLimitOpen(item({ resetsAt: NOW - 60_000, status: 'continued', error: null }), NOW)).toBe(false)
  expect(usageLimitOpen(item({ resetsAt: NOW - 60_000, status: 'cancelled', error: 'start-failed' }), NOW)).toBe(false)

  store.conversations = { [conversation.id]: conversation }
  try {
    const failedHtml = renderToStaticMarkup(createElement(ChatUsageLimitEntry, { conversationId: conversation.id, item: failed }))
    expect(failedHtml).toContain('上次没能继续：start-failed')
    expect(failedHtml).toContain('额度已恢复')
    expect(failedHtml).toContain('立即重试')
    expect(failedHtml).not.toContain('额度将在')

    const restoredHtml = renderToStaticMarkup(createElement(ChatUsageLimitEntry, { conversationId: conversation.id, item: item({ resetsAt: NOW }) }))
    expect(restoredHtml).toContain('额度已恢复')
    expect(restoredHtml).not.toContain('立即重试')
  } finally {
    store.conversations = {}
  }
})

it('says which account a limit moved the agent to, going on and once it went on', () => {
  expect(usageLimitText(item({ switchedTo: 'work', autoContinue: true }), NOW, '工作')).toBe('额度用完，正在换到账号「工作」继续')
  expect(usageLimitText(item({ switchedTo: 'work', status: 'continued', continuedAt: NOW }), NOW, '工作')).toBe('已换到账号「工作」继续')
  expect(usageLimitText(item({ resetsAt: NOW }), NOW, null)).toBe('额度已恢复')
})

it('shows the WorkBuddy rate limit and team entry without the old resume controls or switch message', () => {
  store.conversations = { [conversation.id]: { ...conversation, squadRunId: 'run-1', agent: 'workbuddy' } }
  try {
    const html = renderToStaticMarkup(createElement(ChatUsageLimitEntry, {
      conversationId: conversation.id,
      item: item({ rateLimited: true, error: 'squad-managed', message: 'Quota exceeded: 429', resetsAt: NOW, switchedTo: 'work' })
    }))
    expect(html).toContain('WorkBuddy 使用频率受限')
    expect(html).toContain('限制重置时间')
    expect(html).toContain('Quota exceeded: 429')
    expect(html).toContain('在检查器里看团队')
    for (const hidden of ['立即重试', '自动继续', '正在换到', 'squad-managed']) expect(html).not.toContain(hidden)
  } finally {
    store.conversations = {}
  }
})

it('says an account was used too often, goes on by itself at the reset, and that another model may work', () => {
  store.conversations = { [conversation.id]: { ...conversation, agent: 'workbuddy' } }
  try {
    const html = renderToStaticMarkup(createElement(ChatUsageLimitEntry, {
      conversationId: conversation.id, item: item({ throttled: true, autoContinue: true, resetsAt: NOW + 3_600_000, continueAt: NOW + 3_605_000 })
    }))
    for (const shown of ['使用频率受限', '自动继续', '手动换个模型', '立即重试']) expect(html).toContain(shown)
    expect(html).not.toContain('会话额度已用完')
  } finally {
    store.conversations = {}
  }
})

it('offers one-click switching to another account with available quota on the limit card', () => {
  const accounts: AgentAccounts = {
    accounts: [
      { agent: 'workbuddy', id: 'spent', label: '主号', email: null, plan: null, signedIn: true, createdAt: 1 },
      { agent: 'workbuddy', id: 'spare', label: '备用号', email: null, plan: null, signedIn: true, createdAt: 2 },
      { agent: 'workbuddy', id: 'unknown', label: '无数据', email: null, plan: null, signedIn: true, createdAt: 3 }
    ],
    active: { workbuddy: 'spent' },
    autoSwitch: false
  }
  const accountUsage: AgentUsage[] = [
    { agent: 'workbuddy', account: 'spent', status: 'ok', windows: [{ kind: 'monthly', model: null, usedPercent: 100, windowMinutes: 43_200, resetsAt: null }], plan: null, error: null, updatedAt: NOW - 1000, resetCredits: null },
    { agent: 'workbuddy', account: 'spare', status: 'ok', windows: [{ kind: 'monthly', model: null, usedPercent: 25, windowMinutes: 43_200, resetsAt: null }], plan: null, error: null, updatedAt: NOW - 1000, resetCredits: null }
  ]
  const pinned: Conversation = { ...conversation, agent: 'workbuddy', chatOptions: { permissionMode: null, model: null, effort: null, account: 'spent' } }
  expect(availableSwitchAccount(accounts, accountUsage, pinned, 'spent', NOW)?.id).toBe('spare')
  expect(availableSwitchAccount(accounts, [accountUsage[0]!], pinned, 'spent', NOW)).toBeNull()
  expect(availableSwitchAccount(accounts, accountUsage, { ...pinned, modelProvider: 'p1' }, 'spent', NOW)).toBeNull()

  store.conversations = { [pinned.id]: pinned }
  store.accounts = accounts
  store.accountUsage = accountUsage
  store.rpc = { features: ['agent-accounts', 'conversation-accounts'] }
  try {
    const html = renderToStaticMarkup(createElement(ChatUsageLimitEntry, { conversationId: pinned.id, item: item(), spentAccount: 'spent' }))
    expect(html).toContain('切换到「备用号」继续')
    expect(html).toContain('title="本月 25%"')
    // Following the active account, the button moves every conversation that does, and says so.
    store.conversations = { [pinned.id]: { ...pinned, chatOptions: { permissionMode: null, model: null, effort: null } } }
    const following = renderToStaticMarkup(createElement(ChatUsageLimitEntry, { conversationId: pinned.id, item: item(), spentAccount: 'spent' }))
    expect(following).toContain('其他跟随当前账号的会话也会改用这个账号')
    expect(html).not.toContain('其他跟随当前账号的会话也会改用这个账号')
    // Which account ran out is not known yet: nothing to switch from.
    expect(renderToStaticMarkup(createElement(ChatUsageLimitEntry, { conversationId: pinned.id, item: item() }))).not.toContain('继续</button>')
    store.conversations = { [pinned.id]: pinned }
    const alreadySwitching = renderToStaticMarkup(createElement(ChatUsageLimitEntry, { conversationId: pinned.id, item: item({ switchedTo: 'spare', autoContinue: true }), spentAccount: 'spent' }))
    expect(alreadySwitching).not.toContain('切换到「备用号」继续')
  } finally {
    store.conversations = {}
    store.accounts = null
    store.accountUsage = []
    store.rpc = null
  }
})

describe('availableSwitchAccount', () => {
  const account = (id: string) => ({ agent: 'codex' as const, id, label: id, email: null, plan: null, signedIn: true, createdAt: 1 })
  const reading = (id: string, usedPercent: number): AgentUsage => ({
    agent: 'codex', account: id, status: 'ok', windows: [{ kind: 'weekly', model: null, usedPercent, windowMinutes: 10_080, resetsAt: NOW + 60_000 }],
    plan: null, error: null, updatedAt: NOW - 1000, resetCredits: null
  })
  const wallet = (id: string, hasCredits: boolean): AgentUsage => ({ ...reading(id, 0), windows: [], wallet: { balance: hasCredits ? '5' : '0', hasCredits, unlimited: false } })
  const on = (active: string): AgentAccounts => ({ accounts: ['a', 'b', 'c'].map(account), active: { codex: active }, autoSwitch: false })
  const chat = (chosen: string | null = null): Conversation => ({ ...conversation, agent: 'codex', chatOptions: { permissionMode: null, model: null, effort: null, account: chosen } })

  it('offers nothing once the conversation is on another account with quota', () => {
    const readings = [reading('a', 100), reading('b', 5), reading('c', 70)]
    expect(availableSwitchAccount(on('b'), readings, chat(), 'a', NOW)).toBeNull()
    expect(availableSwitchAccount(on('a'), readings, chat('b'), 'a', NOW)).toBeNull()
    // Not read yet is no reason to move it off again.
    expect(availableSwitchAccount(on('b'), [reading('a', 100), reading('c', 70)], chat(), 'a', NOW)).toBeNull()
  })

  it('offers the third account where the one moved to is used up too, and never the one that ran out', () => {
    expect(availableSwitchAccount(on('b'), [reading('a', 100), reading('b', 100), reading('c', 70)], chat(), 'a', NOW)?.id).toBe('c')
    // The reading of the account that ran out may lag behind the limit it hit.
    expect(availableSwitchAccount(on('b'), [reading('a', 90), reading('b', 100)], chat(), 'a', NOW)).toBeNull()
  })

  it('passes over an empty wallet, or an account without a reading, for one known to have credit', () => {
    expect(availableSwitchAccount(on('a'), [reading('a', 100), wallet('b', false), wallet('c', true)], chat(), 'a', NOW)?.id).toBe('c')
    expect(availableSwitchAccount(on('a'), [reading('a', 100), wallet('c', true)], chat(), 'a', NOW)?.id).toBe('c')
    expect(availableSwitchAccount(on('a'), [reading('a', 100), wallet('b', false)], chat(), 'a', NOW)).toBeNull()
  })

  it('takes a conversation whose chosen account is gone as following the active one', () => {
    expect(availableSwitchAccount(on('a'), [reading('a', 100), reading('b', 5)], chat('removed'), 'a', NOW)?.id).toBe('b')
  })
})
