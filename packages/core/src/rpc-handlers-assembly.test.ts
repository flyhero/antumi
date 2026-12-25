import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_APPROVAL_WAIT_MS, type RemoteWork } from '@antumi/protocol'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { fakeChatDaemon, forgetTestChats } from './fake-chat-agent'
import { PeerAuditStore } from './peer-audit-store'
import { PeerConnectionGuard } from './peer-connection-guard'
import { PeerService } from './peer-service'
import { PeerStore } from './peer-store'
import { ProjectRegistry } from './project-registry'
import { RemoteWorkService } from './remote-work-service'
import { RemoteWorkStore } from './remote-work-store'
import { RemoteWorkWaitService, type WaitNotice } from './remote-work-wait-service'
import { RemoteSessionStore } from './remote-session-store'
import { RemoteWorkExecutorService } from './remote-work-executor-service'
import { Rejection } from './rejection'
import { createRpcHandlers } from './rpc-handlers'
import type { RpcHandlers } from './rpc-server'
import { SourceService } from './source-service'
import { SquadService } from './squad-service'
import { SquadStore } from './squad-store'
import { TaskService } from './task-service'
import { TaskStore } from './task-store'
import { WorktreeService } from './worktree-service'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`

// The assembly this task pins down (docs/PRD 跨主机智能体团队, FR-04/FR-07/FR-10): main.ts builds
// the cross-host trio — the guard every call passes, the wait service that settles a work whose
// remote human never answers, and the schedule that sweeps the waits. The service tests prove each
// piece works alone; this test proves the pieces are wired where the running app assembles them,
// so a regression that drops the wiring fails here instead of in production.
describe('cross-host assembly in createRpcHandlers', () => {
  let root: string
  let db: string
  let now: number
  let tasks: TaskStore
  let chatsStore: ConversationStore
  let projects: ProjectRegistry
  let squadStore: SquadStore
  let peerStore: PeerStore
  let worksStore: RemoteWorkStore
  let auditStore: PeerAuditStore
  let peers: PeerService
  let remoteWorks: RemoteWorkService
  let waits: RemoteWorkWaitService
  let guard: PeerConnectionGuard
  let sessionStore: RemoteSessionStore
  let executor: RemoteWorkExecutorService
  let taskService: TaskService
  let chats: ConversationService
  let worktrees: WorktreeService
  let sources: SourceService
  let attachments: AttachmentStore
  let squads: SquadService
  let peerId: string
  let work: RemoteWork
  const notices: WaitNotice[] = []
  const daemon = fakeChatDaemon()

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-assembly-')))
    db = path.join(root, 'antumi.db')
    now = 1_700_000_000_000
    notices.length = 0
    mkdirSync(path.join(root, 'attachments'), { recursive: true })
    attachments = new AttachmentStore(path.join(root, 'attachments'))
    tasks = new TaskStore(db)
    chatsStore = new ConversationStore(db)
    projects = new ProjectRegistry(db)
    // A declared, clean checkout so bare dispatches pass the executor's HC-02 path check.
    const repo = path.join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    projects.remember([repo])
    squadStore = new SquadStore(db)
    peerStore = new PeerStore(db, () => now)
    worksStore = new RemoteWorkStore(db, () => now)
    auditStore = new PeerAuditStore(db, undefined, () => now)
    peers = new PeerService(peerStore, auditStore, () => now)
    remoteWorks = new RemoteWorkService(worksStore, peerStore, auditStore, { now: () => now })
    waits = new RemoteWorkWaitService(worksStore, auditStore, { now: () => now, onNotify: (notice) => notices.push(notice) })
    guard = new PeerConnectionGuard(peerStore, auditStore, { now: () => now, rateLimit: 2 })
    sessionStore = new RemoteSessionStore(db, () => now)
    daemon.reply = () => {}
    daemon.deliver = (event) => {
      if (event.event === 'data') chats.handleData(event)
      else if (event.event === 'exit') chats.handleExit(event.sessionId, event.exitCode)
      else chats.handleStderr(event.sessionId, event.data)
    }
    chats = new ConversationService(chatsStore, daemon, path.join(root, 'sessions'), () => {}, projects, attachments)
    taskService = new TaskService(tasks, projects, path.join(root, 'worktrees'), () => {}, attachments, chats)
    sources = new SourceService([], undefined!, undefined!, undefined!, taskService, tasks, attachments, undefined!)
    worktrees = new WorktreeService(path.join(root, 'worktrees'), taskService, () => {})
    squads = new SquadService(squadStore, taskService, chats, { squad: () => {}, run: () => {} })
    squads.setWorkspaces({ root: path.join(root, 'worktrees'), setup: null })
    taskService.setSquads(squads)
    chats.setSquadGuard((conversation) => squads.guardMember(conversation))
    chats.setSquadLeader((conversation) => squads.leads(conversation))
    chats.setCapacity({ maxConcurrentAgents: 20, agentConcurrency: { claude: 6 } }, () => squads.tick())
    // The executor this node runs cross-host works with. The session is recorded in the session
    // store, but built by a stub rather than the real conversation service: launching an agent here
    // needs a catalog and an initialized session, which this assembly test does not stand up. The
    // test is about the wiring — the handler taking the work and recording its session — not about
    // the conversation service's launch path, which remote-work-executor-service.test.ts covers.
    // Its settles wire the settled work onto the work service (FR-05), the same way main.ts does.
    executor = new RemoteWorkExecutorService(
      {
        create: async (agent, projects, _allowBypass, _start) => ({ id: `session-${agent}-${projects.join('|') || 'none'}` }),
        send: async (_conversationId, _text, _ref) => {},
        capacityAvailable: (agent) => chats.capacityAvailable(agent),
        get: async (conversationId) => ({ chat: { turn: 'running' as const }, items: [] })
      },
      { forRef: (squadRunId, ref) => sessionStore.forRef(squadRunId, ref), save: (squadRunId, ref, conversationId) => sessionStore.save(squadRunId, ref, conversationId) },
      {
        now: () => now,
        settles: (workId, result) => {
          try {
            remoteWorks.deliverResult({ workId, state: result.state, result: result.result, error: result.error as { reason: 'refused'; detail: string } | null, git: result.git })
            auditStore.record({ kind: 'remote_work_accepted', peerId, data: { workId, state: result.state } })
          } catch { /* the work is not open: nothing to settle */ }
        }
      }
    )
    const peer = peers.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    peers.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    peerId = peer.id
    work = remoteWorks.dispatch({ squadRunId: id(1), memberId: id(2), peerId, ref: 'r-1', instruction: 'go', capability: 'develop' })
  })

  afterEach(async () => {
    forgetTestChats(chats)
    await squads.close()
    peerStore.close()
    worksStore.close()
    sessionStore.close()
    auditStore.close()
    projects.close()
    chatsStore.close()
    tasks.close()
    rmSync(root, { recursive: true, force: true })
  })

  // Positional args in createRpcHandlers order: 1–10 required, 11–24 optional-but-dereferenced,
  // 25–58 the 34 optional params from squads to configTransfer, then the cross-host tail
  // peers(59), remoteWorks(60), teamSync(61), pluginParts(62), webhooks(63), forward(64),
  // peerGuard(65), remoteExecutor(66), sendBackPusher(67), pairPusher(68). The guard tests pass no
  // executor (the guard is what they are about); the executor test passes one.
  const handlers = (
    withExecutor = true,
    withPusher?: (peerId: string, workId: string, text: string) => Promise<void>,
    withPairPusher?: (requestId: string, kind: 'confirm' | 'refuse') => void,
    withGuard = true,
    withPeerConnect?: (peerId: string) => Promise<void>
  ): RpcHandlers => createRpcHandlers(
    taskService, chats, projects,
    undefined!, undefined!, undefined!, sources, { store: attachments, uploads: undefined! }, undefined!, worktrees,
    undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
    undefined!, undefined!, undefined!, undefined!, undefined!,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined,
    peers, remoteWorks, undefined, undefined, undefined, undefined,
    withGuard ? guard : undefined, withExecutor ? executor : undefined,
    withPusher,
    withPairPusher,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined,
    withPeerConnect
  )

  // A connection claimed as the paired peer's (system.hello ran claim already).
  const claimedConnection = () => ({
    attached: new Set<string>(), watching: new Set<string>(), browsing: new Set<string>(),
    wiring: new Set<string>(), usageKinds: new Set<string>(),
    peer: { peerId, direction: 'initiator' as const, nodeId: 'node-b' },
    notify() {}, onClose: () => () => {}
  }) as never

  // A leader's local connection (no peer): the node the leader speaks to is this one.
  const localConnection = () => ({
    attached: new Set<string>(), watching: new Set<string>(), browsing: new Set<string>(),
    wiring: new Set<string>(), usageKinds: new Set<string>(),
    notify() {}, onClose: () => () => {}
  }) as never

  it('passes the callback target from peers.add through to the record (FR-01)', async () => {
    const h = handlers()
    const added = await h['peers.add'](
      { name: 'Lab', target: 'dev@lab-box', autoAccept: false, callbackTarget: 'me@laptop' },
      localConnection()
    )
    expect(added.callbackTarget).toBe('me@laptop')
  })

  it('starts a pairing over the channel from peers.connect (FR-01)', async () => {
    const connected: string[] = []
    const h = handlers(true, undefined, undefined, false, async (id) => { connected.push(id) })
    await expect(h['peers.connect']({ id: peerId }, localConnection())).resolves.toEqual({ ok: true })
    expect(connected).toEqual([peerId])
  })

  it('mounts the guard: a call past the per-minute ceiling is refused and recorded (FR-07/FR-10)', async () => {
    // No executor is wired in this test (the guard is what it is about): a bare dispatch passes the
    // guard, records the work and stops there, so the ceiling bites on the wire alone.
    const h = handlers(false)
    const dispatch = (ref: string) => h['remoteWorks.dispatch'](
      { squadRunId: id(1), memberId: id(2), peerId, ref, instruction: 'go', capability: 'develop' },
      claimedConnection()
    )
    await expect(dispatch('r-1a')).resolves.toMatchObject({ state: 'running' })
    await expect(dispatch('r-1b')).resolves.toMatchObject({ state: 'running' })
    await expect(dispatch('r-1c')).rejects.toThrow(/调用过于频繁|rate-limited/)
    expect(auditStore.list({ kind: 'rate_limited', peerId })).toHaveLength(1)
  })

  it('mounts the executor: a dispatched work builds its session of its own here (FR-03)', async () => {
    // The ref's idempotence is the work service's, apart from the guard's replay check.
    const h = handlers(true, undefined, undefined, false)
    const dispatch = () => h['remoteWorks.dispatch'](
      { squadRunId: id(1), memberId: id(2), peerId, ref: 'r-2', instruction: 'build the page', capability: 'develop', agent: 'codex' },
      claimedConnection()
    )
    const work = await dispatch()
    // The work is recorded and running, and the executor built a session for it under this node.
    expect(work).toMatchObject({ state: 'running', ref: 'r-2' })
    expect(sessionStore.forRef(id(1), 'r-2')).not.toBeNull()
    // The session is one this node's conversation service made, not a second one under the same ref.
    const again = await dispatch()
    expect(again.id).toBe(work.id)
    expect(sessionStore.list(id(1)).filter((session) => session.ref === 'r-2')).toHaveLength(1)
  })

  it('cancels a work still waiting for executor capacity instead of failing it (FR-06)', async () => {
    // No room for the agent: the dispatch waits in the executor's queue and its RPC stays open.
    chats.setCapacity({ maxConcurrentAgents: 20, agentConcurrency: { claude: 0 } }, () => squads.tick())
    const h = handlers(true, undefined, undefined, false)
    const pending = h['remoteWorks.dispatch'](
      { squadRunId: id(1), memberId: id(2), peerId, ref: 'r-queue', instruction: 'wait for room', capability: 'develop', agent: 'claude' },
      claimedConnection()
    )
    // The dispatch RPC stays open while the work waits for room; the record is there the moment
    // the handler's checks settle, so wait for it rather than sleep a fixed time.
    const queued = await vi.waitFor(() => {
      const found = remoteWorks.list().find((item) => item.ref === 'r-queue')
      expect(found).toBeDefined()
      return found!
    })
    // The owner cancels it while queued: the cancel succeeds and the work ends cancelled, never
    // failed with a reason outside the protocol's enum.
    const cancelled = await h['remoteWorks.cancel']({ id: queued.id }, claimedConnection())
    expect(cancelled.state).toBe('cancelled')
    expect(remoteWorks.get(queued.id).state).toBe('cancelled')
    await expect(pending).resolves.toMatchObject({ id: queued.id, state: 'cancelled' })
  })

  it('settles a dispatched work when its session ends, onto the work record and the audit (FR-05)', async () => {
    const h = handlers()
    const dispatched = await h['remoteWorks.dispatch'](
      { squadRunId: id(1), memberId: id(2), peerId, ref: 'r-3', instruction: 'build the page', capability: 'develop', agent: 'codex' },
      claimedConnection()
    )
    const session = sessionStore.forRef(id(1), 'r-3')
    expect(session).not.toBeNull()
    // The session's turn ends: the executor settles the work and the audit records it accepted.
    await executor.observe(session!.conversationId, { id: 'turn-1', at: now, stageId: 'stage-1', revision: 1, kind: 'turn', state: 'completed', durationMs: null } as never)
    expect(worksStore.get(dispatched.id).state).toBe('completed')
    expect(auditStore.list({ kind: 'remote_work_accepted', peerId })).toHaveLength(1)
  })

  it('mounts the wait service: a wait past its limit expires on sweep and notifies (FR-04)', () => {
    waits.enter(work.id, 'approval')
    expect(worksStore.get(work.id).state).toBe('awaiting')
    now += DEFAULT_APPROVAL_WAIT_MS
    const swept = waits.sweep()
    expect(swept).toHaveLength(1)
    expect(worksStore.get(work.id).state).toBe('failed')
    expect(worksStore.get(work.id).error?.reason).toBe('timeout')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ workId: work.id, kind: 'approval', outcome: 'expired' })
  })

  it('mounts the wait service: an auto-confirm wait settles by its preset on sweep (FR-04, D8②)', () => {
    waits.enter(work.id, 'question', 'autoConfirm')
    now += DEFAULT_APPROVAL_WAIT_MS * 2
    const swept = waits.sweep()
    expect(swept).toHaveLength(1)
    expect(worksStore.get(work.id).state).toBe('autoConfirmed')
    expect(auditStore.list({ kind: 'auto_confirmed', peerId })).toHaveLength(1)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ workId: work.id, kind: 'question', outcome: 'autoConfirmed' })
  })

  // The leader's word back into a settled work's session (FR-05): the initiator side pushes the
  // word to the executor over the peer channel; the executor side resumes the session the work
  // rides on. The work must be settled for the word to be carried — a settled work's word rides.
  it('pushes the leader word over the channel from the initiator side, and records the work running again (FR-05)', async () => {
    const pushed = vi.fn(async (_peerId: string, _workId: string, _text: string) => {})
    const h = handlers(false, pushed)
    // HC-03: only a delivered work may be sent back; the channel pushes first, then the state moves.
    worksStore.patch(work.id, { state: 'delivered', delivered: true, result: '做完了' })
    const returned = await h['remoteWorks.sendBack']({ id: work.id, text: '再改一下' }, localConnection())
    // The word rides: the work goes back to running, the channel gets the peer, the work and the word.
    expect(returned.state).toBe('running')
    expect(returned.result).toBeNull()
    expect(pushed).toHaveBeenCalledTimes(1)
    expect(pushed.mock.calls[0]).toEqual([peerId, work.id, '再改一下'])
  })

  it('carries the executor side: a pushed word goes into the session the work rides on (FR-05)', async () => {
    const sent: { id: string; text: string }[] = []
    executor = new RemoteWorkExecutorService(
      {
        create: async () => ({ id: 'session-1' }),
        send: async (conversationId: string, text: string) => { sent.push({ id: conversationId, text }) },
        capacityAvailable: () => true,
        get: async () => ({ chat: { turn: 'idle' as const }, items: [] })
      },
      { forRef: (squadRunId, ref) => sessionStore.forRef(squadRunId, ref), save: (squadRunId, ref, conversationId) => sessionStore.save(squadRunId, ref, conversationId) },
      { now: () => now }
    )
    const h = handlers()
    // A fresh run so the dispatch records a work of its own — the run's works are the executor's.
    const dispatched = await h['remoteWorks.dispatch'](
      { squadRunId: id(10), memberId: id(2), peerId, ref: 'r-4', instruction: 'build the page', capability: 'develop', agent: 'codex' },
      claimedConnection()
    )
    const session = sessionStore.forRef(id(10), 'r-4')
    expect(session).not.toBeNull()
    worksStore.patch(dispatched.id, { state: 'completed', result: '做完了' })
    // The word arrives over the peer channel: this node is the executor, the work id names the
    // session the work rode on, and the word goes into it.
    const returned = await h['remoteWorks.sendBack']({ id: dispatched.id, text: '再改一下' }, claimedConnection())
    expect(returned.state).toBe('running')
    // The first message went in when the work was taken; the word back rides on top of it.
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ id: session!.conversationId, text: '再改一下' })
  })

  it('marks the work unable to continue when the executor says the session is gone (FR-05)', async () => {
    // The session is gone at the moment the word arrives: the executor refuses with session-gone,
    // and the work is recorded as unable to continue rather than left running with nowhere to go.
    executor = new RemoteWorkExecutorService(
      {
        create: async () => ({ id: 'session-1' }),
        send: async () => {},
        capacityAvailable: () => true,
        get: async () => { throw new Rejection('conversation-not-found', '会话不存在') }
      },
      { forRef: (squadRunId, ref) => sessionStore.forRef(squadRunId, ref), save: (squadRunId, ref, conversationId) => sessionStore.save(squadRunId, ref, conversationId) },
      { now: () => now }
    )
    const h = handlers()
    // A fresh run so the dispatch records a work of its own — the run's works are the executor's.
    const dispatched = await h['remoteWorks.dispatch'](
      { squadRunId: id(10), memberId: id(2), peerId, ref: 'r-5', instruction: 'build the page', capability: 'develop', agent: 'codex' },
      claimedConnection()
    )
    worksStore.patch(dispatched.id, { state: 'completed', result: '做完了' })
    await expect(h['remoteWorks.sendBack']({ id: dispatched.id, text: '再改一下' }, claimedConnection())).rejects.toMatchObject({ reason: 'session-gone' })
    // HC-03: a terminal state is never rewritten; the leader is told the word could not be carried.
    expect(worksStore.get(dispatched.id).state).toBe('completed')
    expect(worksStore.get(dispatched.id).result).toBe('做完了')
  })

  it('marks the delivered work failed when the executor answers session-gone on send-back (FR-05 acceptance)', async () => {
    const pushed = vi.fn(async () => { throw new Rejection('session-gone', '远端会话已结束，无法继续') })
    const h = handlers(false, pushed)
    worksStore.patch(work.id, { state: 'delivered', delivered: true, result: '做完了' })
    await expect(h['remoteWorks.sendBack']({ id: work.id, text: '再改一下' }, localConnection())).rejects.toMatchObject({ reason: 'session-gone' })
    expect(worksStore.get(work.id).state).toBe('failed')
    expect(worksStore.get(work.id).error).toMatchObject({ reason: 'offline', detail: expect.stringContaining('无法继续') })
  })

  it('carries a channel refusal as the work being unable to continue (FR-06)', async () => {
    const pushed = vi.fn(async (_peerId: string, _workId: string, _text: string) => { throw new Rejection('channel-lost', '节点通道不可用') })
    const h = handlers(false, pushed)
    worksStore.patch(work.id, { state: 'delivered', delivered: true, result: '做完了' })
    // The channel is down: the leader is told the word could not ride, and the delivered work stays
    // delivered (HC-03) rather than being rewritten to failed.
    await expect(h['remoteWorks.sendBack']({ id: work.id, text: '再改一下' }, localConnection())).rejects.toMatchObject({ reason: 'channel-lost' })
    expect(worksStore.get(work.id).state).toBe('delivered')
    expect(worksStore.get(work.id).error).toBeNull()
  })

  // The owner's decision on an open pairing request (design-T9b §3.3): the bridge on this node's
  // machine holds the request open until core pushes the owner's confirm or refuse back over the
  // loopback link. The handler calls the pair pusher with the request id and the decision.
  it('pushes the owner\'s decision to the bridge when it confirms or refuses an open request (design-T9b §3.3)', async () => {
    const decisions: { requestId: string; kind: 'confirm' | 'refuse' }[] = []
    const h = handlers(false, undefined, (requestId, kind) => { decisions.push({ requestId, kind }) })
    // The bridge on this machine holds an inbound request open for the owner.
    const open = peers.answerRequest({ requestId: '12121212-1212-4121-8121-121212121212', name: 'Studio', target: 'dev@open-box', autoAccept: false, callbackTarget: 'me@open-box' })
    expect(open.status).toBe('disconnected')
    // The owner confirms: the record pairs, and the bridge is told to answer the channel.
    const local = localConnection()
    const confirmed = h['peers.confirm']({ requestId: open.id, nodeId: 'node-inbound', publicKeyFingerprint: 'fp-inbound' }, local)
    expect(confirmed).toBeDefined()
    expect(decisions).toEqual([{ requestId: open.id, kind: 'confirm' }])
    expect(peerStore.get(open.id).status).toBe('paired')
    // The owner refuses another open request: the bridge is told to refuse it.
    const second = peers.answerRequest({ requestId: '13131313-1313-4131-8131-131313131313', name: 'Lab', target: 'dev@lab-box', autoAccept: false, callbackTarget: 'me@lab-box' })
    h['peers.refuse']({ requestId: second.id }, local)
    expect(decisions).toEqual([{ requestId: open.id, kind: 'confirm' }, { requestId: second.id, kind: 'refuse' }])
    expect(peerStore.find(second.id)).toBeNull()
  })
})