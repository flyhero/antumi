import {
  connectRpc,
  conversationAlert,
  coreUrl,
  type Conversation,
  type CoreEndpoint,
  type RpcConnection,
  type Task
} from '@antumi/protocol'
import type { BackendLocation } from '../shared/backend-location'
import type { NoticeTarget, WatchedBackend } from './watched-backends'

// The backend the app was on before it switched. It is still running and can still hold a task up
// on the user; this bridge asks it, so the window can be told while it is showing another place.

export type WatchedNotice = { title: string; body: string; target: NoticeTarget }

export type WatchedBackendRef = {
  key: string
  location: BackendLocation
  // The local backend has no session; it answers with the endpoint in core.json.
  backend: WatchedBackend
}

export type WatchedNotificationsOptions = {
  text: (en: string, zh: string) => string
  show: (location: BackendLocation, notice: WatchedNotice) => void
  wanted: () => boolean
  // The name the user gave a server, for the notification title; the destination when there is none.
  nameOf?: (location: BackendLocation) => string | undefined
  // Tests stand their watcher in; production uses WatchedBackendWatcher.
  createWatcher?: (location: BackendLocation, backend: WatchedBackend) => WatchedWatcher
}

export type WatchedWatcher = { start(): void; stop(): void }

// Why the watched backend's turn is worth a system notification, and what it is about. Null when
// the change is not news: a first sighting, a conversation still as it was, or a routine's chat
// (its runs are told of by the app, not here).
export function watchedNotice(
  before: Conversation | undefined,
  conversation: Conversation,
  tasks: Readonly<Record<string, Task>>,
  where: string,
  text: (en: string, zh: string) => string
): WatchedNotice | null {
  const alert = conversationAlert(before, conversation, (taskId) => Boolean(tasks[taskId]?.squadId))
  if (!alert) return null
  const task = conversation.taskId ? tasks[conversation.taskId] : undefined
  const name = task?.title || conversation.title || text('Untitled', '未命名')
  const target: NoticeTarget = task ? { kind: 'task', id: task.id } : { kind: 'conversation', id: conversation.id }
  const body = alert === 'waiting'
    ? text(`“${name}” needs your approval or answer`, `「${name}」需要你的授权或回答`)
    : alert === 'finishedAsking'
      ? text(`“${name}” finished this turn and has a question`, `「${name}」完成了这一轮，并且有问题`)
      : alert === 'finished'
        ? text(`“${name}” finished this turn`, `「${name}」完成了这一轮`)
        : text(`“${name}” exited unexpectedly (code ${conversation.lastExit?.code ?? 'unknown'})`, `「${name}」的智能体意外退出（代码 ${conversation.lastExit?.code ?? '未知'}）`)
  return { title: `Antumi · ${where}`, body, target }
}

// A team task the leader put in review is done as far as the agents go, and waits on the user.
export function watchedTaskNotice(before: Task | undefined, task: Task, where: string, text: (en: string, zh: string) => string): WatchedNotice | null {
  if (!before || before.status === task.status || task.status !== 'review' || !task.squadId) return null
  return {
    title: `Antumi · ${where}`,
    body: text(`“${task.title}” was delivered for review`, `「${task.title}」已交付，等待验收`),
    target: { kind: 'task', id: task.id }
  }
}

// A watcher that cannot reach the old backend starts by trying again this often, then waits
// longer each time, up to the cap: a server that is off for the night costs no probe every ten
// seconds. The backend is never started or installed on its account.
const RETRY_MS = 10_000
const RETRY_MAX_MS = 5 * 60_000
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function retryDelay(previous: number): number {
  return Math.min(previous * 2, RETRY_MAX_MS)
}

// One RPC client to one backend this window left. It keeps a reading of the tasks and chats, so a
// change is told of once and only when it is a turn starting to wait on the user or ending.
export class WatchedBackendWatcher implements WatchedWatcher {
  private stopped = false
  private rpc: RpcConnection | null = null
  private tasks: Record<string, Task> = {}
  private conversations = new Map<string, Conversation>()
  private toldFailures = new Set<string>()

  constructor(
    private readonly location: BackendLocation,
    private readonly backend: WatchedBackend,
    private readonly options: WatchedNotificationsOptions
  ) {}

  start(): void {
    void this.run()
  }

  stop(): void {
    this.stopped = true
    this.rpc?.close()
    this.rpc = null
  }

  private where(): string {
    const named = this.options.nameOf?.(this.location)
    if (named) return named
    if (this.location.kind === 'local') return this.options.text('this machine', '本机')
    return this.location.kind === 'wsl' ? this.location.distro : this.location.host
  }

  private async run(): Promise<void> {
    let wait = RETRY_MS
    while (!this.stopped) {
      const endpoint: CoreEndpoint | null = await this.backend.endpoint().catch(() => null)
      if (!endpoint || this.stopped) {
        await sleep(wait)
        wait = retryDelay(wait)
        continue
      }
      let rpc: RpcConnection
      try {
        rpc = await connectRpc(coreUrl(endpoint))
      } catch {
        await sleep(wait)
        wait = retryDelay(wait)
        continue
      }
      if (this.stopped) {
        rpc.close()
        return
      }
      wait = RETRY_MS
      this.rpc = rpc
      try {
        await this.watch(rpc)
      } finally {
        rpc.close()
        if (this.rpc === rpc) this.rpc = null
      }
      if (!this.stopped) {
        await sleep(wait)
        wait = retryDelay(wait)
      }
    }
  }

  private async watch(rpc: RpcConnection): Promise<void> {
    // A baseline first: what waits when the window leaves is not news, and the first reading is
    // the whole list arriving. Changes between this and the subscriptions below are a moment apart.
    try {
      const [conversations, tasks] = await Promise.all([
        rpc.call('conversations.list', { includeTasks: true }),
        rpc.call('tasks.list', {})
      ])
      this.conversations = new Map(conversations.map((conversation) => [conversation.id, conversation]))
      this.tasks = Object.fromEntries(tasks.map((task) => [task.id, task]))
    } catch {
      return
    }
    if (this.stopped) return
    rpc.on('conversations.changed', ({ conversation }) => {
      const before = this.conversations.get(conversation.id)
      this.conversations.set(conversation.id, conversation)
      const notice = watchedNotice(before, conversation, this.tasks, this.where(), this.options.text)
      if (notice && this.options.wanted()) this.options.show(this.location, notice)
    })
    rpc.on('conversations.deleted', ({ id }) => {
      this.conversations.delete(id)
    })
    rpc.on('tasks.changed', ({ task }) => {
      const before = this.tasks[task.id]
      this.tasks[task.id] = task
      const notice = watchedTaskNotice(before, task, this.where(), this.options.text)
      if (notice && this.options.wanted()) this.options.show(this.location, notice)
    })
    rpc.on('tasks.deleted', ({ id }) => {
      delete this.tasks[id]
    })
    // A team member's work failing is told of here too: the member may be on a server this window
    // is not showing, and the request it leaves behind is on that member's chat.
    rpc.on('conversations.workFailed', (failure) => {
      if (!this.options.wanted() || this.toldFailures.has(failure.id)) return
      this.toldFailures.add(failure.id)
      if (this.toldFailures.size > 500) {
        const oldest = this.toldFailures.values().next().value
        if (oldest) this.toldFailures.delete(oldest)
      }
      const conversation = this.conversations.get(failure.conversationId)
      if (!conversation) return
      const task = conversation.taskId ? this.tasks[conversation.taskId] : undefined
      const name = task?.title || conversation.title || this.options.text('Untitled', '未命名')
      const what = failure.kind === 'member' ? this.options.text('a team member’s work failed', '团队成员工作失败') : this.options.text('the agent’s work failed', '智能体工作失败')
      const why = failure.reason === 'model-unavailable' ? this.options.text(' · model unavailable', ' · 模型服务不可用')
        : failure.reason === 'credentials-invalid' ? this.options.text(' · credentials invalid', ' · 登录失效') : ''
      this.options.show(this.location, {
        title: `Antumi · ${this.where()}`,
        body: this.options.text(`“${name}”${what}${why}`, `「${name}」${what}${why}`),
        target: task ? { kind: 'task', id: task.id } : { kind: 'conversation', id: conversation.id }
      })
    })
    await rpc.closed
  }
}

export class WatchedNotificationBridge {
  private watchers = new Map<string, { backend: WatchedBackend; watcher: WatchedWatcher }>()

  constructor(private readonly options: WatchedNotificationsOptions) {}

  // Keeps one watcher per watched backend, and only for the ones still watched.
  sync(backends: readonly WatchedBackendRef[]): void {
    const seen = new Set<string>()
    for (const backend of backends) {
      seen.add(backend.key)
      const existing = this.watchers.get(backend.key)
      if (existing?.backend === backend.backend) continue
      existing?.watcher.stop()
      const watcher = this.options.createWatcher?.(backend.location, backend.backend)
        ?? new WatchedBackendWatcher(backend.location, backend.backend, this.options)
      this.watchers.set(backend.key, { backend: backend.backend, watcher })
      watcher.start()
    }
    for (const [key, existing] of this.watchers) {
      if (seen.has(key)) continue
      existing.watcher.stop()
      this.watchers.delete(key)
    }
  }

  stop(): void {
    for (const existing of this.watchers.values()) existing.watcher.stop()
    this.watchers.clear()
  }
}
