import { AppState, Platform } from 'react-native'
import * as Application from 'expo-application'
import * as Device from 'expo-device'
import { randomUUID } from 'expo-crypto'
import { create } from 'zustand'
import {
  ATTACHMENT_CHUNK_BYTES,
  AgentKind,
  ChatItem,
  Conversation,
  MAX_CHAT_IMAGES,
  RPC_ERROR,
  RpcError,
  usageAccount, USAGE_WINDOW_KINDS,
  appendChatText,
  conversationAlert,
  conversationAsking,
  conversationWaiting,
  base64Url,
  chatReferencesIn,
  decodePairingCode,
  mergeChatItems,
  prependChatItems,
  replaceChatStage,
  shiftChatReferences,
  type AgentCall,
  type ChatCatalog,
  type ChatDecision,
  type ChatOption,
  type AgentUsage,
  type ChatPermissionMode,
  type ChatReference,
  type MobileAccess,
  type MobileHello,
  type MobileOfflineAlerts,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type Task,
  type ModelProvider,
  AGENT_KINDS, agentReadiness
} from '@antumi/protocol'
import { connectMobile, MobileConnectError, type MobileConnection, type MobileWelcome, type NoiseKeyPair } from '@antumi/protocol/mobile'
import { clock, t } from './i18n'
import { requestModelCatalog } from './model-catalog'
import { androidNotices, backgroundService, computerNotices, networkChanges, networkNow, scheduleLink } from './android-connection'
import { LiveListUpdates, routeNotification, samePairing, type ConversationNoticeTarget, type NotificationTarget } from './conversation-notifications'
import { OfflineAlerts, type OfflineAlert } from './offline-alerts'
import { migrateOfflinePreferences, offlinePreference } from './offline-preferences'
import { push, reset, useNavigation, type Route } from './navigation'
import { reconcileDeliveries, type ChatDelivery } from './chat-deliveries'
import { requestFailure as failure } from './request-failure'
import { quotaNotices, conversationOnScreen, forgetPush, onPushChanged, pushOwnsAlert, stopPush, syncPush } from './push'
import { dropCache, loadComputers, loadSettings, phoneKey, readCache, saveComputers, saveSettings, writeCache, type Computer, type Settings } from './storage'

// The phone's one link to a computer at a time, and what it holds of it. After every connect it
// reads everything again rather than catching up (docs/MOBILE.md, 断线恢复与冲突).

export type LinkStatus = 'idle' | 'connecting' | 'online' | 'offline' | 'disconnected' | 'revoked'
export type ChatView = { items: ChatItem[]; before: string | null; truncated: boolean }
// Images in a draft are already uploaded, so they belong to the computer they went to.
export type DraftImage = { id: string; width: number; height: number }
export type Draft = { text: string; images: DraftImage[]; references?: ChatReference[] }
export const EMPTY_DRAFT: Draft = { text: '', images: [] }

type State = {
  ready: boolean
  locked: boolean
  settings: Settings
  computers: Computer[]
  current: string | null
  status: LinkStatus
  backgroundState: 'stopped' | 'starting' | 'running' | 'failed'
  welcome: MobileWelcome | null
  conversations: Record<string, Conversation>
  tasks: Record<string, Task>
  chats: Record<string, ChatView>
  // Each agent's usage limits on this computer; null until it says, or when it cannot.
  providers: ModelProvider[]
  usage: AgentUsage[] | null
  // What the user wrote in a chat and has not sent, by conversation, while the app runs.
  drafts: Record<string, Draft>
  deliveries: Record<string, ChatDelivery[]>
  // The computer's own bridge pushes its offline notice, so this phone leaves that to it.
  offlinePush: boolean
  // This pairing's explicit handoff: `local` notifies here, `arming` has stopped the local notice
  // while the bridge installs the destination, `owned` means the bridge delivers.
  offlineRelay: 'local' | 'arming' | 'owned'
  // The choice has not reached the computer's bridge yet.
  offlinePending: boolean
  // The computer's bridge can take a handoff at all, though this phone may not have agreed.
  offlineAvailable: boolean
  // A short message for the user, shown once.
  notice: string | null
}

export const useSession = create<State>()(() => ({
  ready: false,
  locked: false,
  settings: { lock: false, backgroundConnection: false, conversationAlerts: false, offlineAlerts: false, offlineRecovery: false, offlinePushUrl: null, offlinePrefsMigrated: false },
  computers: [],
  current: null,
  status: 'idle',
  backgroundState: 'stopped',
  welcome: null,
  conversations: {},
  tasks: {},
  chats: {},
  providers: [],
  usage: null,
  drafts: {},
  deliveries: {},
  offlinePush: false,
  offlineRelay: 'local',
  offlinePending: false,
  offlineAvailable: false,
  notice: null
}))

const PAGE_LIMIT = 200
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000]

let key: NoiseKeyPair | null = null
let connection: MobileConnection | null = null
let handshake: AbortController | null = null
let pairing: { computer: string; cancel: () => void } | null = null
let cancelRetry: (() => void) | undefined
let cancelProbe: (() => void) | undefined
let probing: MobileConnection | null = null
let service: { owner: number; computer: string; cancelStart: () => void } | null = null
let serviceOwner = 0
let generation = 0
let attempt = 0
let cacheTimer: ReturnType<typeof setTimeout> | null = null
let backgroundAt: number | null = null
const watched = new Set<string>()
const opened: string[] = []
let computerWrites = Promise.resolve()
let settingWrites = Promise.resolve()
let conversationUpdates = new LiveListUpdates<Conversation>()
let taskUpdates = new LiveListUpdates<Task>()
type TaskNotice = { target: ConversationNoticeTarget; alert: 'finished' | 'finishedAsking'; title: string }
const taskNotices = new Map<string, TaskNotice[]>()
let refreshId = 0
let routeTarget: NotificationTarget | null = null
let pushRevocation = 0
let resolvingTarget: NotificationTarget | null = null
const forgetting = new Set<string>()
let offlineTimer: (() => void) | undefined

// The arming handoff this phone already acknowledged, so a repeated notification or reconnect does
// not send a second ack for the same version. Cleared when the link changes.
let acknowledged: { computer: string; version: number } | null = null

// One notice per outage, after the computer stays gone past the grace; and a recovery only after
// one was shown. The phone's own network loss pauses the judgement (offline-alerts.ts).
const offline = new OfflineAlerts((alert) => offlineAlert(alert))

function clearOfflineTimer(): void {
  offlineTimer?.()
  offlineTimer = undefined
}

function offlineAlert(alert: OfflineAlert): void {
  const computer = computerOf()
  if (!computer) return
  if (alert.kind === 'online') {
    computerNotices.show(computer.key, computer.name, t('offlineNoticeRecovered'))
    void updateComputers((computers) => computers.map((each) => each.key === computer.key ? { ...each, offlineNotifiedAt: null } : each)).catch(() => {})
    return
  }
  const key = computer.key
  // Only a notice the system actually took counts as told; a denied permission or a closed channel
  // leaves the outage owed, not falsely reported.
  void computerNotices.show(key, computer.name, t('offlineNoticeBody', { when: clock(alert.lastOnlineAt) })).then((shown) => {
    if (!shown) {
      offline.deliveryFailed()
      return
    }
    if (computerOf()?.key !== key) return
    void updateComputers((computers) => computers.map((each) => each.key === key ? { ...each, offlineNotifiedAt: Date.now() } : each)).catch(() => {})
  })
}

function scheduleOfflineCheck(): void {
  clearOfflineTimer()
  if (!canCheckOffline()) return
  const wait = offline.nextCheckIn(Date.now())
  if (wait === null) return
  // Switching computers or reconnecting invalidates a countdown that belongs to the old link.
  const owner = generation
  const key = useSession.getState().current
  offlineTimer = scheduleLink(() => {
    offlineTimer = undefined
    if (owner !== generation || useSession.getState().current !== key || !canCheckOffline()) return
    if (offline.check(Date.now())) clearOfflineTimer()
    else scheduleOfflineCheck()
  }, wait)
}

function canCheckOffline(): boolean {
  const state = useSession.getState()
  const computer = computerOf(state)
  return Boolean(computer && !computer.paused && !computer.forgetPending &&
    state.status !== 'disconnected' && state.status !== 'revoked' && mayConnect())
}

// This pairing's choice, and whether its bridge owns the notice. Called on connect and after each
// change. `arming` also stops the local notice: the phone persisted that the handoff is under way,
// and two notices for one outage are worse than a late one.
function applyOfflineSettings(at = Date.now()): void {
  const state = useSession.getState()
  const computer = computerOf(state)
  const preference = offlinePreference(computer)
  offline.configure(preference.alerts, preference.recovery, at)
  offline.relay(computer?.offlineRelay != null, at)
  // The persisted handoff is what this pairing last confirmed; show it until a newer snapshot says
  // otherwise, so a cold start never reads as local while the bridge is still delivering.
  useSession.setState({
    offlineRelay: computer?.offlineRelay?.state ?? 'local',
    offlinePush: computer?.offlineRelay?.state === 'owned',
    offlinePending: Boolean(computer?.offlinePending)
  })
  scheduleOfflineCheck()
}

// A link that ended or failed to open: the computer is unreachable from now until it answers again.
function markUnreachable(): void {
  const computer = computerOf()
  if (!computer || computer.paused) return
  const owner = generation
  offline.disconnectedAt(Date.now(), computer.lastOnlineAt ?? null)
  scheduleOfflineCheck()
  void networkNow().then((available) => {
    if (available !== false || owner !== generation || computerOf()?.key !== computer.key) return
    offline.networkChanged(false, Date.now())
    scheduleOfflineCheck()
  })
}

function networkChanged(available: boolean): void {
  offline.networkChanged(available, Date.now())
  if (!canCheckOffline()) offline.suspend()
  if (!available) {
    clearOfflineTimer()
    return
  }
  const state = useSession.getState()
  if (state.status === 'online' && connection) probe(connection)
  else if (state.status === 'offline' || state.status === 'idle') resumeLink()
  scheduleOfflineCheck()
}

function refreshNetwork(): void {
  void networkNow().then((available) => { if (available !== null) networkChanged(available) })
}

function hello(): MobileHello {
  return {
    name: Device.deviceName ?? Device.modelName ?? 'Phone',
    platform: Platform.OS === 'android' ? 'android' : Platform.OS === 'ios' ? 'ios' : 'other',
    app: Application.nativeApplicationVersion ?? ''
  }
}

// The hosts first, which win when near; a bridge, which reaches the computer from anywhere, after.
function urls(computer: Pick<Computer, 'hosts' | 'port' | 'bridges'>): string[] {
  return [...computer.hosts.map((host) => `ws://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${computer.port}/`), ...computer.bridges]
}

export function computerOf(state: State = useSession.getState()): Computer | null {
  return state.computers.find((computer) => computer.key === state.current) ?? null
}

// What the computer lets this phone do: as this link was told, or as last saved while offline.
function access(): MobileAccess | null {
  const state = useSession.getState()
  return state.welcome?.access ?? computerOf(state)?.access ?? null
}

export function canOperate(): boolean {
  return access() === 'operate'
}

export function viewsOnly(): boolean {
  return access() === 'view'
}

function say(text: string): void {
  useSession.setState({ notice: text })
}

async function updateComputers(change: (computers: Computer[]) => Computer[]): Promise<void> {
  const computers = change(useSession.getState().computers)
  useSession.setState({ computers })
  computerWrites = computerWrites.catch(() => {}).then(() => saveComputers(computers))
  await computerWrites
}

export async function boot(): Promise<void> {
  key = await phoneKey()
  const [loadedComputers, loadedSettings] = await Promise.all([loadComputers(), loadSettings()])
  // The old build kept one global offline choice; give it once to the pairing it last applied to.
  const migration = migrateOfflinePreferences(loadedComputers, loadedSettings)
  const settings = migration.migrated ? { ...loadedSettings, offlinePrefsMigrated: true } : loadedSettings
  const computers = migration.computers
  if (migration.migrated) {
    await Promise.all([saveComputers(computers), saveSettings(settings)]).catch(() => {})
  }
  useSession.setState({ computers, settings, locked: settings.lock, ready: true })
  refreshNetwork()
  // The system's own network callback, so a lost network pauses the countdown at once even without
  // the background service.
  networkChanges.listen((available) => networkChanged(available))
  backgroundService.listen(({ type, owner, available }) => {
    if (service?.owner !== owner || service.computer !== useSession.getState().current) return
    if (type === 'started') {
      service.cancelStart()
      useSession.setState({ backgroundState: 'running' })
      resumeLink()
    } else if (type === 'network') {
      if (typeof available === 'boolean') networkChanged(available)
      if (useSession.getState().backgroundState === 'running') resumeLink()
    } else {
      stopBackground(type === 'failed' ? 'failed' : 'stopped')
      if (!foreground()) suspendLink()
    }
  })
  AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      if (backgroundAt !== null && useSession.getState().settings.lock && Date.now() - backgroundAt > 60_000) useSession.setState({ locked: true })
      backgroundAt = null
      startBackgroundConnection()
      refreshNetwork()
      resumeLink()
    } else {
      backgroundAt ??= Date.now()
      if (Platform.OS === 'android' && !mayConnect()) suspendLink()
    }
  })
  const first = computers[0]
  if (!first) return
  if (first.paused) {
    clearOfflineTimer()
    offline.reset()
    useSession.setState({ current: first.key, status: first.paused })
    applyOfflineSettings()
    // A notice sent before the app closed is not sent again; only its recovery can follow.
    restoreOfflineMarker(first)
    if (first.paused === 'disconnected') await showCached(first.key, generation)
  } else if (mayConnect()) {
    void connectComputer(first, false)
  } else {
    useSession.setState({ current: first.key })
    applyOfflineSettings()
    restoreOfflineMarker(first)
    await showCached(first.key, generation)
  }
}

// Connects to a paired computer unless already on it; false when it is not paired here.
export function openComputer(computerKey: string): boolean {
  const { computers, current, status } = useSession.getState()
  if (forgetting.has(computerKey) || !computers.some((computer) => computer.key === computerKey)) return false
  if (computerKey !== current || status === 'offline' || status === 'idle') void connect(computerKey)
  return true
}

function restoreOfflineMarker(computer: Computer | null): void {
  if (computer?.offlineNotifiedAt != null) offline.restore(true, computer.lastOnlineAt ?? null)
}

export function unlock(): void {
  useSession.setState({ locked: false })
}

export async function setConversationAlerts(enabled: boolean): Promise<void> {
  if (!enabled) clearConversationNotices()
  await updateSettings({ conversationAlerts: enabled }).catch(() => say(t('settingsSaveFailed')))
}

// This pairing's offline notices. Core keeps the choice per device, so its bridge can push while
// the computer itself is unreachable. Another computer's choice is never sent here.
export async function setOfflineAlerts(enabled: boolean): Promise<void> {
  const computer = computerOf()
  if (!computer) return
  const recovery = enabled ? computer.offlineRecovery ?? false : false
  await updateComputer(computer.key, (each) => ({ ...each, offlineAlerts: enabled, offlineRecovery: recovery }))
    .catch(() => say(t('settingsSaveFailed')))
  if (!enabled) {
    clearOfflineTimer()
    computerNotices.clear(computer.key)
    if (computer.offlineRelay == null) clearStoredOfflineMarker(computer.key)
  }
  applyOfflineSettings()
  await syncOfflineAlerts()
}

export async function setOfflineRecovery(enabled: boolean): Promise<void> {
  const computer = computerOf()
  if (!computer) return
  await updateComputer(computer.key, (each) => ({ ...each, offlineRecovery: enabled }))
    .catch(() => say(t('settingsSaveFailed')))
  applyOfflineSettings()
  await syncOfflineAlerts()
}

// This pairing's own topic for the notice a bridge pushes; null keeps the local notice.
export async function setOfflinePushUrl(url: string | null): Promise<void> {
  const computer = computerOf()
  if (!computer) return
  await updateComputer(computer.key, (each) => ({ ...each, offlinePushUrl: url }))
    .catch(() => say(t('settingsSaveFailed')))
  await syncOfflineAlerts()
}

async function updateComputer(computerKey: string, change: (computer: Computer) => Computer): Promise<void> {
  await updateComputers((computers) => computers.map((each) => each.key === computerKey ? change(each) : each))
}

async function syncOfflineAlerts(): Promise<void> {
  const link = connection
  const computer = computerOf()
  if (!computer) return
  if (!link) {
    // Edited while disconnected: show it as waiting to sync, not as if the computer has it.
    await updateComputer(computer.key, (each) => ({ ...each, offlinePending: true })).catch(() => {})
    useSession.setState({ offlinePending: true })
    return
  }
  const preference = offlinePreference(computer)
  try {
    const result = await link.call('mobile.setOfflineAlerts', {
      enabled: preference.alerts, recovery: preference.recovery, url: preference.url,
      ...(computer.forgetPending ? { withdraw: true } : {})
    })
    if (connection !== link || useSession.getState().current !== computer.key) return
    await applyOfflineState(computer.key, result)
    // Forgetting waits for the bridge to confirm it dropped this phone before the pairing goes.
    if (computer.forgetPending) {
      if (result.pending === false) await finishForget(computer.key)
      return
    }
    if (result.state === 'arming' && result.version != null) await acknowledgeHandoff(link, computer.key, result.version)
  } catch (error) {
    if (connection !== link || useSession.getState().current !== computer.key) return
    await updateComputer(computer.key, (each) => ({ ...each, offlinePending: true })).catch(() => {})
    useSession.setState({ offlinePending: true })
    if (error instanceof RpcError && error.reason === 'mobile-offline-topic-taken') say(t('offlineTopicTaken'))
    else if (error instanceof RpcError && error.reason === 'mobile-offline-topic-invalid') say(t('offlinePushUrlInvalid'))
  }
}

// Persist the explicit handoff this phone was told, by the version that names it. A late answer or
// an older welcome can never take a confirmed ownership back, and an absent snapshot never
// overrides it at all. Returns nothing: the caller re-reads the state.
async function applyOfflineState(computerKey: string, snapshot: MobileOfflineAlerts): Promise<void> {
  const computer = useSession.getState().computers.find((each) => each.key === computerKey)
  if (!computer) return
  const persisted = computer.offlineVersion ?? -1
  const previous = computer.offlineRelay?.state ?? 'local'
  const version = snapshot.version
  if (version != null && version < persisted) return
  // What this version finally settled on. An ownership recorded while still pending was never
  // confirmed for its version, so a refusal at that same version may still take it back; a
  // confirmed ownership is terminal and survives any later same-version answer.
  const settled = version != null && version === persisted
    ? computer.offlineOutcome ?? (previous === 'owned' && computer.offlinePending !== true ? 'owned' : undefined)
    : undefined
  let state: 'local' | 'arming' | 'owned'
  if (version == null) {
    // A core from before the explicit handoff: a relay flag is the whole of it, and a missing one
    // must not take a confirmed ownership away.
    state = snapshot.relay ? 'owned' : previous
  } else if (settled != null) {
    // Same version, already settled: only an echo of that outcome applies. A late pending, arming
    // or the other terminal state cannot reverse it.
    state = snapshot.state === settled ? settled : previous
  } else {
    state = snapshot.state ?? (snapshot.relay ? 'owned' : version > persisted ? 'local' : previous)
    // At the same version an older stable ownership stays silent until a real refusal arrives. A
    // provisional ownership (still pending) was never confirmed for this version, so an explicit
    // local now is that refusal rather than an older answer taking something delivered away.
    if (version === persisted && previous === 'owned' && state !== 'owned' &&
      !(snapshot.state === 'local' && computer.offlinePending === true)) state = 'owned'
  }
  // Record the version's terminal outcome: a confirmed owned, or an explicit local that arrived
  // after this phone was already arming or owned. A local first seen at a fresh version is only
  // provisional (the bridge has not answered yet) and stays open for the arming that follows.
  const outcome = version == null ? computer.offlineOutcome
    : version > persisted
      ? snapshot.state === 'owned' && snapshot.pending !== true ? 'owned' : undefined
      : settled ?? (
        snapshot.state === 'owned' && snapshot.pending !== true && state === 'owned' ? 'owned'
          : snapshot.state === 'local' && previous !== 'local' ? 'local' : undefined)
  const offlineVersion = Math.max(persisted, version ?? persisted)
  const relay = state === 'local' ? null : { state, version: Math.max(0, offlineVersion) }
  const pending = Boolean(snapshot.pending)
  const changed = state !== previous || offlineVersion !== persisted ||
    Boolean(computer.offlinePending) !== pending || outcome !== computer.offlineOutcome
  if (changed) {
    await updateComputer(computerKey, (each) => ({ ...each, offlineRelay: relay, offlineVersion, offlinePending: pending, offlineOutcome: outcome })).catch(() => {})
  }
  if (useSession.getState().current !== computerKey) return
  useSession.setState({
    offlinePush: state === 'owned', offlineRelay: state, offlinePending: pending,
    ...(snapshot.available != null ? { offlineAvailable: snapshot.available } : {})
  })
  offline.relay(state !== 'local')
  scheduleOfflineCheck()
}

async function acknowledgeHandoff(link: MobileConnection, computerKey: string, version: number): Promise<void> {
  if (acknowledged?.computer === computerKey && acknowledged.version === version) return
  acknowledged = { computer: computerKey, version }
  try {
    const result = await link.call('mobile.ackOfflineAlerts', { version })
    if (connection !== link || useSession.getState().current !== computerKey) return
    await applyOfflineState(computerKey, result)
  } catch {
    // A core that predates the ack keeps its own answer; the next connect asks again.
    if (acknowledged?.version === version) acknowledged = null
  }
}

// The bridge confirmed it dropped this phone: the pairing the user asked to forget can go.
async function finishForget(computerKey: string): Promise<void> {
  const current = useSession.getState().current === computerKey
  if (pairing?.computer === computerKey) pairing.cancel()
  // Keep the old transport only long enough to unregister UnifiedPush on the computer.
  const link = current ? detachLink() : null
  const closed = link ? unregisterPush(link).finally(() => link.close()) : undefined
  void closed?.catch(() => {})
  try {
    clearConversationNotices(computerKey)
    computerNotices.clear(computerKey)
    if (current) {
      clearOfflineTimer()
      offline.reset()
      stopBackground()
      useSession.setState({
        current: null, status: 'idle', welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null,
        drafts: {}, deliveries: {}, offlinePush: false, offlineRelay: 'local', offlinePending: false, offlineAvailable: false
      })
    }
    const saved = updateComputers((computers) => computers.filter((each) => each.key !== computerKey))
    try {
      forgetPush(computerKey)
      dropCache(computerKey)
    } finally {
      await saved
    }
  } finally {
    await closed
  }
}

// The stored marker only says an outage was told of; it goes when that outage is over.
function clearStoredOfflineMarker(key: string): void {
  void updateComputers((computers) => computers.map((each) => each.key === key && each.offlineNotifiedAt != null ? { ...each, offlineNotifiedAt: null } : each)).catch(() => {})
}

function clearConversationNotices(computer?: string, conversation?: string): void {
  for (const [taskId, notices] of taskNotices) {
    const remaining = notices.filter(({ target }) => (computer && target.computer !== computer) || (conversation && target.conversation !== conversation))
    if (remaining.length) taskNotices.set(taskId, remaining)
    else taskNotices.delete(taskId)
  }
  if ((computer || routeTarget?.quota === undefined) && (!computer || routeTarget?.computer === computer) && (!conversation || routeTarget?.conversation === conversation)) routeTarget = null
  androidNotices.clear(computer, conversation)
}

function noticeEnabled(target: NotificationTarget): boolean {
  if (target.quota !== undefined) return quotaNotices.enabled()
  return (target.task !== undefined && target.pushed) || useSession.getState().settings.conversationAlerts
}

export function startNotificationRouting(): () => void {
  if (!androidNotices.available) return () => {}
  const readTap = async () => {
    const revocation = pushRevocation
    const target = await androidNotices.take().catch(() => null)
    const { computers } = useSession.getState()
    if (target && (!("pushed" in target) || !target.pushed || revocation === pushRevocation)
      && noticeEnabled(target) && !forgetting.has(target.computer)
      && samePairing(target, computers.find((computer) => computer.key === target.computer))) routeTarget = target
    void openNotification()
  }
  const tapped = androidNotices.listen(() => void readTap())
  const resumed = AppState.addEventListener('change', (state) => { if (state === 'active') void readTap() })
  const stateChanged = useSession.subscribe((state, before) => {
    if (state.locked !== before.locked || state.status !== before.status || state.current !== before.current) queueMicrotask(() => void openNotification())
  })
  void readTap()
  return () => { tapped?.remove(); resumed.remove(); stateChanged() }
}

async function openNotification(): Promise<void> {
  const target = routeTarget
  if (!target || resolvingTarget === target) return
  const paired = () => useSession.getState().computers.find((computer) => computer.key === target.computer)
  const eligible = () => {
    const state = useSession.getState()
    if (routeTarget !== target || !noticeEnabled(target) || !samePairing(target, paired())) return 'drop'
    if (!state.ready || state.locked || !foreground() || state.current !== target.computer || state.status !== 'online' || !connection) return 'wait'
    return 'ready'
  }
  const computer = paired()
  const state = useSession.getState()
  if (computer && samePairing(target, computer) && noticeEnabled(target) && state.ready && !state.locked && foreground() && state.current !== computer.key && !handshake) {
    void connectComputer(computer, false)
    return
  }
  const link = connection
  let found: Conversation | undefined
  let task: Task | undefined
  resolvingTarget = target
  try {
    const result = await routeNotification(target, eligible, async (destination) => {
      if (!link) return false
      if (destination.quota !== undefined) {
        const target = destination.quota
        if (target.startsWith('provider/')) {
          const providers = await link.call('modelProviders.list', {})
          if (connection === link) useSession.setState({ providers })
          return providers.some((provider) => 'provider/' + provider.id === target && provider.newApiThreshold != null)
        }
        const usage = await link.call('usage.list', { windowKinds: [...USAGE_WINDOW_KINDS] })
        if (connection === link) useSession.setState({ usage })
        return usage.some((row) => [row.agent, usageAccount(row)].join('/') === target && row.status !== 'signed-out' && row.windows.length > 0)
      }
      if (destination.task !== undefined) {
        const before = taskUpdates.get(destination.task)
        const list = await link.call('tasks.list', {})
        const current = taskUpdates.get(destination.task)
        if (!taskUpdates.isDeleted(destination.task)) {
          task = current !== before ? current : list.find((item) => item.id === destination.task)
        }
        return Boolean(task)
      }
      found = await link.call('conversations.get', { id: destination.conversation })
      return found.id === destination.conversation && found.archivedAt == null && !found.channel
    })
    if (routeTarget !== target || link !== connection || result === 'wait') return
    routeTarget = null
    if (result === 'ready' && target.quota !== undefined) {
      reset({ name: 'conversations' })
      push({ name: 'quota', target: target.quota })
    } else if (result === 'ready' && task) {
      const delivered = task
      useSession.setState((s) => ({ tasks: { ...s.tasks, [delivered.id]: delivered } }))
      reset({ name: 'tasks' })
      push({ name: 'task', id: delivered.id })
    } else if (result === 'ready' && found) {
      const conversation = found
      useSession.setState((s) => s.conversations[conversation.id] ? {} : { conversations: { ...s.conversations, [conversation.id]: conversation } })
      reset({ name: 'conversations' })
      push({ name: 'chat', id: conversation.id })
    }
  } catch (error) {
    if (routeTarget === target && link === connection) {
      routeTarget = null
      say(error instanceof RpcError && error.reason === 'conversation-not-found' ? t('noticeConversationGone') : failure(error))
    }
  } finally {
    if (resolvingTarget === target) resolvingTarget = null
    if (routeTarget && (routeTarget !== target || connection !== link)) void openNotification()
  }
}

export async function setLock(lock: boolean): Promise<void> {
  await updateSettings({ lock })
}

async function updateSettings(change: Partial<Settings>): Promise<void> {
  const settings = { ...useSession.getState().settings, ...change }
  useSession.setState({ settings })
  settingWrites = settingWrites.catch(() => {}).then(() => saveSettings(settings))
  await settingWrites
}

function clearRetry(): void {
  cancelRetry?.()
  cancelRetry = undefined
}

function foreground(): boolean {
  return AppState.currentState === 'active' || (Platform.OS !== 'android' && AppState.currentState == null && backgroundAt === null)
}

function mayConnect(): boolean {
  return foreground() || useSession.getState().backgroundState === 'running'
}

function stopBackground(backgroundState: State['backgroundState'] = 'stopped'): void {
  const running = service
  service = null
  running?.cancelStart()
  if (running) backgroundService.stop(running.owner)
  useSession.setState({ backgroundState })
}

export function startBackgroundConnection(): void {
  const state = useSession.getState()
  const computer = computerOf(state)
  if (!backgroundService.available || !state.settings.backgroundConnection || !computer || computer.paused || service || !foreground()) return
  const owner = ++serviceOwner
  const fail = () => {
    if (service?.owner !== owner) return
    stopBackground('failed')
    if (!foreground()) suspendLink()
  }
  const cancelStart = scheduleLink(fail, 8_000)
  service = { owner, computer: computer.key, cancelStart }
  useSession.setState({ backgroundState: 'starting' })
  void backgroundService.start(owner).then((requested) => { if (!requested) fail() }, fail)
}

export async function setBackgroundConnection(enabled: boolean): Promise<void> {
  const saved = updateSettings({ backgroundConnection: enabled })
  if (enabled) startBackgroundConnection()
  else {
    stopBackground()
    clearRetry()
    if (!foreground()) suspendLink()
    else if (!connection) {
      const computer = computerOf()
      if (computer && useSession.getState().status === 'offline') retryLater(computer.key)
    } else if (!probing) clearProbe()
  }
  await saved.catch(() => say(t('settingsSaveFailed')))
}

function clearProbe(): void {
  cancelProbe?.()
  cancelProbe = undefined
}

function probe(link: MobileConnection): void {
  if (probing === link) return
  clearProbe()
  probing = link
  cancelProbe = scheduleLink(() => { if (connection === link) link.close() }, 10_000)
  // This existing read-only RPC checks the authenticated route end to end.
  void link.call('system.environment', {}).then(() => true, (error: unknown) => error instanceof RpcError).then((answered) => {
    if (connection !== link) return
    probing = null
    clearProbe()
    if (answered) {
      touchOnline(link)
      scheduleProbe(link)
    } else link.close()
  })
}

// A successful authentication or probe: the freshest "last online" for the notice's text.
let lastOnlineWrite = 0
function touchOnline(link: MobileConnection): void {
  if (connection !== link) return
  const now = Date.now()
  if (now - lastOnlineWrite < 60_000) return
  lastOnlineWrite = now
  const computer = computerOf()
  if (!computer) return
  void updateComputers((computers) => computers.map((each) => each.key === computer.key ? { ...each, lastOnlineAt: now } : each)).catch(() => {})
}

function scheduleProbe(link: MobileConnection): void {
  if (useSession.getState().backgroundState === 'running') {
    cancelProbe = scheduleLink(() => { if (connection === link) probe(link) }, 60_000)
  }
}

function resumeLink(): void {
  if (!mayConnect() || handshake) return
  const state = useSession.getState()
  const computer = computerOf(state)
  if (!computer || computer.paused) return
  if (connection && Platform.OS === 'android') probe(connection)
  else if (state.status === 'offline' || state.status === 'idle') void connectComputer(computer, false)
}

function retryLater(computerKey: string): void {
  clearRetry()
  if (!mayConnect()) return
  const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!
  attempt += 1
  const owner = generation
  cancelRetry = scheduleLink(() => {
    const computer = computerOf()
    if (owner === generation && computer?.key === computerKey && !computer.paused && mayConnect()) void connectComputer(computer, false)
  }, delay)
}

function detachLink(): MobileConnection | null {
  generation += 1
  clearRetry()
  clearProbe()
  probing = null
  handshake?.abort()
  handshake = null
  const open = connection
  connection = null
  taskNotices.clear()
  return open
}

function closeLink(): void {
  detachLink()?.close()
}

function suspendLink(): void {
  clearRetry()
  // The app left the foreground without a background connection: nothing is owed for that.
  clearOfflineTimer()
  offline.suspend()
  if (!connection && !handshake) return
  closeLink()
  useSession.setState({ status: 'offline' })
}

export async function disconnect(): Promise<void> {
  pairing?.cancel()
  const computer = computerOf()
  if (computer) {
    clearConversationNotices(computer.key)
    computerNotices.clear(computer.key)
  }
  clearOfflineTimer()
  offline.reset()
  closeLink()
  stopBackground()
  if (!computer || computer.paused === 'revoked') return
  useSession.setState({ status: 'disconnected', welcome: null, usage: null, offlinePush: false, offlineRelay: 'local', offlinePending: false })
  await updateComputers((computers) => computers.map((each) => each.key === computer.key ? { ...each, paused: 'disconnected', offlineNotifiedAt: null } : each))
    .catch(() => say(t('settingsSaveFailed')))
}

async function showCached(computerKey: string, owner: number): Promise<void> {
  const cached = await readCache(computerKey, {
    conversation: (raw) => Conversation.safeParse(raw).data ?? null,
    item: (raw) => ChatItem.safeParse(raw).data ?? null
  })
  if (generation !== owner || useSession.getState().current !== computerKey) return
  useSession.setState({
    conversations: Object.fromEntries(cached.conversations.map((conversation) => [conversation.id, conversation])),
    chats: Object.fromEntries(Object.entries(cached.chats).map(([id, items]) => [id, { items, before: null, truncated: true }]))
  })
}

export async function connect(computerKey: string): Promise<void> {
  const computer = useSession.getState().computers.find((each) => each.key === computerKey)
  if (!computer || computer.paused === 'revoked' || forgetting.has(computerKey)) return
  pairing?.cancel()
  if (routeTarget?.computer !== computerKey) routeTarget = null
  if (computer.paused) {
    void updateComputers((computers) => computers.map((each) => each.key === computerKey ? { ...each, paused: undefined } : each))
      .catch(() => say(t('settingsSaveFailed')))
  }
  await connectComputer({ ...computer, paused: undefined }, true)
}

async function connectComputer(computer: Computer, explicit: boolean): Promise<void> {
  const staticKey = key
  if (!staticKey || !mayConnect() || forgetting.has(computer.key)) return
  const computerKey = computer.key
  const switching = useSession.getState().current !== computerKey
  const previous = useSession.getState().current
  if (switching && previous) {
    clearConversationNotices(previous)
    computerNotices.clear(previous)
  }
  if (switching) {
    clearOfflineTimer()
    offline.reset()
    // The marker belongs to this computer, not the one just left: a notice it already showed is
    // not shown again, and its relay ownership comes only from this computer's own handshake.
    if (computer.offlineNotifiedAt != null) offline.restore(true, computer.lastOnlineAt ?? null)
  }
  closeLink()
  const owner = generation
  const abort = new AbortController()
  handshake = abort
  if (switching || explicit) attempt = 0
  if (switching) stopBackground()
  useSession.setState({ current: computerKey, status: 'connecting', ...(switching ? { welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {}, deliveries: {}, offlinePush: false, offlineRelay: 'local', offlinePending: false, offlineAvailable: false } : {}) })
  if (switching || explicit) startBackgroundConnection()
  if (switching) {
    watched.clear()
    opened.length = 0
  }
  // The persisted handoff applies while the handshake runs too, so a cold start during the same
  // outage neither shows a local notice nor loses the relay's ownership.
  applyOfflineSettings()
  restoreOfflineMarker(computer)
  try {
    if (switching) await showCached(computerKey, owner)
    if (generation !== owner) return
    const link = await connectMobile({ urls: urls(computer), mode: 'connect', staticKey, computerKey: base64Url.decode(computerKey), hello: hello(), unsupportedItemText: t('unsupported'), signal: abort.signal, schedule: scheduleLink })
    if (generation !== owner) {
      link.close()
      return
    }
    handshake = null
    await connected(link, computer)
  } catch (error) {
    if (generation !== owner) return
    handshake = null
    if (error instanceof MobileConnectError && error.reason === 'rejected') {
      revoked(computerKey)
      return
    }
    useSession.setState({ status: 'offline' })
    markUnreachable()
    retryLater(computerKey)
  }
}

function revoked(computerKey: string): void {
  clearConversationNotices(computerKey)
  computerNotices.clear(computerKey)
  clearOfflineTimer()
  offline.reset()
  closeLink()
  stopBackground()
  dropCache(computerKey)
  forgetPush(computerKey)
  useSession.setState({ status: 'revoked', welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {}, deliveries: {}, offlinePush: false, offlineRelay: 'local', offlinePending: false, offlineAvailable: false })
  void updateComputers((computers) => computers.map((each) => each.key === computerKey ? { ...each, paused: 'revoked', offlineNotifiedAt: null, offlineRelay: null, offlineOutcome: undefined } : each)).catch(() => {})
}

async function connected(link: MobileConnection, computer: Computer): Promise<void> {
  connection = link
  const updates = new LiveListUpdates<Conversation>()
  const tasks = new LiveListUpdates<Task>()
  conversationUpdates = updates
  taskUpdates = tasks
  attempt = 0
  const { welcome } = link
  // Back in touch: any outage notice this phone showed is replaced by its recovery (if asked), and
  // the explicit handoff this pairing persisted is re-applied before anything judges an outage.
  computerNotices.clear(computer.key)
  const preference = offlinePreference(computerOf())
  offline.configure(preference.alerts, preference.recovery)
  offline.relay(computerOf()?.offlineRelay != null)
  acknowledged = null
  // The welcome is one snapshot among several; a stale one must not undo a confirmed ownership,
  // and an absent one leaves the persisted state alone. The notification and each answer carry the
  // same version, so whichever arrives first wins.
  // A welcome only confirms a handoff the bridge installed. Its relay=false is the gateway's view
  // of an earlier answer, not proof that this phone was dropped: a commit may already be installed
  // while its confirmation is missing. Only the explicit offlineAlerts answer or notification (which
  // carries `state`) may take the phone back to its own notice.
  if (welcome.offlineState?.relay) {
    await applyOfflineState(computer.key, {
      enabled: preference.alerts, recovery: preference.recovery, relay: true,
      version: welcome.offlineState.version, available: welcome.offlineState.available
    })
  } else if (welcome.offlinePush) {
    await applyOfflineState(computer.key, {
      enabled: preference.alerts, recovery: welcome.offlinePush.recovery, relay: true,
      state: 'owned', version: welcome.offlinePush.version
    })
  }
  if (connection !== link || useSession.getState().current !== computer.key) return
  const wasReported = offline.connectedAt(Date.now())
  clearOfflineTimer()
  // Back in touch: the outage that was told of is over, whether or not a recovery is shown.
  if (wasReported) clearStoredOfflineMarker(computer.key)
  // This moment is a successful authentication, the freshest "last online" there is.
  void updateComputers((computers) => computers.map((each) => each.key === computer.key ? { ...each, lastOnlineAt: Date.now() } : each)).catch(() => {})
  link.on('mobile.offlineAlerts', (alerts) => {
    if (connection !== link) return
    void applyOfflineState(computer.key, alerts).then(() => {
      if (connection !== link || useSession.getState().current !== computer.key) return
      // Arming is the phone's promise to stop its own notice and acknowledge; only its own ack lets
      // core commit the destination.
      if (alerts.state === 'arming' && alerts.version != null) void acknowledgeHandoff(link, computer.key, alerts.version)
    })
  })
  const hosts = [...new Set([...(welcome.hosts ?? []), ...computer.hosts])].slice(0, 16)
  // A computer that says which bridges it has is believed: one it left would only fail.
  const bridges = welcome.bridges ?? computer.bridges
  void updateComputers((computers) => computers.map((each) => each.key === computer.key
    ? { ...each, name: welcome.computer, deviceId: welcome.deviceId, access: welcome.access, hosts, bridges, lastOnlineAt: Date.now() }
    : each)).catch(() => {})
  link.on('conversations.workFailed', (notice) => {
    const target = { computer: computer.key, pairedAt: computer.pairedAt, conversation: notice.conversationId }
    if (connection !== link || !mayShowNotice(target.conversation) || !samePairing(target, computerOf() ?? undefined)) return
    androidNotices.showFailure(target, notice)
  })
  link.on('conversations.changed', ({ conversation, ordinaryTask }) => {
    if (connection !== link) return
    const before = updates.changed(conversation)
    alertLocally(link, computer, tasks, before, conversation, updates.hasSnapshot, ordinaryTask)
    useSession.setState((state) => ({ conversations: { ...state.conversations, [conversation.id]: conversation } }))
    saveCacheSoon()
  })
  link.on('conversations.deleted', ({ id }) => {
    if (connection !== link) return
    updates.deleted(id)
    clearConversationNotices(computer.key, id)
    useSession.setState((state) => {
      const { [id]: _gone, ...conversations } = state.conversations
      const { [id]: _chat, ...chats } = state.chats
      const { [id]: _deliveries, ...deliveries } = state.deliveries
      return { conversations, chats, deliveries }
    })
    saveCacheSoon()
  })
  link.on('conversations.chatItems', ({ conversationId, items, replaceStage }) => {
    if (connection !== link) return
    useSession.setState((state) => {
      const chat = state.chats[conversationId]
      if (!chat) return {}
      const next = replaceStage ? replaceChatStage(chat.items, replaceStage, items) ?? chat.items : mergeChatItems(chat.items, items)
      return { chats: { ...state.chats, [conversationId]: { ...chat, items: next } }, deliveries: { ...state.deliveries, [conversationId]: reconcileDeliveries(state.deliveries[conversationId] ?? [], next) } }
    })
    saveCacheSoon()
  })
  link.on('conversations.chatDelta', ({ conversationId, stageId, itemId, append }) => {
    if (connection !== link) return
    useSession.setState((state) => {
      const chat = state.chats[conversationId]
      return chat ? { chats: { ...state.chats, [conversationId]: { ...chat, items: appendChatText(chat.items, stageId, itemId, append) } } } : {}
    })
  })
  if (welcome.features.includes('quota-alerts')) link.on('quota.alert', (alert) => {
    if (connection === link && quotaNotices.enabled() && samePairing({ computer: computer.key, pairedAt: computer.pairedAt }, computerOf() ?? undefined)) quotaNotices.show(computer, alert)
  })
  link.on('usage.changed', ({ usage }) => {
    if (connection !== link) return
    useSession.setState((state) => ({
      usage: [...(state.usage ?? []).filter((each) => each.agent !== usage.agent || each.account !== usage.account), usage]
    }))
  })
  link.on('modelProviders.changed', ({ providers }) => {
    if (connection === link) useSession.setState({ providers })
  })
  link.on('tasks.reviewReady', (notice) => {
    if (connection !== link || !useSession.getState().settings.conversationAlerts) return
    const target = { computer: computer.key, pairedAt: computer.pairedAt, task: notice.taskId, pushed: false }
    if (samePairing(target, computerOf() ?? undefined)) androidNotices.showTaskReview(target, notice.id)
  })
  link.on('tasks.changed', ({ task }) => {
    if (connection !== link) return
    tasks.changed(task)
    useSession.setState((state) => ({ tasks: { ...state.tasks, [task.id]: task } }))
    // A pending task can be reassigned. Its new owner cannot prove who owned an earlier turn.
    showTaskNotices(task, task.status !== 'pending')
  })
  link.on('tasks.deleted', ({ id }) => {
    if (connection !== link) return
    tasks.deleted(id)
    taskNotices.delete(id)
    useSession.setState((state) => {
      const { [id]: _gone, ...tasks } = state.tasks
      return { tasks }
    })
  })
  void link.closed.then((reason) => {
    if (connection !== link) return
    connection = null
    taskNotices.clear()
    probing = null
    clearProbe()
    if (reason === 'revoked') {
      revoked(computer.key)
      return
    }
    useSession.setState({ status: 'offline' })
    // `lastOnlineAt` stays at the last authentication or probe that succeeded, not this moment.
    markUnreachable()
    retryLater(computer.key)
  })
  useSession.setState({ status: 'online', welcome })
  link.startReceiving()
  if (welcome.features.includes('mobile-offline-alerts')) void syncOfflineAlerts()
  scheduleProbe(link)
  void syncPush(link, computer, true, () => connection === link).catch(() => {})
  await refresh()
}

function mayShowNotice(id: string): boolean {
  return useSession.getState().settings.conversationAlerts && conversationOnScreen() !== id
}

function showTaskNotices(task: Task, canConfirmEarlierTurn = true): void {
  const notices = taskNotices.get(task.id)
  taskNotices.delete(task.id)
  if (!canConfirmEarlierTurn || task.squadId || !notices) return
  for (const { target, alert, title } of notices) {
    if (mayShowNotice(target.conversation) && samePairing(target, computerOf() ?? undefined)) androidNotices.show(target, alert, title)
  }
}

function alertLocally(
  link: MobileConnection, computer: Computer, tasks: LiveListUpdates<Task>, before: Conversation | undefined,
  conversation: Conversation, hasSnapshot: boolean, ordinaryTask: boolean | undefined
): void {
  if (!mayShowNotice(conversation.id)) return
  const alert = conversationAlert(before, conversation, (taskId) => ordinaryTask === false || (ordinaryTask === undefined && Boolean(tasks.get(taskId)?.squadId)))
  if (!alert) return
  const completion = alert === 'finished' || alert === 'finishedAsking'
  if (!hasSnapshot && (!completion || conversation.lastTurn?.state !== 'completed')) return
  if (pushOwnsAlert(link, computer.key)) return
  const target = { computer: computer.key, pairedAt: computer.pairedAt, conversation: conversation.id }
  const taskId = conversation.taskId
  if (ordinaryTask === undefined && taskId && !tasks.get(taskId) && !conversationWaiting(conversation) && !conversationAsking(conversation)) {
    if (completion && !tasks.isDeleted(taskId)) {
      const notice = { target, alert, title: conversation.title }
      const pending = taskNotices.get(taskId)
      if (pending) pending.push(notice)
      else taskNotices.set(taskId, [notice])
    }
    return
  }
  androidNotices.show(target, alert, conversation.title)
}

// The distributor answered for a computer: tell it, if it is the one connected.
onPushChanged((computerKey) => {
  const link = connection
  const computer = computerOf()
  if (link && computer?.key === computerKey) void syncPush(link, computer, false, () => connection === link).catch(() => {})
})

// Pushes turned on in settings: register with the computer connected now; others on connecting.
export async function pushTurnedOn(): Promise<void> {
  const computer = computerOf()
  const link = connection
  if (link && computer) await syncPush(link, computer, true, () => connection === link)
}

export async function pushTurnedOff(): Promise<void> {
  pushRevocation++
  if (routeTarget && 'pushed' in routeTarget && routeTarget.pushed) routeTarget = null
  await stopPush(connection)
}

// Everything again, from scratch: the list, the tasks, and each chat being looked at.
export async function refresh(): Promise<void> {
  const link = connection
  if (!link) return
  const id = ++refreshId
  const merge = conversationUpdates.snapshot()
  try {
    if (useSession.getState().welcome?.features.includes('provider-selection-v2')) {
      const providers = await link.call('modelProviders.list', {})
      if (connection === link) useSession.setState({ providers })
    }
    // Delegated members too: one waiting on the user is answered here, as on the computer.
    const list = await link.call('conversations.list', { includeTasks: true, includeDelegates: true })
    if (connection !== link || id !== refreshId) return
    useSession.setState({ conversations: merge(list) })
    const mergeTasks = taskUpdates.snapshot()
    const tasks = await link.call('tasks.list', {})
    if (connection !== link || id !== refreshId) return
    const byId = mergeTasks(tasks)
    useSession.setState({ tasks: byId })
    for (const task of Object.values(byId)) showTaskNotices(task)
    await Promise.all([...watched].map((id) => loadChat(id)))
    saveCacheSoon()
  } catch (error) {
    if (connection === link) say(failure(error))
  }
  await loadUsage(link)
}

// Apart from the rest: a computer that does not let phones read it still works without.
async function loadUsage(link: MobileConnection): Promise<void> {
  try {
    const usage = await link.call('usage.list', { windowKinds: [...USAGE_WINDOW_KINDS] })
    if (connection === link) useSession.setState({ usage })
  } catch {}
}

async function loadChat(id: string): Promise<void> {
  const link = connection
  if (!link) return
  const page = await link.call('conversations.watchChat', { id, limit: PAGE_LIMIT })
  if (connection !== link) return
  useSession.setState((state) => ({ chats: { ...state.chats, [id]: { items: page.items, before: page.before, truncated: page.truncated ?? false } }, deliveries: { ...state.deliveries, [id]: reconcileDeliveries(state.deliveries[id] ?? [], page.items) } }))
}

// Subscribe before the snapshot so a running member cannot revert to queued when the list arrives.
export function watchAgentCalls(id: string, receive: (calls: AgentCall[]) => void, failed: (message: string) => void): () => void {
  const link = connection
  if (!link) return () => {}
  if (!link.welcome.features.includes('mobile-agent-calls')) {
    failed(t('delegationsUnavailable'))
    return () => {}
  }
  let active = true
  const updates = new LiveListUpdates<AgentCall>()
  const merge = updates.snapshot()
  let latest: AgentCall[] = []
  const off = link.on('agentCalls.changed', ({ call }) => {
    if (!active || connection !== link || call.parentId !== id) return
    updates.changed(call)
    // Before the snapshot the list would hold only the members that changed.
    if (!updates.hasSnapshot) return
    latest = [...latest.filter((entry) => entry.id !== call.id), call]
    receive(latest)
  })
  void link.call('agentCalls.list', { id }).then((calls) => {
    if (active && connection === link) {
      latest = Object.values(merge(calls))
      receive(latest)
    }
  }).catch((error: unknown) => {
    if (active && connection === link) failed(failure(error))
  })
  return () => { active = false; off() }
}

export async function openAgentCall(delegation: AgentCall): Promise<void> {
  const route = useNavigation.getState().stack.at(-1)
  const child = await call('conversations.get', { id: delegation.conversationId })
  if (!child || useNavigation.getState().stack.at(-1) !== route) return
  useSession.setState((state) => ({ conversations: { ...state.conversations, [child.id]: child } }))
  push({ name: 'chat', id: child.id })
}

export async function watch(id: string): Promise<void> {
  watched.add(id)
  const at = opened.indexOf(id)
  if (at >= 0) opened.splice(at, 1)
  opened.push(id)
  try {
    await loadChat(id)
    saveCacheSoon()
  } catch (error) {
    say(failure(error))
  }
}

export function unwatch(id: string): void {
  watched.delete(id)
  void connection?.call('conversations.unwatchChat', { id }).catch(() => {})
}

export async function loadOlder(id: string): Promise<void> {
  const link = connection
  const chat = useSession.getState().chats[id]
  if (!link || !chat?.before) return
  try {
    const page = await link.call('conversations.chatItems', { id, before: chat.before, limit: PAGE_LIMIT })
    if (connection !== link) return
    useSession.setState((state) => {
      const current = state.chats[id]
      if (!current) return {}
      return {
        chats: { ...state.chats, [id]: { items: prependChatItems(current.items, page.items), before: page.before, truncated: page.truncated ?? false } },
        deliveries: { ...state.deliveries, [id]: reconcileDeliveries(state.deliveries[id] ?? [], page.items) }
      }
    })
  } catch (error) {
    say(failure(error))
  }
}

function saveCacheSoon(): void {
  if (cacheTimer) clearTimeout(cacheTimer)
  cacheTimer = setTimeout(() => {
    const state = useSession.getState()
    if (!state.current || state.status === 'revoked') return
    const chats = Object.fromEntries(Object.entries(state.chats).map(([id, chat]) => [id, chat.items]))
    void writeCache(state.current, Object.values(state.conversations), chats, opened).catch(() => {})
  }, 1_000)
}

type ComposerMethod = 'mobile.draftCompletions' | 'conversations.searchFiles' | 'agentCalls.targets' | 'squadCalls.targets' | 'chatCommands.list'

// Lookups are optional while typing; a disconnected phone can keep editing its draft.
export async function composerLookup<M extends ComposerMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M> | null> {
  const link = connection
  if (!link || link.welcome.access !== 'operate') return null
  const feature = method === 'mobile.draftCompletions' ? 'mobile-draft-completions' : 'mobile-mentions'
  if (!link.welcome.features.includes(feature)) return null
  try {
    const result = await link.call(method, params)
    return connection === link ? result : null
  } catch (error) {
    console.info('[antumi] composer lookup failed', method, failure(error))
    return null
  }
}

async function call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M> | null> {
  const link = connection
  if (!link) {
    say(t('offline'))
    return null
  }
  try {
    const result = await link.call(method, params)
    if (connection === link) touchOnline(link)
    return connection === link ? result : null
  } catch (error) {
    if (connection === link) say(failure(error))
    return null
  }
}

// A function of the current draft, so an upload finishing after the chat was left still lands.
export function setDraft(id: string, change: (draft: Draft) => Draft): void {
  useSession.setState((state) => {
    const next = change(state.drafts[id] ?? EMPTY_DRAFT)
    const drafts = { ...state.drafts }
    if (next.text || next.images.length > 0) drafts[id] = next
    else delete drafts[id]
    return { drafts }
  })
}

export function setDraftText(id: string, text: string): void {
  setDraft(id, (draft) => ({
    ...draft, text, ...(draft.references ? { references: shiftChatReferences(draft.text, text, draft.references) } : {})
  }))
}

// While a turn runs, the message waits its turn (queue); otherwise the agent must be idle.
export async function send(id: string, text: string, images: readonly string[] = [], queue = false): Promise<boolean> {
  if (images.length > MAX_CHAT_IMAGES) { say(t('draftImagesFull', { count: MAX_CHAT_IMAGES })); return false }
  return (await call('conversations.send', { id, text, ref: randomUUID(), ...(images.length ? { images: [...images] } : {}), ...(queue ? { queue: true } : {}) })) !== null
}

// Keep requests ordered, including starting a stopped conversation, without holding the input.
const outgoing = new Map<string, Promise<void>>()
export function submitDraft(id: string, expandedText?: string): void {
  const draft = useSession.getState().drafts[id] ?? EMPTY_DRAFT
  if (!draft.text.trim() && !draft.images.length) return
  if (draft.images.length > MAX_CHAT_IMAGES) { say(t('draftImagesFull', { count: MAX_CHAT_IMAGES })); return }
  if (viewsOnly()) { say(t('viewOnly')); return }
  const origin = useSession.getState().current
  const text = expandedText ?? draft.text.trim()
  const references = expandedText === undefined ? chatReferencesIn(draft.text, text, draft.references) : shiftChatReferences(draft.text, text, draft.references ?? [])
  const message: ChatDelivery = { ref: randomUUID(), text, images: [...draft.images], ...(references.length ? { references } : {}), at: Date.now(), phase: 'sending', error: null }
  const link = connection
  useSession.setState((state) => ({ deliveries: { ...state.deliveries, [id]: [...(state.deliveries[id] ?? []), message] } }))
  setDraft(id, () => EMPTY_DRAFT)
  const update = (phase: ChatDelivery['phase'], error: string | null, uncertain = false) => {
    useSession.setState((state) => ({ deliveries: { ...state.deliveries, [id]: reconcileDeliveries((state.deliveries[id] ?? []).map((each) => each.ref === message.ref ? { ...each, phase, error, uncertain } : each), state.chats[id]?.items ?? []) } }))
  }
  const delivery = (outgoing.get(id) ?? Promise.resolve()).then(async () => {
    let submitting = false
    try {
      if (!link || connection !== link) throw new Error(t('offline'))
      if (link.welcome.access !== 'operate') throw new Error(t('viewOnly'))
      const { conversations, tasks } = useSession.getState()
      const conversation = conversations[id]
      const task = conversation?.taskId ? tasks[conversation.taskId] : undefined
      const stopped = conversation && (!conversation.sessionId || conversation.chat === null)
      if (conversation?.taskId && (stopped || conversation.planOnly || (task && task.status !== 'running'))) {
        if (!link.welcome.features.includes('mobile-task-chat-resume')) throw new Error(t('taskChatUpgrade'))
        const resumed = await link.call('tasks.resumeChat', { id: conversation.taskId })
        if (connection !== link) throw new Error(t('offline'))
        if (resumed.conversationId !== id) throw new Error(t('taskChatOpenFromTask'))
        useSession.setState((state) => ({ tasks: { ...state.tasks, [resumed.id]: resumed } }))
      } else if (stopped) {
        const resumed = await link.call('conversations.continue', { id })
        if (connection !== link) throw new Error(t('offline'))
        useSession.setState((state) => ({ conversations: { ...state.conversations, [id]: resumed } }))
      }
      if (connection !== link) throw new Error(t('offline'))
      submitting = true
      await link.call('conversations.send', {
        id, ref: message.ref, text: message.text, images: message.images.map((image) => image.id), queue: true,
        ...(message.references?.length && link.welcome.features.includes('chat-references') ? { references: message.references } : {})
      })
      if (useSession.getState().current === origin) update('sent', null)
    } catch (error) {
      if (useSession.getState().current !== origin) return
      const uncertain = submitting && (!(error instanceof RpcError) || error.code === RPC_ERROR.internal || error.reason === 'delivery-uncertain')
      update('failed', failure(error), uncertain)
      if (link && !uncertain) {
        say(failure(error))
        restoreDelivery(id, message.ref)
      }
    }
  }).finally(() => { if (outgoing.get(id) === delivery) outgoing.delete(id) })
  outgoing.set(id, delivery)
}

export function restoreDelivery(id: string, ref: string): void {
  const { drafts, deliveries } = useSession.getState()
  const pending = deliveries[id] ?? []
  const message = pending.find((each) => each.ref === ref && each.phase === 'failed' && !each.uncertain)
  if (!message) return
  const draft = drafts[id] ?? EMPTY_DRAFT
  const images = [...new Map([...draft.images, ...message.images].map((image) => [image.id, image])).values()]
  if (images.length > MAX_CHAT_IMAGES) { say(t('restoreImagesFull')); return }
  const prefix = draft.text && message.text ? draft.text + '\n' : draft.text
  const references = [...(draft.references ?? []), ...(message.references ?? []).map((reference) => ({
    ...reference, start: reference.start + prefix.length, end: reference.end + prefix.length
  }))]
  useSession.setState({
    drafts: { ...drafts, [id]: { text: prefix + message.text, images, ...(references.length ? { references } : {}) } },
    deliveries: { ...deliveries, [id]: pending.filter((each) => each.ref !== ref) }
  })
}

export async function synchronizeDelivery(id: string, ref: string): Promise<void> {
  const link = connection
  if (!link) { say(t('offline')); return }
  try {
    await loadChat(id)
    while (connection === link) {
      const { chats, deliveries } = useSession.getState()
      const delivery = deliveries[id]?.find((entry) => entry.ref === ref)
      if (!delivery) return
      const item = chats[id]?.items.find((entry) => entry.kind === 'user' && entry.id === `u:${ref}`)
      if (item?.kind === 'user' && item.delivery === 'undelivered') {
        useSession.setState((state) => ({ deliveries: { ...state.deliveries, [id]: (state.deliveries[id] ?? []).map((entry) => entry.ref === ref ? { ...entry, uncertain: false, error: null } : entry) } }))
        return
      }
      const before = chats[id]?.before
      if (item || !before) return
      await loadOlder(id)
      if (useSession.getState().chats[id]?.before === before) return
    }
  } catch (error) {
    if (connection === link) say(failure(error))
  }
}

export async function cancelQueued(id: string, ref: string): Promise<void> {
  await call('conversations.cancelQueued', { id, ref })
}

export async function releaseQueued(id: string, ref: string): Promise<void> {
  await call('conversations.sendQueued', { id, ref })
}

export async function respond(id: string, requestId: string, decision: ChatDecision, extra: { choice?: string; mode?: ChatPermissionMode; answers?: Record<string, string[]> } = {}): Promise<boolean> {
  const done = await call('conversations.respond', { id, requestId, decision, ...extra })
  // Answered elsewhere meanwhile: the chat as it stands now.
  if (done === null && watched.has(id)) void loadChat(id).catch(() => {})
  return done !== null
}

// A turn the connection to its agent dropped, sent again; core stops it first where it still runs.
export async function retryTurn(id: string, stageId: string, itemId: string, syncOnly = false): Promise<void> {
  if (connection) {
    if (useSession.getState().conversations[id]?.taskId && !connection.welcome.features.includes('task-turn-retry')) {
      say(t('taskChatRetryUpgrade'))
      return
    }
    if (syncOnly && !connection.welcome.features.includes('chat-turn-retry-receipt')) {
      say(t('incompatibleResponse'))
      return
    }
  }
  await call('conversations.retryTurn', { id, stageId, itemId, ...(syncOnly ? { syncOnly } : {}) })
}

export async function interrupt(id: string): Promise<void> {
  await call('conversations.interrupt', { id })
}

export async function archiveConversation(id: string): Promise<boolean> {
  return (await call('conversations.setArchived', { id, archived: true })) !== null
}

export async function deleteConversation(id: string): Promise<boolean> {
  return (await call('conversations.delete', { id })) !== null
}

export async function continueChat(id: string): Promise<void> {
  await call('conversations.continue', { id })
}

export async function switchProvider(id: string, modelProvider: string | null): Promise<void> {
  const changed = await call('conversations.setModelProvider', { id, modelProvider })
  if (changed) useSession.setState((state) => ({ conversations: { ...state.conversations, [id]: changed } }))
}

export async function rememberProvider(agent: AgentKind, modelProvider: string | null): Promise<void> {
  const state = useSession.getState()
  const computer = state.current ?? ''
  const defaults = state.settings.defaultProviders ?? {}
  const settings = { ...state.settings, defaultProviders: { ...defaults, [computer]: { ...defaults[computer], [agent]: modelProvider } } }
  useSession.setState({ settings })
  await saveSettings(settings)
}

export async function setOption(id: string, option: ChatOption, value: string): Promise<void> {
  await call('conversations.setOption', { id, option, value })
}

export async function projectFolders(path?: string) {
  if (!connection) throw new Error(t('offline'))
  return connection.call('mobile.projectFolders', { path })
}

export async function recentProjects(): Promise<string[]> {
  return (await call('projects.recent', {})) ?? []
}

function keepTask(task: Task): void {
  useSession.setState((state) => ({ tasks: { ...state.tasks, [task.id]: task } }))
}

// A task in recent projects, the first its primary, for the computer's agent to plan or carry out once started.
export async function createTask(options: { title: string; details: string; repos: readonly string[]; agent: AgentKind; modelProvider?: string | null; model?: string; effort?: string }): Promise<Task | null> {
  const task = await call('tasks.create', { title: options.title, ...(options.details ? { details: options.details } : {}), repos: [...options.repos], agent: options.agent, launch: { modelProvider: options.modelProvider ?? null, model: options.model ?? null, effort: options.effort ?? null } })
  if (task) keepTask(task)
  return task
}

// allowBypass as from the computer: a task kept in that mode was set so there.
export async function startTask(task: Task, mode: ChatPermissionMode): Promise<Task | null> {
  const started = await call('tasks.start', { id: task.id, allowBypass: true, permissionMode: mode })
  if (started) keepTask(started)
  return started
}

export async function finishTask(id: string): Promise<boolean> {
  const task = await call('tasks.move', { id, status: 'done' })
  if (task) keepTask(task)
  return task !== null
}

export async function cancelTask(id: string): Promise<boolean> {
  const task = await call('tasks.cancel', { id })
  if (task) keepTask(task)
  return task !== null
}

// Whether a project is a git repo, which a worktree needs. Null when the computer cannot say, as one
// from before phones could ask; the choice then stays offered.
export async function isGitProject(path: string): Promise<boolean | null> {
  try {
    return (await connection?.call('projects.branches', { path }))?.git ?? null
  } catch {
    return null
  }
}

export async function readyAgents(): Promise<AgentKind[] | null> {
  const environment = await call('system.environment', {})
  if (!environment) return null
  return AGENT_KINDS.filter((agent) => {
    const readiness = agentReadiness(agent, environment, [], useSession.getState().providers)
    return ['ready', 'unknown-auth', 'authorize-on-use'].includes(readiness.state)
  })
}

// The way the desktop opens one: made without starting, started, then the first message.
// The models an agent offers a new chat; null when the computer cannot say, and the start then
// takes the agent's own.
// With a provider, the models it serves the agent; one that does not serve it leaves the agent on
// its own account, as core routes a handoff.
export async function agentCatalog(agent: AgentKind, modelProvider?: string | null): Promise<ChatCatalog | null> {
  return requestModelCatalog((params) => connection?.call('conversations.chatCatalog', params) ?? Promise.resolve(null), agent, modelProvider)
}

// Whether the computer takes a handoff from a phone.
export function canHandOff(): boolean {
  return canOperate() && (useSession.getState().welcome?.features.includes('mobile-handoff') ?? false)
}

// The chat goes on with another agent, which is handed what was said and the note. A running turn
// is stopped for it only with stopRunning; allowBypass as from the computer. A model or effort left
// out goes back to the agent's default, as shown, not to what it last ran here.
export async function handOff(id: string, options: {
  agent: AgentKind; note: string; stopRunning: boolean; permissionMode: ChatPermissionMode; model?: string; effort?: string; modelProvider?: string | null
}): Promise<boolean> {
  const done = await call('conversations.handoff', {
    id, agent: options.agent, note: options.note, stopRunning: options.stopRunning, allowBypass: true,
    permissionMode: options.permissionMode, model: options.model ?? null, effort: options.effort ?? null, ...(options.modelProvider !== undefined ? { modelProvider: options.modelProvider } : {})
  })
  if (done) useSession.setState((state) => ({ conversations: { ...state.conversations, [done.id]: done } }))
  return done !== null
}

// A model or effort left out is the agent's own default. allowBypass as from the computer, which
// still refuses bypass where its settings have it off.
export async function startConversation(options: {
  agent: Conversation['agent']; projectPaths: readonly string[]; worktree: boolean; text: string; images: readonly string[]
  permissionMode: ChatPermissionMode; model?: string; effort?: string; modelProvider?: string | null
}): Promise<string | null> {
  const created = await call('conversations.create', {
    agent: options.agent, projectPaths: [...options.projectPaths], deferStart: true, allowBypass: true, permissionMode: options.permissionMode,
    ...(options.modelProvider ? { modelProvider: options.modelProvider } : {}),
    ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}), ...(options.worktree ? { worktree: true } : {})
  })
  if (!created) return null
  useSession.setState((state) => ({ conversations: { ...state.conversations, [created.id]: created } }))
  if (!(await call('conversations.continue', { id: created.id }))) return created.id
  await send(created.id, options.text, options.images)
  return created.id
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

// A picked image into core's attachment store, as the desktop uploads one; its id to send with.
export async function uploadImage(base64: string): Promise<string | null> {
  const bytes = fromBase64(base64)
  const begun = await call('attachments.begin', { size: bytes.length })
  if (!begun) return null
  for (let offset = 0; offset < bytes.length; offset += ATTACHMENT_CHUNK_BYTES) {
    const data = toBase64(bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES))
    if (!(await call('attachments.append', { uploadId: begun.uploadId, offset, data }))) return null
  }
  return (await call('attachments.commit', { uploadId: begun.uploadId }))?.id ?? null
}

const images = new Map<string, Promise<string | null>>()

// A chat image as a data URI, read from core in chunks; kept while the app runs.
export function imageUri(id: string): Promise<string | null> {
  const known = images.get(id)
  if (known) return known
  const loading = (async () => {
    const link = connection
    if (!link) return null
    const info = await link.call('attachments.stat', { id })
    const parts: Uint8Array[] = []
    for (let offset = 0; offset < info.size; offset += ATTACHMENT_CHUNK_BYTES) {
      parts.push(fromBase64((await link.call('attachments.read', { id, offset, length: Math.min(ATTACHMENT_CHUNK_BYTES, info.size - offset) })).data))
    }
    const whole = new Uint8Array(info.size)
    let at = 0
    for (const part of parts) {
      whole.set(part, at)
      at += part.length
    }
    return `data:${info.mime};base64,${toBase64(whole)}`
  })().catch(() => {
    images.delete(id)
    return null
  })
  images.set(id, loading)
  return loading
}

// Pairing: the handshake, then the user's answer on the computer; the code to show meanwhile.
export async function pair(text: string, onCode: (code: string) => void, route: Extract<Route, { name: 'pair' }>, screen?: AbortSignal): Promise<string | null> {
  const code = decodePairingCode(text)
  if (!code) return t('notAPairingCode')
  if (!key) return t('notAPairingCode')
  if (forgetting.has(code.key) || screen?.aborted || useNavigation.getState().stack.at(-1) !== route) return t('pairingCancelled')
  pairing?.cancel()
  const abort = new AbortController()
  const cancel = () => {
    if (pairing === pending) pairing = null
    abort.abort()
  }
  const pending = { computer: code.key, cancel }
  pairing = pending
  const unwatch = useNavigation.subscribe(({ stack }) => { if (stack.at(-1) !== route) cancel() })
  screen?.addEventListener('abort', cancel, { once: true })
  try {
    const link = await connectMobile({
      urls: urls({ hosts: code.hosts, port: code.port, bridges: code.bridges ?? [] }), mode: 'pair', staticKey: key, computerKey: base64Url.decode(code.key),
      pairing: { id: code.pairing, psk: base64Url.decode(code.psk) }, hello: hello(),
      onPairingCode: (value) => { if (pairing === pending) onCode(value) }, unsupportedItemText: t('unsupported'),
      signal: abort.signal, schedule: scheduleLink
    })
    if (pairing !== pending) {
      link.close()
      return t('pairingCancelled')
    }
    pairing = null
    clearConversationNotices()
    const previousKey = useSession.getState().current
    if (previousKey) computerNotices.clear(previousKey)
    clearOfflineTimer()
    offline.reset()
    closeLink()
    stopBackground()
    const computer: Computer = {
      key: code.key, name: link.welcome.computer, port: code.port, hosts: code.hosts, bridges: code.bridges ?? [], deviceId: link.welcome.deviceId,
      access: link.welcome.access, pairedAt: Date.now(), lastOnlineAt: Date.now(),
      // A new pairing starts with its own notice choices; no other computer's topic follows it.
      offlineAlerts: false, offlineRecovery: false, offlinePushUrl: null, offlineRelay: null, offlineVersion: 0, offlinePending: false, offlineOutcome: undefined
    }
    void updateComputers((computers) => [computer, ...computers.filter((each) => each.key !== code.key)]).catch(() => say(t('settingsSaveFailed')))
    watched.clear()
    opened.length = 0
    useSession.setState({ current: code.key, status: 'connecting', welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {}, deliveries: {}, offlinePush: false, offlineRelay: 'local', offlinePending: false, offlineAvailable: false })
    startBackgroundConnection()
    if (mayConnect()) void connected(link, computer)
    else {
      link.close()
      useSession.setState({ status: 'offline' })
    }
    reset({ name: 'conversations' })
    return null
  } catch (error) {
    if (abort.signal.aborted) return t('pairingCancelled')
    const reason = error instanceof MobileConnectError ? error.message : error instanceof Error ? error.message : String(error)
    return t('pairingFailed', { reason })
  } finally {
    unwatch()
    screen?.removeEventListener('abort', cancel)
    if (pairing === pending) pairing = null
  }
}

async function unregisterPush(link: MobileConnection): Promise<void> {
  if (!link.welcome.features.includes('mobile-push')) return
  let cancelDeadline = () => {}
  const deadline = new Promise<void>((resolve) => { cancelDeadline = scheduleLink(resolve, 10_000) })
  try {
    await Promise.race([link.call('mobile.setPush', { subscription: null }).catch(() => {}), deadline])
  } finally {
    cancelDeadline()
  }
}

export async function forget(computerKey: string): Promise<void> {
  const state = useSession.getState()
  const target = state.computers.find((each) => each.key === computerKey)
  if (!target || forgetting.has(computerKey)) return
  forgetting.add(computerKey)
  try {
    const link = state.current === computerKey && state.status === 'online' ? connection : null
    // Withdraw this pairing's bridge delivery first and wait for the bridge to confirm it. Only then
    // may the pairing go: a bridge that still holds its topic would post a false outage after it is
    // gone from here. A retained pairing may still be waiting on an earlier withdrawal.
    const mayRelay = target.forgetPending || target.offlineRelay != null || Boolean(target.offlineAlerts && target.offlinePushUrl)
    let confirmed = !mayRelay
    if (link && mayRelay) {
      try {
        const result = await link.call('mobile.setOfflineAlerts', { enabled: false, recovery: false, url: null, withdraw: true })
        confirmed = result.pending === false
      } catch {
        confirmed = false
      }
      if (connection !== link) confirmed = false
    }
    if (confirmed) {
      await finishForget(computerKey)
      return
    }
    // Keep the pairing, unseen, until a connection can confirm the withdrawal; the phone's own
    // notice is already off and no new one is started here.
    clearConversationNotices(computerKey)
    computerNotices.clear(computerKey)
    if (pairing?.computer === computerKey) pairing?.cancel()
    dropCache(computerKey)
    await updateComputer(computerKey, (each) => ({
      ...each, offlineAlerts: false, offlineRecovery: false, offlinePushUrl: null, offlineRelay: null,
      offlinePending: false, offlineOutcome: undefined, forgetPending: true
    })).catch(() => {})
    if (useSession.getState().current === computerKey) {
      clearOfflineTimer()
      offline.reset()
      closeLink()
      stopBackground()
      useSession.setState({
        status: 'disconnected', welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {},
        deliveries: {}, offlinePush: false, offlineRelay: 'local', offlinePending: false, offlineAvailable: false
      })
    }
  } finally {
    forgetting.delete(computerKey)
  }
}

export function dismissNotice(): void {
  useSession.setState({ notice: null })
}
