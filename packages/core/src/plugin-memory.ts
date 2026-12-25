import { isAddedContext, isLocked, PROMPT_CONTEXT_MESSAGE_LIMIT, withoutAddedContext, type ChatReference, type PluginMemoryAnswer } from '@antumi/protocol'
import { memoryBlock } from './added-block'
import { pluginContextBlocker, type PluginSendTarget } from './plugin-conversations'
import { EventBreaker } from './plugin-event-queue'
import { PluginNeverRan } from './plugin-process-slots'
import { isSlashCommand, type PromptAddition } from './plugin-prompt-context'
import type { PluginRateLimits } from './plugin-rate-limits'
import type { PluginMemoryAsk, PluginMemoryTarget } from './plugin-service'

// Longer than added context is waited for: a store that searches by meaning on the user's own machine
// may take seconds. Each message waits this long at most.
export const MEMORY_RECALL_MS = 5000
export const REMEMBER_MS = 15_000
type MemoryCall = 'memoryRecall' | 'memoryRemember'
export const MAX_WAITING_TO_REMEMBER = 20
// Sends retried with the same ref get what the first was given, and are handed over once.
const KNOWN_SENDS = 64

export type PluginMemoryDeps = {
  // The plugin that is the store now, null when none is.
  store(): PluginMemoryTarget | null
  recall(id: string, ask: PluginMemoryAsk, signal: AbortSignal): Promise<PluginMemoryAnswer>
  remember(id: string, ask: PluginMemoryAsk, signal: AbortSignal): Promise<void>
  // The user's project the conversation works in (ConversationProjects); asked only for a store that may know it.
  project(conversationId: string): Promise<string | null>
  roots: MemoryRoots
  limits: Pick<PluginRateLimits, 'take'>
  // Keeps the text as pasted text of the conversation's (AttachmentStore.putText), returning its path.
  putText(conversationId: string, text: Uint8Array): Promise<string>
  // The store was paused: the plugin listing carries it.
  changed(): void
  now?: () => number
  log?: (line: string) => void
}

// What a message is, which is all a place that sends one says of it. own: the user typed it to that
// agent. instruction: work handed to the agent (a delegation, a team's work, a routine's or a
// scheduled run, a task's brief). owner: the connection's paired owner asks on a chat platform.
// post: the user's own post in a group chat, on its way to a member.
export type MemoryMessageKind = 'own' | 'instruction' | 'owner' | 'post'
// What is above a conversation, to walk up to what it all began with.
export type MemoryRoots = {
  // Throws when there is none.
  conversation(id: string): PluginSendTarget
  squadRun(id: string): { taskId: string; leaderConversationId: string | null } | null
  // Whether others wrote what the task goes by and its outcome goes back to them: issue automation
  // drives it, or it was collected from a chat platform. True for one no longer there.
  outsideTask(id: string): boolean
  // The conversation that handed the task out, if one did.
  taskCaller(id: string): string | null
}

// Whether the store is asked about a message sent to a conversation, and handed it to keep.
export function memoryApplies(conversation: PluginSendTarget, kind: MemoryMessageKind, roots: MemoryRoots): { recall: boolean; remember: boolean } {
  const off = { recall: false, remember: false }
  if (conversation.archivedAt != null || conversation.helperOf || conversation.preparing) return off
  switch (kind) {
    case 'own':
      if (isLocked(conversation) || pluginContextBlocker(conversation) !== null) return off
      return { recall: !servesOthers(conversation, roots), remember: true }
    case 'instruction': return { recall: !servesOthers(conversation, roots), remember: false }
    case 'owner': return { recall: conversation.channel != null && !servesOthers(conversation, roots, true), remember: false }
    case 'post': return conversation.discussionId ? { recall: true, remember: true } : off
  }
}

// Whether the work a conversation is part of was asked for by someone other than the user, at its
// root: a chat platform's asker, or an issue handled automatically. Recall looks things up by what
// was asked, so whoever writes the question could draw out the user's memory, and there the answer
// goes back to them. What cannot be traced counts as theirs. asksHere: the one asking in this very
// conversation is the owner, though it was not opened as theirs.
function servesOthers(start: PluginSendTarget, roots: MemoryRoots, asksHere = false): boolean {
  const seen = new Set<string>()
  for (let current = start; ;) {
    if (current.autoInvestigationId) return true
    if (current.channel && current.channel.owner !== true && !(asksHere && current === start)) return true
    const run = current.squadRunId ? roots.squadRun(current.squadRunId) : null
    if (current.squadRunId && !run) return true
    const taskId = current.taskId ?? run?.taskId ?? null
    if (taskId && roots.outsideTask(taskId)) return true
    if (run && !run.leaderConversationId) return true
    const above = current.parentConversationId ?? run?.leaderConversationId ?? (taskId ? roots.taskCaller(taskId) : null)
    if (!above) return false
    if (seen.has(above)) return true
    seen.add(above)
    try { current = roots.conversation(above) } catch { return true }
  }
}

// The external memory store: one plugin, asked what it remembers before a message of the user's or
// an instruction goes to an agent, and handed the user's own words afterwards when it takes them (docs/PLUGINS.md, 记忆库).
// Antumi's own agent memory (agent-memory-*.ts) has nothing to do with it. With no such plugin
// the send path pays for one check.
export class PluginMemory {
  private store: PluginMemoryTarget | null = null
  // One for each kind of call: a store whose saves go through must still pause when its recalls
  // keep failing, and every message waits for those.
  private readonly breakers = new Map<string, Record<MemoryCall, EventBreaker>>()
  private readonly recalled = new Map<string, Promise<PromptAddition | null>>()
  // A group chat's posts, each answered once for all of its members.
  private readonly posts = new Map<string, Promise<PluginMemoryAnswer>>()
  private readonly handed = new Set<string>()
  // Held here alone: what waits is lost with a restart.
  private waiting: Array<{ ask: Omit<PluginMemoryAsk, 'project'>; project: Promise<string | null> }> = []
  private handing = false
  private readonly now: () => number
  private readonly log: (line: string) => void

  constructor(private readonly deps: PluginMemoryDeps) {
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? ((line) => console.error(`[antumi-core] ${line}`))
  }

  // For when the plugins change, not on each message. True when another plugin is the store now.
  rebuild(): boolean {
    const before = this.store?.id
    this.store = this.deps.store()
    const moved = this.store?.id !== before
    // What was said for one store is not handed to another.
    if (moved || !this.store?.declaration.remember) this.drop(before ?? null, 'the memory store changed')
    return moved
  }

  // Whether any plugin is the store, for a caller with something to read up before it asks.
  get active(): boolean { return this.store !== null }

  paused(id: string): { error: string; at: number } | null {
    const breakers = this.breakers.get(id)
    return breakers?.memoryRecall.paused ?? breakers?.memoryRemember.paused ?? null
  }

  // Turned on again, updated, or resumed by the user: asked again from a clean slate.
  reset(id: string): void {
    const breakers = this.breakers.get(id)
    breakers?.memoryRecall.reset()
    breakers?.memoryRemember.reset()
  }

  // Null at once when nothing is to be asked. Otherwise what to add after the message, never later
  // than MEMORY_RECALL_MS. text: what to look up by; ref and references: as
  // PluginPromptContext.prepare takes them, but a post's ref is the post's; at: when it was sent.
  recall(conversationId: string, text: string, ref?: string, references?: readonly ChatReference[], kind: MemoryMessageKind = 'own', at = this.now()): Promise<PromptAddition | null> | null {
    const store = this.store
    if (!store) return null
    const key = ref === undefined ? null : `${conversationId}\n${ref}`
    const earlier = key === null ? undefined : this.recalled.get(key)
    if (earlier) return earlier
    if (this.paused(store.id) || !text.trim() || isSlashCommand(text) || references?.some(isAddedContext) || !this.applies(conversationId, kind).recall) return null
    const pending = this.answer(store, { conversationId, text: text.slice(0, PROMPT_CONTEXT_MESSAGE_LIMIT), at }, kind === 'post' ? ref : undefined).then((answer) => this.addition(store, conversationId, answer))
    if (key !== null) keep(this.recalled, key, pending)
    return pending
  }

  // A message of the user's own that was sent, to keep: handed over behind the send, one at a time.
  // at: when the user sent it, before what was asked for it and the messages ahead of it took their time.
  said(conversationId: string, text: string, ref?: string, references?: readonly ChatReference[], kind: MemoryMessageKind = 'own', at = this.now()): void {
    const store = this.store
    if (!store?.declaration.remember || this.paused(store.id)) return
    const own = references?.some(isAddedContext) ? withoutAddedContext(text, references).text : text
    if (!own.trim() || isSlashCommand(own) || !this.applies(conversationId, kind).remember) return
    if (ref !== undefined) {
      const key = `${conversationId}\n${ref}`
      if (this.handed.has(key)) return
      this.handed.add(key)
      if (this.handed.size > KNOWN_SENDS) this.handed.delete(this.handed.keys().next().value!)
    }
    // The project it was said in, though the conversation may move or go before its turn comes.
    this.waiting.push({ ask: { conversationId, text: own.slice(0, PROMPT_CONTEXT_MESSAGE_LIMIT), at }, project: this.projectFor(store, conversationId) })
    if (this.waiting.length > MAX_WAITING_TO_REMEMBER) {
      this.waiting.shift()
      this.log(`plugin ${store.id}: too many messages wait to be remembered, the oldest was dropped`)
    }
    if (!this.handing) void this.handOver()
  }

  // Whether what a conversation does serves others than the user, so that nothing in it may look the
  // user's memory up, by recall or by a store's own tools. One that is gone counts as theirs.
  servesOthers(conversationId: string): boolean {
    try { return servesOthers(this.deps.roots.conversation(conversationId), this.deps.roots) } catch { return true }
  }

  private applies(conversationId: string, kind: MemoryMessageKind): { recall: boolean; remember: boolean } {
    try { return memoryApplies(this.deps.roots.conversation(conversationId), kind, this.deps.roots) } catch { return { recall: false, remember: false } }
  }

  // Never silently: a message that was to be kept and is not must be found in the log.
  private drop(id: string | null, why: string): void {
    if (this.waiting.length > 0) this.log(`${id ? `plugin ${id}` : 'memory store'}: ${this.waiting.length} message(s) waiting to be remembered were dropped: ${why}`)
    this.waiting = []
  }

  private async handOver(): Promise<void> {
    this.handing = true
    try {
      for (let next = this.waiting.shift(); next; next = this.waiting.shift()) {
        const store = this.store
        if (!store || this.paused(store.id)) { this.waiting.unshift(next); this.drop(store?.id ?? null, store ? 'it is paused' : 'no plugin is the memory store'); return }
        const { ask, project } = next
        await this.call(store.id, 'memoryRemember', REMEMBER_MS, async (signal) => this.deps.remember(store.id, withProject(ask, await project), signal))
      }
    } finally { this.handing = false }
  }

  private projectFor(store: PluginMemoryTarget, conversationId: string): Promise<string | null> {
    return store.readsConversations ? this.deps.project(conversationId).catch(() => null) : Promise.resolve(null)
  }

  private answer(store: PluginMemoryTarget, ask: Omit<PluginMemoryAsk, 'project'>, post?: string): Promise<PluginMemoryAnswer> {
    const earlier = post === undefined ? undefined : this.posts.get(post)
    if (earlier) return earlier
    const asked = this.call(store.id, 'memoryRecall', MEMORY_RECALL_MS, async (signal) => this.deps.recall(store.id, withProject(ask, await this.projectFor(store, ask.conversationId)), signal))
    if (post !== undefined) keep(this.posts, post, asked)
    return asked
  }

  private async addition({ id, declaration }: PluginMemoryTarget, conversationId: string, answer: PluginMemoryAnswer): Promise<PromptAddition | null> {
    if (!answer?.text.trim()) return null
    let path: string
    try { path = await this.deps.putText(conversationId, Buffer.from(answer.text)) }
    catch (error) { this.log(`plugin ${id}: what it remembers could not be kept: ${error instanceof Error ? error.message : String(error)}`); return null }
    // Its own paragraph, the reference over all of it, as added context is placed.
    const block = memoryBlock(declaration.label, answer.text)
    return {
      text: `\n\n${block}`,
      references: [{
        start: 2, end: 2 + block.length,
        target: { kind: 'file', path, relative: null, pasted: { lines: answer.text.split('\n').length, origin: { plugin: id, title: answer.title ?? declaration.label, context: true, memory: true } } }
      }]
    }
  }

  // Null when it failed, which counts toward pausing it, or was not asked at all.
  private async call<T>(id: string, bucket: MemoryCall, ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    try { this.deps.limits.take(id, bucket) }
    catch (error) { this.log(`plugin ${id}: ${bucket} skipped: ${error instanceof Error ? error.message : String(error)}`); return null }
    let breakers = this.breakers.get(id)
    if (!breakers) this.breakers.set(id, breakers = { memoryRecall: new EventBreaker(), memoryRemember: new EventBreaker() })
    const breaker = breakers[bucket]
    // A call still waiting for its turn may take a moment longer than its signal to say so.
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`没有在 ${ms / 1000} 秒内回答`)), ms + 20) })
    try {
      const answer = await Promise.race([run(AbortSignal.timeout(ms)), late])
      breaker.success()
      return answer
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`plugin ${id} failed ${bucket}: ${message}`)
      if (!(error instanceof PluginNeverRan) && breaker.failure(message, this.now())) {
        this.log(`plugin ${id}: memory paused after repeated failures`)
        this.drop(id, 'it is paused')
        this.deps.changed()
      }
      return null
    } finally { clearTimeout(timer) }
  }
}

const withProject = (ask: Omit<PluginMemoryAsk, 'project'>, project: string | null): PluginMemoryAsk => project ? { ...ask, project } : ask

function keep<T>(known: Map<string, T>, key: string, value: T): void {
  known.set(key, value)
  if (known.size > KNOWN_SENDS) known.delete(known.keys().next().value!)
}
