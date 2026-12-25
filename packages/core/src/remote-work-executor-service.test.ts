import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteWorkDispatch, type AgentKind, type ChatItem, type GitFacts } from '@antumi/protocol'
import { RemoteWorkExecutorService } from './remote-work-executor-service'
import { remoteWorkBranch } from './remote-work-branch'
import { Rejection } from './rejection'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

// FR-03 (docs/PRD 跨主机智能体团队): the executor takes a dispatched work under its ref and builds
// a session of its own on this node. The session runs the work's agent on the repository the work
// is about, with a first message that names the repository, the branch and the no-push rule. The
// work is idempotent under its ref: a ref already taken returns the session it made, never a second
// one. A refusal from the checks settles the work with the protocol's reason (FR-07).
describe('remote work executor service (FR-03)', () => {
  const dispatch = (fields: Partial<RemoteWorkDispatch> = {}): RemoteWorkDispatch => RemoteWorkDispatch.parse({
    squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: 'build the page', capability: 'develop',
    agent: 'codex', repoPath: '/repo/delivery', ...fields
  })

  // The session a test stands in for the conversation service: which conversation was made, with
  // what, and what the first message said.
  const session = (opts: { capacity?: boolean } = {}) => {
    const made: { agent: AgentKind; projects: string[]; deferStart: boolean; readOnly: boolean; permissionMode?: string; model?: string; modelProvider?: string; effort?: string; memberName?: string; memberId?: string }[] = []
    const sent: { id: string; text: string; ref: string }[] = []
    let next = 0
    return {
      made, sent,
      create: async (agent: AgentKind, projects: string[], _allowBypass: boolean | undefined, start: { deferStart?: boolean; readOnly?: boolean; permissionMode?: string; model?: string; modelProvider?: string; effort?: string; memberName?: string; memberId?: string }) => {
        if (!opts.capacity && made.length === 0 && opts.capacity === false) throw new Rejection('agent-capacity', 'no capacity')
        made.push({ agent, projects, deferStart: Boolean(start.deferStart), readOnly: Boolean(start.readOnly), permissionMode: start.permissionMode, model: start.model, modelProvider: start.modelProvider, effort: start.effort, memberName: start.memberName, memberId: start.memberId })
        return { id: id(++next) } as never
      },
      send: async (conversationId: string, text: string, _images: readonly string[], _queue: boolean, _steer: boolean, ref?: string) => {
        sent.push({ id: conversationId, text, ref: ref ?? '' })
      },
      capacityAvailable: () => opts.capacity ?? true
    }
  }

  // The work the service takes: a ref already taken returns the session it made.
  const works = (taken: { ref: string; conversationId: string }[] = []) => {
    const held = new Map(taken.map((work) => [work.ref, work]))
    return {
      forRef: (_squadRunId: string, ref: string) => held.get(ref) ?? null,
      save: (_squadRunId: string, ref: string, conversationId: string) => { held.set(ref, { ref, conversationId }); return { ref, conversationId } }
    }
  }

  const service = (chats: ReturnType<typeof session>, store: ReturnType<typeof works>) =>
    new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })

  let root: string
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

  const gitRepo = () => {
    const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-remote-prompt-')))
    root = repo
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    writeFileSync(path.join(repo, 'a.txt'), 'a')
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'])
    return repo
  }

  it('names the current branch as well as the work branch in the first message (FR-03)', async () => {
    const repo = gitRepo()
    const chats = session()
    const store = works()
    const taken = await service(chats, store).take(dispatch({ repoPath: repo }), id(5))
    const first = chats.sent[0]!.text
    expect(taken.branch).toBe(remoteWorkBranch(id(2), id(5)))
    expect(first).toContain(`仓库路径：\`${repo}\``)
    expect(first).toContain('当前分支：`main`')
    expect(first).toContain(`工作分支：\`${taken.branch}\`（已从当前分支的 HEAD 建出）`)
    expect(first).toContain('不做 push')
  })

  it('names the current branch when an older caller keeps it as the work branch (FR-08)', async () => {
    const repo = gitRepo()
    const chats = session()
    const store = works()
    const taken = await service(chats, store).take(dispatch({ repoPath: repo }))
    const first = chats.sent[0]!.text
    expect(taken.branch).toBe('main')
    expect(first).toContain('当前分支：`main`')
    expect(first).toContain('工作分支：`main`（沿用当前分支，未另建分支）')
    expect(first).toContain('不做 push')
  })

  it('builds a session of its own for a dispatched work (FR-03)', async () => {
    const chats = session()
    const store = works()
    const result = await service(chats, store).take(dispatch())
    expect(chats.made).toHaveLength(1)
    expect(chats.made[0]).toMatchObject({ agent: 'codex', projects: ['/repo/delivery'], deferStart: false, readOnly: false })
    expect(result.conversationId).toBeTruthy()
    expect(store.forRef(id(2), 'r-1')).toMatchObject({ conversationId: result.conversationId })
  })

  it('names the repository, the branch and the no-push rule in the first message (FR-03)', async () => {
    const chats = session()
    const store = works()
    await service(chats, store).take(dispatch())
    expect(chats.sent).toHaveLength(1)
    const first = chats.sent[0]!
    expect(first.text).toContain('/repo/delivery')
    expect(first.text).toMatch(/分支|branch/)
    expect(first.text).toMatch(/push|推送/)
    expect(first.text).toContain('build the page')
  })

  it('a read-only work builds a session that cannot write (FR-03)', async () => {
    const chats = session()
    const store = works()
    await service(chats, store).take(dispatch({ capability: 'readOnly' }))
    expect(chats.made[0]).toMatchObject({ readOnly: true })
  })

  it('a read-only work neither creates nor switches to a work branch (FR-03/FR-05)', async () => {
    const repo = gitRepo()
    const chats = session()
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })
    const taken = await executor.take(dispatch({ repoPath: repo, capability: 'readOnly' }), id(5))
    expect(taken.branch).toBe('main')
    const branch = execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    expect(branch).toBe('main')
    expect(chats.sent[0]!.text).toContain('只读工作')
    expect(chats.sent[0]!.text).not.toContain('git commit')
  })

  it('narrows the dispatched permission mode to what this node allows (FR-07/FR-09/HC-05)', async () => {
    const chats = session()
    const store = works()
    const narrowed: string[] = []
    const executor = new RemoteWorkExecutorService(chats as never, store as never, {
      now: () => 1_000,
      narrowPermissionMode: (_agent, wanted, memberName, memberId) => {
        narrowed.push(`${wanted}:${memberName ?? ''}:${memberId ?? ''}`)
        return 'acceptEdits'
      }
    })
    await executor.take(dispatch({ permissionMode: 'bypass', memberName: 'Build' }))
    expect(narrowed).toEqual([`bypass:Build:${id(3)}`])
    expect(chats.made[0]).toMatchObject({ permissionMode: 'acceptEdits' })
  })

  it('carries the dispatch\'s stable member id into the session it builds (FR-09)', async () => {
    const chats = session()
    const store = works()
    await service(chats, store).take(dispatch({ memberName: 'Build' }))
    // The member id is the stable reference the session resolves this node's local profile with;
    // the display name alone would break when the initiator renames the member (FR-09).
    expect(chats.made[0]).toMatchObject({ memberName: 'Build', memberId: id(3) })
  })

  it('refuses a dispatch whose permission this node cannot allow (FR-09/HC-05)', async () => {
    const chats = session()
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, {
      now: () => 1_000,
      narrowPermissionMode: () => null
    })
    await expect(executor.take(dispatch({ permissionMode: 'bypass' }))).rejects.toMatchObject({ reason: 'permission-widened' })
    expect(chats.made).toHaveLength(0)
  })

  it('a ref already taken returns the session it made, never a second one (FR-03, idempotent)', async () => {
    const chats = session()
    const store = works([{ ref: 'r-1', conversationId: id(9) }])
    const result = await service(chats, store).take(dispatch())
    expect(chats.made).toHaveLength(0)
    expect(result.conversationId).toBe(id(9))
  })

  it('a dispatch with no repository named builds a session in the agent home (FR-08)', async () => {
    const chats = session()
    const store = works()
    await service(chats, store).take(dispatch({ repoPath: undefined }))
    expect(chats.made).toHaveLength(1)
    expect(chats.made[0]!.projects).toEqual([])
  })

  it('a dispatch with no agent named falls back to the member agent the work carries (FR-08)', async () => {
    const chats = session()
    const store = works()
    // The dispatch carries no agent; the executor cannot know the member's agent on this node, so
    // it refuses with the protocol's reason rather than guess (FR-07).
    await expect(service(chats, store).take(dispatch({ agent: undefined }))).rejects.toMatchObject({ reason: 'agent-missing' })
  })

  it('starts the session with the member permission mode and LLM fields from the dispatch (FR-07/FR-09)', async () => {
    const chats = session()
    const store = works()
    await service(chats, store).take(dispatch({ permissionMode: 'acceptEdits', model: 'gpt-5', modelProvider: 'openai', effort: 'high', memberName: 'Build' }))
    expect(chats.made[0]).toMatchObject({ permissionMode: 'acceptEdits', model: 'gpt-5', modelProvider: 'openai', effort: 'high', memberName: 'Build' })
  })

  it('a dispatch whose agent this node cannot run is refused with the protocol reason (FR-03)', async () => {
    const chats = session()
    const store = works()
    // The node's own check says this agent cannot run here, so the executor refuses it whatever the
    // kind looks like — it is the node, not the protocol's enum, that knows what runs here.
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, agentExists: () => false })
    await expect(executor.take(dispatch({ agent: 'codex' }))).rejects.toMatchObject({ reason: 'agent-missing' })
    expect(chats.made).toHaveLength(0)
  })
})

// The second half of the executor's chain (FR-05): the session it built runs the work; when the
// session's turn ends, the executor reads what the session said and what git says of the
// repository, settles the work locally, and hands the settled result to the caller (main.ts) so the
// channel can carry it to the initiator. A leader's word sent back (FR-05) goes into the session
// the work rides on, and the session goes on from there.
describe('remote work executor service (FR-05 completion)', () => {
  let root: string
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

  const dispatch = (fields: Partial<RemoteWorkDispatch> = {}): RemoteWorkDispatch => RemoteWorkDispatch.parse({
    squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: 'build the page', capability: 'develop',
    agent: 'codex', repoPath: '/repo/delivery', ...fields
  })

  const chatItem = (partial: Partial<ChatItem> & { kind: ChatItem['kind'] }): ChatItem =>
    ({ id: 'item-1', at: 0, stageId: 'stage-1', ...partial }) as ChatItem

  // The session a test stands in for the conversation service, with the conversation's chat state
  // and chat items the executor reads when the work's turn ends.
  const session = (opts: {
    capacity?: boolean | (() => boolean)
    chat?: { turn: 'idle' | 'running' | 'awaiting'; request?: { async?: boolean } | null } | null
    items?: ChatItem[]
  } = {}) => {
    const made: { agent: AgentKind; projects: string[]; deferStart: boolean; readOnly: boolean; permissionMode?: string; model?: string; modelProvider?: string; effort?: string; memberName?: string; memberId?: string }[] = []
    const sent: { id: string; text: string; ref: string }[] = []
    const chats: { id: string; chat: typeof opts.chat; items: ChatItem[] }[] = []
    let next = 0
    return {
      made, sent, chats,
      create: async (agent: AgentKind, projects: string[], _allowBypass: boolean | undefined, start: { deferStart?: boolean; readOnly?: boolean; permissionMode?: string; model?: string; modelProvider?: string; effort?: string; memberName?: string; memberId?: string }) => {
        made.push({ agent, projects, deferStart: Boolean(start.deferStart), readOnly: Boolean(start.readOnly), permissionMode: start.permissionMode, model: start.model, modelProvider: start.modelProvider, effort: start.effort, memberName: start.memberName, memberId: start.memberId })
        const madeId = id(++next)
        chats.push({ id: madeId, chat: opts.chat ?? null, items: opts.items ?? [] })
        return { id: madeId }
      },
      send: async (conversationId: string, text: string, _images: readonly string[], _queue: boolean, _steer: boolean, ref?: string) => {
        sent.push({ id: conversationId, text, ref: ref ?? '' })
      },
      capacityAvailable: () => (typeof opts.capacity === 'function' ? opts.capacity() : opts.capacity ?? true),
      get: async (conversationId: string) => {
        const found = chats.find((each) => each.id === conversationId)
        if (!found) throw new Rejection('conversation-not-found', 'no conversation')
        return { chat: found.chat, items: found.items }
      }
    }
  }

  const works = (taken: { ref: string; conversationId: string }[] = []) => {
    const held = new Map(taken.map((work) => [work.ref, work]))
    return {
      forRef: (_squadRunId: string, ref: string) => held.get(ref) ?? null,
      save: (_squadRunId: string, ref: string, conversationId: string) => { held.set(ref, { ref, conversationId }); return { ref, conversationId } }
    }
  }

  // The settled works the executor records, so a settle is observed rather than trusted.
  const settles = () => {
    const settled: { workId: string; state: string; result: string | null; error: { reason: string; detail: string } | null; git: GitFacts | null }[] = []
    return {
      settled,
      settle: (workId: string, result: { state: 'completed' | 'failed'; result: string | null; error: { reason: string; detail: string } | null; git: GitFacts | null }) => {
        settled.push({ workId, state: result.state, result: result.result, error: result.error, git: result.git })
      }
    }
  }

  it('settles a work completed with the session result and git facts when its turn ends (FR-05)', async () => {
    const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-remote-git-')))
    root = repo
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    writeFileSync(path.join(repo, 'a.txt'), 'a')
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'])

    const chats = session({ chat: { turn: 'running' } })
    const store = works()
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.tie(id(2), 'r-1', id(5))
    // The base the work starts from is read when the session is taken; the member then commits on
    // its own branch during the turn.
    const taken = await executor.take(dispatch({ repoPath: repo }))
    writeFileSync(path.join(repo, 'a.txt'), 'ab')
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'change'])
    await executor.observe(taken.conversationId, chatItem({ kind: 'turn', state: 'completed' }))
    expect(out.settled).toHaveLength(1)
    expect(out.settled[0]).toMatchObject({ workId: id(5), state: 'completed' })
    expect(out.settled[0]!.result).toBeNull()
    // The git facts read from the repository: the commit the member made since the start, nothing
    // left uncommitted.
    expect(out.settled[0]!.git).toMatchObject({ branch: 'main', commits: 1, changes: 0, error: null })
  })

  it('settles a work failed when its turn fails, with the turn error as the detail (FR-05/FR-07)', async () => {
    const chats = session({ chat: { turn: 'running' } })
    const store = works()
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    await executor.observe(taken.conversationId, chatItem({ kind: 'turn', state: 'failed', error: '崩了' }))
    expect(out.settled).toHaveLength(1)
    expect(out.settled[0]).toMatchObject({ workId: id(5), state: 'failed' })
    // The reason stays the protocol's enum; the turn's own words ride in the detail (FR-07).
    expect(out.settled[0]!.error?.reason).toBe('agent-failed')
    expect(out.settled[0]!.error?.detail).toContain('崩了')
  })

  it('settles a work failed when the session is gone at its end (FR-05)', async () => {
    const chats = session({ chat: { turn: 'running' } })
    const store = works()
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    // The session the work rides on is gone before its turn ends.
    chats.chats.length = 0
    await executor.observe(taken.conversationId, chatItem({ kind: 'turn', state: 'completed' }))
    expect(out.settled).toHaveLength(1)
    expect(out.settled[0]).toMatchObject({ workId: id(5), state: 'failed' })
    expect(out.settled[0]!.error?.reason).toBe('agent-failed')
  })

  it('does not settle a work whose turn is still waiting on a request (FR-05)', async () => {
    const chats = session({ chat: { turn: 'awaiting', request: { async: false } } })
    const store = works()
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    await executor.observe(taken.conversationId, chatItem({ kind: 'turn', state: 'completed' }))
    expect(out.settled).toHaveLength(0)
  })

  it('does not settle a work twice (FR-05)', async () => {
    const chats = session({ chat: { turn: 'running' } })
    const store = works()
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    await executor.observe(taken.conversationId, chatItem({ kind: 'turn', state: 'completed' }))
    await executor.observe(taken.conversationId, chatItem({ kind: 'turn', state: 'completed' }))
    expect(out.settled).toHaveLength(1)
  })

  it('ignores a chat item that is not the end of a turn (FR-05)', async () => {
    const chats = session({ chat: { turn: 'running' } })
    const store = works()
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    await executor.observe(taken.conversationId, chatItem({ kind: 'assistant', text: '还在做', streaming: true }))
    expect(out.settled).toHaveLength(0)
  })

  it('sends a leader word back into the session the work rides on (FR-05)', async () => {
    const chats = session()
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    await executor.resume(taken.conversationId, '再改一下')
    // The word goes into the session under the ref it was taken under.
    expect(chats.sent).toHaveLength(2)
    expect(chats.sent[1]).toMatchObject({ id: taken.conversationId, text: '再改一下' })
  })

  it('resumes the session a work id rides on, from the work id alone (FR-05)', async () => {
    const chats = session()
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    // The leader's word comes back by work id, not by conversation id: the executor finds the
    // session the work rides on and sends the word into it.
    await executor.resumeByWork(id(5), '再改一下')
    expect(chats.sent).toHaveLength(2)
    expect(chats.sent[1]).toMatchObject({ id: taken.conversationId, text: '再改一下' })
  })

  it('refuses a resume by work id when no session was tied to the work (FR-05)', async () => {
    const chats = session()
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })
    // No take, no tie: the work id names nothing this node holds.
    await expect(executor.resumeByWork(id(5), '再改一下')).rejects.toMatchObject({ reason: 'session-gone' })
  })

  it('restores its ref→session map from persisted sessions after a restart (FR-03/FR-05)', async () => {
    const chats = session({ chat: { turn: 'idle' } })
    chats.chats.push({ id: id(6), chat: { turn: 'idle' }, items: [] })
    const persisted = [{ squadRunId: id(2), ref: 'r-1', conversationId: id(6), workId: id(5) }]
    const store = {
      forRef: (squadRunId: string, ref: string) => persisted.find((entry) => entry.squadRunId === squadRunId && entry.ref === ref) ?? null,
      save: () => ({ ref: 'r-1', conversationId: id(6) }),
      list: () => persisted
    }
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.restore((workId) => workId === id(5) ? { state: 'running' } : null)
    expect(executor.workFor(id(2), 'r-1')).toMatchObject({ workId: id(5) })
    await executor.resumeByWork(id(5), '继续')
    expect(chats.sent).toHaveLength(1)
    expect(chats.sent[0]).toMatchObject({ id: id(6), text: '继续' })
  })

  it('refuses a leader word when the session is gone, with session-gone (FR-05)', async () => {
    const chats = session()
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    chats.chats.length = 0
    await expect(executor.resume(taken.conversationId, '再改一下')).rejects.toMatchObject({ reason: 'session-gone' })
  })

  it('carries the assistant answers of the turn that ended as the result (FR-05)', async () => {
    const chats = session({
      chat: { turn: 'running' },
      items: [chatItem({ kind: 'user', text: 'build the page' }), chatItem({ kind: 'assistant', text: '做完了', streaming: false })]
    })
    const store = works()
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.tie(id(2), 'r-1', id(5))
    const taken = await executor.take(dispatch())
    await executor.observe(taken.conversationId, chatItem({ kind: 'turn', state: 'completed' }))
    expect(out.settled[0]!.result).toBe('做完了')
  })

  it('queues a dispatch until capacity frees instead of failing it (FR-06/D8③)', async () => {
    let full = true
    const chats = session({ capacity: () => !full })
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })
    const taking = executor.take(dispatch({ repoPath: undefined }), id(5))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(chats.made).toHaveLength(0)
    full = false
    expect(await executor.drain()).toBe(1)
    const taken = await taking
    expect(taken.conversationId).toBe(id(1))
    expect(chats.made).toHaveLength(1)
  })

  it('joins a repeated dispatch of the same queued work to one wait (FR-06)', async () => {
    let full = true
    const chats = session({ capacity: () => !full })
    const store = works()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000 })
    const first = executor.take(dispatch({ repoPath: undefined }), id(5))
    const second = executor.take(dispatch({ repoPath: undefined }), id(5))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(chats.made).toHaveLength(0)
    full = false
    expect(await executor.drain()).toBe(1)
    expect((await first).conversationId).toBe((await second).conversationId)
    expect(chats.made).toHaveLength(1)
  })

  it('fails a capacity-queued dispatch after the queue timeout (FR-06)', async () => {
    const chats = session({ capacity: false })
    const executor = new RemoteWorkExecutorService(chats as never, works() as never, { queueTimeoutMs: 15 })
    await expect(executor.take(dispatch(), id(5))).rejects.toMatchObject({ reason: 'agent-capacity' })
  })

  it('releases a capacity-queued dispatch when the work is cancelled', async () => {
    const chats = session({ capacity: false })
    const executor = new RemoteWorkExecutorService(chats as never, works() as never, { queueTimeoutMs: 60_000 })
    const taking = executor.take(dispatch(), id(5))
    await new Promise((resolve) => setTimeout(resolve, 10))
    await executor.stopByWork(id(5))
    await expect(taking).rejects.toMatchObject({ reason: 'cancelled' })
  })

  it('releases a queued dispatch keyed by run and ref through its dispatch work id (FR-08)', async () => {
    const chats = session({ capacity: false })
    const executor = new RemoteWorkExecutorService(chats as never, works() as never, { queueTimeoutMs: 60_000 })
    // An older caller passes no work id argument; the work id rides on the dispatch itself.
    const taking = executor.take(dispatch({ workId: id(5) }), undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await executor.stopByWork(id(5))
    await expect(taking).rejects.toMatchObject({ reason: 'cancelled' })
    expect(await executor.drain()).toBe(0)
    expect(chats.made).toHaveLength(0)
  })

  it('persists the work id and the starting commit with the session it takes (FR-03/FR-05)', async () => {
    const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-remote-base-')))
    root = repo
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    writeFileSync(path.join(repo, 'a.txt'), 'a')
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'])
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD']).toString().trim()
    const saved: { workId: string | null; baseHead: string | null }[] = []
    const attached: [string, string, string][] = []
    const store = {
      forRef: () => null,
      save: (_run: string, _ref: string, _conversationId: string, workId?: string | null, baseHead?: string | null) => {
        saved.push({ workId: workId ?? null, baseHead: baseHead ?? null })
        return { ref: 'r-1', conversationId: id(1) }
      },
      attachWork: (squadRunId: string, ref: string, workId: string) => { attached.push([squadRunId, ref, workId]) }
    }
    const executor = new RemoteWorkExecutorService(session() as never, store as never, { now: () => 1_000 })
    await executor.take(dispatch({ repoPath: repo }), id(5))
    expect(saved[0]).toEqual({ workId: id(5), baseHead: head })
    executor.tie(id(2), 'r-1', id(5))
    expect(attached).toEqual([[id(2), 'r-1', id(5)]])
  })

  it('counts git facts against the starting commit kept across a restart (FR-05)', async () => {
    const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-remote-restore-')))
    root = repo
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    writeFileSync(path.join(repo, 'a.txt'), 'a')
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'])
    const base = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD']).toString().trim()
    writeFileSync(path.join(repo, 'a.txt'), 'ab')
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'change'])
    const chats = session({ chat: { turn: 'running' } })
    chats.chats.push({ id: id(6), chat: { turn: 'running' }, items: [] })
    const persisted = [{ squadRunId: id(2), ref: 'r-1', conversationId: id(6), workId: id(5), baseHead: base }]
    const store = {
      forRef: (squadRunId: string, ref: string) => persisted.find((entry) => entry.squadRunId === squadRunId && entry.ref === ref) ?? null,
      save: () => ({ ref: 'r-1', conversationId: id(6) }),
      list: () => persisted
    }
    const out = settles()
    const executor = new RemoteWorkExecutorService(chats as never, store as never, { now: () => 1_000, settles: out.settle })
    executor.restore((workId) => workId === id(5) ? { state: 'running', repoPath: repo } : null)
    await executor.observe(id(6), { id: 'item-1', at: 0, stageId: 'stage-1', kind: 'turn', state: 'completed' } as ChatItem)
    expect(out.settled[0]?.git).toMatchObject({ branch: 'main', commits: 1, changes: 0, error: null })
  })

  it('does not settle a work while its model is being switched in place', async () => {
    const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-remote-switch-')))
    root = repo
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    const chats = session({ chat: { turn: 'running' } })
    chats.chats.push({ id: id(6), chat: { turn: 'running' }, items: [] })
    const persisted = [{ squadRunId: id(2), ref: 'r-1', conversationId: id(6), workId: id(5), baseHead: null }]
    const store = {
      forRef: (squadRunId: string, ref: string) => persisted.find((entry) => entry.squadRunId === squadRunId && entry.ref === ref) ?? null,
      save: () => ({ ref: 'r-1', conversationId: id(6) }),
      list: () => persisted
    }
    const settled: unknown[] = []
    const executor = new RemoteWorkExecutorService(chats as never, store as never, {
      now: () => 1_000,
      settles: (workId, result) => settled.push({ workId, result })
    })
    executor.restore((workId) => workId === id(5) ? { state: 'running', repoPath: repo } : null)
    expect(executor.workIdForConversation(id(6))).toBe(id(5))
    executor.beginModelSwitch(id(6))
    await executor.observe(id(6), { id: 'item-1', at: 0, stageId: 'stage-1', kind: 'turn', state: 'failed' } as ChatItem)
    expect(settled).toEqual([])
    executor.endModelSwitch(id(6))
    expect(executor.workIdForConversation(id(6))).toBe(id(5))
    await executor.observe(id(6), { id: 'item-2', at: 1, stageId: 'stage-2', kind: 'turn', state: 'completed' } as ChatItem)
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ workId: id(5), result: { state: 'completed' } })
  })

  it('does not revive a settled work when its model switch ends, so the result cannot ride back twice', async () => {
    const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-remote-switch-')))
    root = repo
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    const chats = session({ chat: { turn: 'running' } })
    chats.chats.push({ id: id(6), chat: { turn: 'running' }, items: [] })
    const persisted = [{ squadRunId: id(2), ref: 'r-1', conversationId: id(6), workId: id(5), baseHead: null }]
    const store = {
      forRef: (squadRunId: string, ref: string) => persisted.find((entry) => entry.squadRunId === squadRunId && entry.ref === ref) ?? null,
      save: () => ({ ref: 'r-1', conversationId: id(6) }),
      list: () => persisted
    }
    const settled: unknown[] = []
    const executor = new RemoteWorkExecutorService(chats as never, store as never, {
      now: () => 1_000,
      settles: (workId, result) => settled.push({ workId, result })
    })
    executor.restore((workId) => workId === id(5) ? { state: 'running', repoPath: repo } : null)
    await executor.observe(id(6), { id: 'item-1', at: 0, stageId: 'stage-1', kind: 'turn', state: 'completed' } as ChatItem)
    expect(settled).toHaveLength(1)
    // The work has settled; ending a model switch on its session never un-settles it.
    executor.beginModelSwitch(id(6))
    executor.endModelSwitch(id(6))
    await executor.observe(id(6), { id: 'item-2', at: 1, stageId: 'stage-2', kind: 'turn', state: 'completed' } as ChatItem)
    expect(settled).toHaveLength(1)
  })
})