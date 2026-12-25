import type { AgentKind, ChatItem, ChatPermissionMode, GitFacts, RemoteWorkDispatch } from '@antumi/protocol'
import { DEFAULT_QUEUE_TIMEOUT_MS, isAgentKind } from '@antumi/protocol'
import { readRemoteWorkGitFacts } from './delegation-worktree'
import { createRemoteWorkBranch, remoteWorkBranch } from './remote-work-branch'
import { Rejection } from './rejection'

// The executor side of a cross-host work (docs/PRD 跨主机智能体团队, FR-03/FR-05): when the leader
// dispatches a member's work to this node, the executor takes it under its ref and builds a session
// of its own here. The session runs the work's agent on the repository the work is about, with a
// first message that names the repository, the branch it must commit to and the no-push rule. The
// work is idempotent under its ref: a ref already taken returns the session it made, never a second
// one. A dispatch that names no agent cannot be taken — the executor cannot know the member's agent
// on this node, so it refuses with the protocol's reason (FR-07).
//
// When the session's turn ends, the executor settles the work (FR-05): it reads what the session
// said and what git says of the repository, records the settled work locally, and hands the settled
// result to the caller so the channel can carry it to the initiator. A leader's word sent back goes
// into the session the work rides on, and the session goes on from there.
export type RemoteSessionDeps = {
  // Builds a session of its own on this node, deferred or not, read-only or not. `memberId` names
  // the synced member the dispatch came from, so the session resolves this node's local profile
  // for that member by a stable id rather than its display name (FR-09).
  create: (agent: AgentKind, projects: readonly string[], allowBypass: boolean | undefined, start: {
    deferStart?: boolean; readOnly?: boolean; title?: string
    permissionMode?: string; model?: string; modelProvider?: string; effort?: string; memberName?: string; memberId?: string
  }) => Promise<{ id: string }>
  // Puts the work's first message into the session it built.
  send: (conversationId: string, text: string, ref: string) => Promise<void>
  // Whether this node can take one more session of the agent's kind.
  capacityAvailable: (agent: AgentKind) => boolean
  // The session as it stands when the work's turn ends: its chat state and its chat items, so the
  // result can be read back from what the member actually said. Absent, a settled work carries no
  // result text and no turn failure, only its git facts.
  get?: (conversationId: string) => Promise<{ chat: { turn: string; request?: { async?: boolean; requestId?: string; kind?: 'approval' | 'question'; title?: string } | null } | null; items: ChatItem[] }>
  // Stops the session on this node, used when the owner stops a cross-host work (FR-06/HC-04).
  stop?: (conversationId: string) => Promise<unknown>
  // Answers the member's approval or question in its own session (FR-04): only this node's owner
  // may approve an approval; an initiator only answers a question that was forwarded to it.
  respond?: (conversationId: string, requestId: string, answer: { decision: 'allow' | 'deny'; message?: string }) => Promise<void>
}

export type RemoteWorkSessionDeps = {
  // The session a ref already took under the run, null when the ref has not been taken.
  forRef: (squadRunId: string, ref: string) => { ref: string; conversationId: string } | null
  // Records the session a ref took, so the next dispatch under the same ref finds it. The work id
  // and the starting commit are kept too, so a restart restores the work mapping and its git base.
  save: (squadRunId: string, ref: string, conversationId: string, workId?: string | null, baseHead?: string | null) => { ref: string; conversationId: string }
  // Attaches the work a session runs when it was not known at save time.
  attachWork?: (squadRunId: string, ref: string, workId: string) => void
  // Every session this node ever took, so a restart restores the ref→session map (FR-03).
  list?: () => { squadRunId: string; ref: string; conversationId: string; workId: string | null; baseHead?: string | null }[]
}

export type RemoteWorkExecutorOptions = {
  now?: () => number
  // Whether this node can run the agent the work names (FR-03). Absent, the executor trusts the
  // dispatch's agent kind as one Antumi knows; a node that knows better passes its own check.
  agentExists?: (agent: AgentKind) => boolean
  // Records a settled work (FR-05): the result the session said, its failure when the turn failed,
  // and the git facts the executor read. The caller (main.ts) carries the settle back to the
  // initiator over the peer channel.
  settles?: (workId: string, result: { state: 'completed' | 'failed'; result: string | null; error: { reason: string; detail: string } | null; git: GitFacts | null }) => void
  // How long a dispatch waits in the executor's capacity queue before failing as a queue timeout
  // (FR-06/D8③); defaults to DEFAULT_QUEUE_TIMEOUT_MS.
  queueTimeoutMs?: number
  // FR-07/FR-09/HC-05: the permission mode this node accepts for the dispatch's agent, narrowed to
  // what the agent offers and its local profile's ceiling. Null refuses the dispatch as widened.
  // The member is named by its display name and, when known, its stable synced member id, so the
  // ceiling follows the member's own profile across renames (FR-09).
  narrowPermissionMode?: (agent: AgentKind, wanted: ChatPermissionMode, memberName?: string, memberId?: string) => ChatPermissionMode | null
}

// The first message a remote work's session opens with (FR-03/HC-01): the work's instruction, the
// repository it runs on, the branch it started from, the branch it must commit to and the no-push
// rule. The executor creates the branch from the repository's current HEAD before opening the
// session; when it cannot, the message says so rather than guess.
function remoteWorkPrompt(dispatch: RemoteWorkDispatch, branch: string | null, currentBranch: string | null): string {
  const lines = [
    `你是跨机团队成员，承接发起方队长分配的一项工作。`,
    `这次工作能力：${dispatch.capability === 'develop' ? '开发，可以按用户设定的权限修改代码和运行验证' : '只读，只分析和审查，不能修改文件或运行会写入文件的命令'}。`,
    '只完成队长分配的工作，不自行启动其他开发 Agent，不做超出工作指令的改动。'
  ]
  if (dispatch.repoPath) {
    const base = currentBranch
      ? `当前分支：\`${currentBranch}\`。`
      : '当前分支未能从仓库读取（可能处于 detached HEAD）。'
    const target = branch
      ? branch === currentBranch
        ? `工作分支：\`${branch}\`（沿用当前分支，未另建分支）。`
        : `工作分支：\`${branch}\`（已从当前分支的 HEAD 建出）。`
      : '工作分支没有建出，先确认仓库与当前分支。'
    const rule = dispatch.capability === 'develop'
      ? '结束前把所有改动提交到该分支（git add -A && git commit），不要合并、rebase、切换分支，也不做 push；结果里写明提交列表和还没提交的文件，发起方会取回该分支并重新验证。'
      : '这是只读工作：不要修改文件，也不要提交、切换分支或 push；结果里写明结论和依据。'
    lines.push(`仓库路径：\`${dispatch.repoPath}\`。${base}${target}${rule}`)
  } else {
    lines.push('这项工作需要在你自己的项目里完成；仓库路径没有随工作带来，先向发起方确认仓库位置。')
  }
  lines.push('先阅读项目的 AGENTS.md、CLAUDE.md 等指令，在对应目录执行 Git、构建和测试。')
  lines.push('先拿到验证结果再结束回合。完成后在最终回复中说明改动、验证结果和阻碍，系统会交给发起方队长。需要权限或信息时使用正常的审批与提问机制。')
  lines.push(`工作指令：\n${dispatch.instruction}`)
  return lines.join('\n\n')
}

// The commit a work's repository starts from, the base its git facts count commits against (FR-05).
// Read when the session is taken; null when git cannot say, and the work then settles with whatever
// git could read and the reason it could not.
async function readHead(dir: string): Promise<string | null> {
  try {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const execFileAsync = promisify(execFile)
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', dir, 'rev-parse', 'HEAD'], { timeout: 15_000 })
    return stdout.trim() || null
  } catch { return null }
}

// What the member's last turn said: its assistant answers, newest last, as the result text. A turn
// that left no answer at all reads as no result, never as the work's own instruction.
function resultText(items: ChatItem[]): string | null {
  const answers = items.filter((item): item is Extract<ChatItem, { kind: 'assistant' }> => item.kind === 'assistant')
  const text = answers.map((item) => item.text.trim()).filter(Boolean).join('\n\n')
  return text || null
}

export class RemoteWorkExecutorService {
  // The work each taken ref's session belongs to, so a dispatch can tie the session back to it.
  private readonly works = new Map<string, { squadRunId: string; ref: string; workId: string }>()
  // Where each taken session's repository and base head stand, so its git facts count commits
  // against the commit the work started from (FR-05).
  private readonly sessions = new Map<string, { repoPath: string | null; base: string | null }>()
  // The works already settled, so a session that ends twice (or a replayed frame) settles once.
  private readonly settled = new Set<string>()
  // Sessions whose model the local owner is switching after a provider failure: the turn that
  // interrupting the stuck run produces must not settle the work, which stays bound to this session.
  private readonly switching = new Set<string>()
  // Dispatches waiting for the executor's Agent-capacity queue (FR-06/D8③), in FIFO order.
  private readonly waiting = new Map<string, {
    dispatch: RemoteWorkDispatch; workId?: string
    promise: Promise<{ conversationId: string; branch: string | null }>
    resolve: (value: { conversationId: string; branch: string | null }) => void
    reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>
  }>()

  constructor(
    private readonly chats: RemoteSessionDeps,
    private readonly sessionsStore: RemoteWorkSessionDeps,
    private readonly options: RemoteWorkExecutorOptions = {}
  ) {}

  // Ties a taken session to the work it was dispatched for, so a later dispatch under the same ref
  // can tie the session to the work that ref made. The binding is persisted with the session, so a
  // restart still finds the work a session ran.
  tie(squadRunId: string, ref: string, workId: string): void {
    this.works.set(`${squadRunId}:${ref}`, { squadRunId, ref, workId })
    this.sessionsStore.attachWork?.(squadRunId, ref, workId)
  }

  // Rebuilds the in-memory ref→session map from the persisted sessions after a restart, so
  // observe and a leader's send-back still find the sessions of works that were in flight. The
  // starting commit persisted with the session keeps git facts counting from the right base.
  restore(workOf?: (workId: string) => { state: string; repoPath?: string } | null): void {
    for (const session of this.sessionsStore.list?.() ?? []) {
      if (!session.workId) continue
      this.works.set(`${session.squadRunId}:${session.ref}`, { squadRunId: session.squadRunId, ref: session.ref, workId: session.workId })
      const work = workOf?.(session.workId) ?? null
      if (work?.repoPath) this.sessions.set(session.conversationId, { repoPath: work.repoPath, base: session.baseHead ?? null })
      if (work && ['completed', 'failed', 'cancelled', 'delivered', 'autoConfirmed'].includes(work.state)) this.settled.add(session.workId)
    }
  }

  // The work a taken ref's session belongs to, null when none was tied to it.
  workFor(squadRunId: string, ref: string): { squadRunId: string; ref: string; workId: string } | null {
    return this.works.get(`${squadRunId}:${ref}`) ?? null
  }

  // Suspends settlement while the owner recovers a stuck work by switching its model in place.
  // Only a work still running may switch (the handler checks the work's state before calling), so
  // ending the switch never un-settles a work: a settled result cannot ride back twice (FR-05).
  beginModelSwitch(conversationId: string): void { this.switching.add(conversationId) }

  endModelSwitch(conversationId: string): void {
    this.switching.delete(conversationId)
  }

  // Takes a dispatched work under its ref and builds the session that runs it (FR-03). A ref
  // already taken returns the session it made; a dispatch that names no agent, or one whose agent
  // this node cannot run, is refused with the protocol's reason (FR-07). The session is built
  // deferred-free and started with the work's first message.
  async take(dispatch: RemoteWorkDispatch, workId?: string): Promise<{ conversationId: string; branch: string | null }> {
    const taken = this.sessionsStore.forRef(dispatch.squadRunId, dispatch.ref)
    if (taken) return { conversationId: taken.conversationId, branch: null }
    const agent = dispatch.agent
    if (agent === undefined) throw new Rejection('agent-missing', '这项工作没有指明智能体，无法在本节点受理')
    // The node's own check is what decides whether the agent runs here (FR-03); without one, the
    // executor falls back to the protocol's enum. A node that says no is never overruled.
    if (this.options.agentExists) {
      if (!this.options.agentExists(agent)) throw new Rejection('agent-missing', '指定的智能体在本节点不存在')
    } else if (!isAgentKind(agent)) {
      throw new Rejection('agent-missing', '指定的智能体在本节点不存在')
    }
    if (!this.chats.capacityAvailable(agent)) {
      const key = workId ?? dispatch.workId ?? `${dispatch.squadRunId}:${dispatch.ref}`
      const queued = await this.waitForCapacity(dispatch, agent, key, workId ?? dispatch.workId)
      if (queued) return queued
    }
    return this.start(dispatch, workId)
  }

  // Holds a dispatch in the executor's capacity queue until `drain` finds room or the queue timeout
  // expires (FR-06/D8③). The initiator's dispatch RPC stays open, so its work is never marked
  // failed just because the executor is momentarily busy. `drain` starts the session and resolves
  // the waiting `take` with it — never both.
  private waitForCapacity(
    dispatch: RemoteWorkDispatch, agent: AgentKind, key: string, workId?: string
  ): Promise<{ conversationId: string; branch: string | null } | null> {
    if (this.chats.capacityAvailable(agent)) return Promise.resolve(null)
    // A repeated dispatch of the same work joins the wait already held rather than replacing it,
    // so no caller is left with a promise nothing will settle.
    const existing = this.waiting.get(key)
    if (existing) return existing.promise
    let resolve!: (value: { conversationId: string; branch: string | null }) => void
    let reject!: (error: Error) => void
    const promise = new Promise<{ conversationId: string; branch: string | null }>((res, rej) => { resolve = res; reject = rej })
    const timer = setTimeout(() => {
      // Only this entry's own timer may remove it; a newer wait under the same key stays put.
      if (this.waiting.get(key)?.timer === timer) this.waiting.delete(key)
      reject(new Rejection('agent-capacity', '本节点智能体并发已满，排队超时'))
    }, this.options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS)
    timer.unref()
    this.waiting.set(key, { dispatch, workId, promise, resolve, reject, timer })
    return promise
  }

  // Starts the queued dispatches that now have room, in FIFO order. Called when a session ends and
  // on the periodic sweep; returns how many started.
  async drain(): Promise<number> {
    let started = 0
    for (const [key, held] of [...this.waiting]) {
      const agent = held.dispatch.agent
      if (agent === undefined || !this.chats.capacityAvailable(agent)) continue
      clearTimeout(held.timer)
      if (this.waiting.get(key) === held) this.waiting.delete(key)
      try {
        const session = await this.start(held.dispatch, held.workId)
        held.resolve(session)
        started++
      } catch (error) {
        held.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    return started
  }

  // Creates the session for a dispatch whose agent and capacity have already been checked.
  private async start(dispatch: RemoteWorkDispatch, workId?: string): Promise<{ conversationId: string; branch: string | null }> {
    const agent = dispatch.agent
    if (agent === undefined) throw new Rejection('agent-missing', '这项工作没有指明智能体，无法在本节点受理')
    // FR-07/FR-09/HC-05: the executor's own permission ceiling decides; a dispatch may never widen
    // what this node's agent profile allows. No narrower mode means the work cannot start here.
    let permissionMode = dispatch.permissionMode ?? undefined
    if (permissionMode && this.options.narrowPermissionMode) {
      const narrowed = this.options.narrowPermissionMode(agent, permissionMode, dispatch.memberName, dispatch.memberId)
      if (!narrowed) throw new Rejection('permission-widened', '这项工作要求的权限超过本机智能体的权限上限')
      permissionMode = narrowed
    }
    // Read the branch before creating the work branch, so the first message names where the work
    // started from (FR-03). An older caller without a work id stays on the current branch (FR-08).
    const currentBranch = dispatch.repoPath ? await readBranch(dispatch.repoPath) : null
    // The branch is created before the session opens, so the member starts on its own branch and
    // never pushes it (FR-05/HC-01). A read-only work never switches the checkout's branch (FR-03).
    const branch = dispatch.repoPath && dispatch.capability === 'develop'
      ? (workId ? await createRemoteWorkBranch(dispatch.repoPath, remoteWorkBranch(dispatch.squadRunId, workId)) : currentBranch)
      : currentBranch
    const projects = dispatch.repoPath ? [dispatch.repoPath] : []
    const conversation = await this.chats.create(agent, projects, undefined, {
      readOnly: dispatch.capability === 'readOnly', title: `跨机团队工作 ${dispatch.ref}`,
      memberId: dispatch.memberId,
      ...(permissionMode ? { permissionMode } : {}),
      ...(dispatch.model ? { model: dispatch.model } : {}),
      ...(dispatch.modelProvider ? { modelProvider: dispatch.modelProvider } : {}),
      ...(dispatch.effort ? { effort: dispatch.effort } : {}),
      ...(dispatch.memberName ? { memberName: dispatch.memberName } : {})
    })
    await this.chats.send(conversation.id, remoteWorkPrompt(dispatch, branch, currentBranch), `remote-work:${dispatch.ref}`)
    // The commit the work starts from, so its git facts count what the member added since (FR-05),
    // kept with the session so a restarted executor counts from the same base.
    const base = dispatch.repoPath ? await readHead(dispatch.repoPath) : null
    this.sessionsStore.save(dispatch.squadRunId, dispatch.ref, conversation.id, workId ?? null, base)
    this.sessions.set(conversation.id, { repoPath: dispatch.repoPath ?? null, base })
    return { conversationId: conversation.id, branch }
  }

  // The session's turn ended (FR-05): the executor reads what the session said and what git says
  // of the repository, settles the work locally and hands the settled result to the caller so the
  // channel can carry it to the initiator. The item is the turn item the session's chat events
  // carry when the turn ends; items that carry no turn are ignored. A turn still waiting on a
  // request the remote human must answer is not the end (FR-04); a session already settled settles
  // once; a session that is gone records the work as unable to continue (FR-05).
  async observe(conversationId: string, item: ChatItem): Promise<void> {
    if (item.kind !== 'turn') return
    if (this.switching.has(conversationId)) return
    const work = this.workForConversation(conversationId)
    if (!work || this.settled.has(work.workId)) return
    const session = this.sessions.get(conversationId)
    let chat: { turn: string; request?: { async?: boolean } | null } | null = null
    let items: ChatItem[] = [item]
    try {
      const page = await this.chats.get?.(conversationId)
      chat = page?.chat ?? null
      items = page?.items ?? [item]
    } catch {
      // The session is gone: the work cannot go on, and the leader is told as much (FR-05).
      this.settled.add(work.workId)
      this.options.settles?.(work.workId, { state: 'failed', result: null, error: { reason: 'agent-failed', detail: '远端会话已结束，无法继续' }, git: null })
      return
    }
    // A turn waiting on a request the remote human must answer is not the end of the work.
    if (chat && chat.turn === 'awaiting' && chat.request && !chat.request.async) return
    this.settled.add(work.workId)
    let result: string | null = null

    let error: { reason: string; detail: string } | null = null
    if (item.state === 'failed') {
      // A failed turn is the member's run failing, not the remote owner refusing the dispatch
      // (FR-06): keep the two apart in the protocol's reason.
      error = { reason: 'agent-failed', detail: item.error ?? '远端会话的回合失败' }
    } else {
      result = resultText(items)
    }
    const git = await this.gitFacts(session)
    this.options.settles?.(work.workId, { state: error ? 'failed' : 'completed', result, error, git })
  }

  // The git facts a settled work carries (FR-05): what the repository says when the work ended,
  // with the commits counted against the commit the work started from. A repository the member
  // committed nothing in still settles with what git gave and the count it could not read at zero;
  // a repository git cannot name at all settles with no facts and the reason on the work.
  private async gitFacts(session: { repoPath: string | null; base: string | null } | undefined): Promise<GitFacts | null> {
    if (!session?.repoPath) return null
    const base = session.base ?? (await readHead(session.repoPath)) ?? ''
    return readRemoteWorkGitFacts(session.repoPath, base)
  }

  // A leader's word sent back into a settled work's session (FR-05): the session goes on with it.
  // A session that is gone refuses with `session-gone`, so the caller records the work as unable to
  // continue rather than losing the word.
  async resume(conversationId: string, text: string): Promise<void> {
    if (!this.chats.get) throw new Rejection('session-gone', '远端会话已结束，无法继续')
    try {
      await this.chats.get(conversationId)
    } catch {
      throw new Rejection('session-gone', '远端会话已结束，无法继续')
    }
    const work = this.workForConversation(conversationId)
    if (work) this.settled.delete(work.workId)
    await this.chats.send(conversationId, text, `remote-work:sendBack`)
  }

  // The same as resume, but by work id: the leader's word comes back by the work it was for, and
  // the executor finds the session that work rides on and sends the word into it. A work id that
  // names nothing this node holds refuses with `session-gone`.
  async resumeByWork(workId: string, text: string): Promise<void> {
    for (const work of this.works.values()) {
      if (work.workId !== workId) continue
      const session = this.sessionsStore.forRef(work.squadRunId, work.ref)
      if (!session) throw new Rejection('session-gone', '远端会话已结束，无法继续')
      await this.resume(session.conversationId, text)
      return
    }
    throw new Rejection('session-gone', '远端会话已结束，无法继续')
  }

  // The work a session on this node belongs to, and the session a work rides on (FR-04/FR-06).
  workIdForConversation(conversationId: string): string | null {
    return this.workForConversation(conversationId)?.workId ?? null
  }

  conversationForWork(workId: string): string | null {
    for (const work of this.works.values()) {
      if (work.workId !== workId) continue
      const session = this.sessionsStore.forRef(work.squadRunId, work.ref)
      if (session) return session.conversationId
    }
    return null
  }

  // The approval or question the member's session is stopped on, as the owner's card shows it
  // (FR-04). `chat.request` names the oldest open request; the chat item carries its wording.
  async pendingRequest(conversationId: string): Promise<{ requestId: string; kind: 'approval' | 'question'; title: string; detail: string | null } | null> {
    if (!this.chats.get) return null
    let page: Awaited<ReturnType<NonNullable<RemoteSessionDeps['get']>>>
    try { page = await this.chats.get(conversationId) } catch { return null }
    const request = page.chat?.request
    if (!request || page.chat?.turn !== 'awaiting') return null
    const item = page.items.find((entry) => (entry.kind === 'approval' || entry.kind === 'question') && entry.requestId === request.requestId)
    const detail = item?.kind === 'approval'
      ? item.detail
      : item?.kind === 'question'
        ? item.questions.map((question) => question.question).filter(Boolean).join('\n') || null
        : null
    if (!item || (item.kind !== 'approval' && item.kind !== 'question')) return null
    return { requestId: item.requestId, kind: item.kind, title: request.title ?? '', detail }
  }

  // Answers the request in the work's session, on behalf of this node's owner (for an approval)
  // or with the initiator's answer to a forwarded question (FR-04, D8①).
  async respondRequest(workId: string, answer: { decision: 'allow' | 'deny'; message?: string }, expectKind?: 'approval' | 'question'): Promise<{ requestId: string; kind: 'approval' | 'question' }> {
    if (!this.chats.respond) throw new Rejection('session-gone', '远端会话已结束，无法处理请求')
    const conversationId = this.conversationForWork(workId)
    if (!conversationId) throw new Rejection('session-gone', '远端会话已结束，无法处理请求')
    const pending = await this.pendingRequest(conversationId)
    if (!pending) throw new Rejection('chat-request-gone', '这项工作的请求已经处理完毕')
    // The initiator may answer only a question its owner forwarded; it can never approve an
    // approval, even by sending an answerQuestion frame (FR-04/FR-07).
    if (expectKind && pending.kind !== expectKind) throw new Rejection('not-allowed', '请求类型与处理方式不一致')
    await this.chats.respond(conversationId, pending.requestId, answer)
    return { requestId: pending.requestId, kind: pending.kind }
  }

  // The owner stopped this node's session (FR-06/HC-04): read what git holds so the initiator can
  // still fetch committed work, stop the conversation and prevent a late turn from settling again.
  async stopByWork(workId: string): Promise<GitFacts | null> {
    // A work still waiting in the capacity queue has no session: release the RPC with a refusal.
    // The waiting map is keyed by the work id when the dispatch named one, else `run:ref`; scan by
    // the held work id too so an older dispatch without one is cancelled all the same (FR-08).
    for (const [key, waiting] of [...this.waiting]) {
      if (key !== workId && waiting.workId !== workId && waiting.dispatch.workId !== workId) continue
      clearTimeout(waiting.timer)
      if (this.waiting.get(key) === waiting) this.waiting.delete(key)
      waiting.reject(new Rejection('cancelled', '工作已取消，不再排队'))
    }
    for (const work of this.works.values()) {
      if (work.workId !== workId) continue
      const session = this.sessionsStore.forRef(work.squadRunId, work.ref)
      const git = await this.gitFacts(this.sessions.get(session?.conversationId ?? ''))
      this.settled.add(workId)
      if (session && this.chats.stop) await this.chats.stop(session.conversationId)
      return git
    }
    return null
  }

  private workForConversation(conversationId: string): { squadRunId: string; ref: string; workId: string } | null {
    for (const work of this.works.values()) {
      const session = this.sessionsStore.forRef(work.squadRunId, work.ref)
      if (session?.conversationId === conversationId) return work
    }
    return null
  }
}

// The branch a repository is on, null when git could not say. The first message names it so the
// member commits to the right branch (FR-03).
async function readBranch(dir: string): Promise<string | null> {
  try {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const execFileAsync = promisify(execFile)
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 15_000 })
    return stdout.trim() || null
  } catch { return null }
}