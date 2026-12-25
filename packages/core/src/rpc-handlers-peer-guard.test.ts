import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { fakeChatDaemon, forgetTestChats } from './fake-chat-agent'
import { PeerAuditStore } from './peer-audit-store'
import { PeerConnectionGuard } from './peer-connection-guard'
import { PeerService } from './peer-service'
import { PeerStore } from './peer-store'
import { ProjectRegistry } from './project-registry'
import { Rejection } from './rejection'
import { RemoteWorkService } from './remote-work-service'
import { RemoteWorkStore } from './remote-work-store'
import { createRpcHandlers } from './rpc-handlers'
import type { RpcHandlers } from './rpc-server'
import { SourceService } from './source-service'
import { SquadService } from './squad-service'
import { SquadStore } from './squad-store'
import { TaskService } from './task-service'
import { TaskStore } from './task-store'
import { WorktreeService } from './worktree-service'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`

// The guard's mount point (docs/PRD 跨主机智能体团队, FR-07/FR-10): every cross-host call a paired
// node makes passes through PeerConnectionGuard before its handler runs, so the per-minute ceiling
// and the replay check bite on the wire, and every refusal rides into the audit trail. Without a
// guard wired (feature off, or hub not assembled) the calls behave as before.
describe('cross-host calls through PeerConnectionGuard', () => {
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
  let guard: PeerConnectionGuard
  let taskService: TaskService
  let chats: ConversationService
  let worktrees: WorktreeService
  let sources: SourceService
  let attachments: AttachmentStore
  let squads: SquadService
  let peerId: string
  const daemon = fakeChatDaemon()

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-peer-guard-')))
    db = path.join(root, 'antumi.db')
    now = 1_700_000_000_000
    mkdirSync(path.join(root, 'attachments'), { recursive: true })
    attachments = new AttachmentStore(path.join(root, 'attachments'))
    tasks = new TaskStore(db)
    chatsStore = new ConversationStore(db)
    projects = new ProjectRegistry(db)
    squadStore = new SquadStore(db)
    peerStore = new PeerStore(db, () => now)
    worksStore = new RemoteWorkStore(db, () => now)
    auditStore = new PeerAuditStore(db, undefined, () => now)
    peers = new PeerService(peerStore, auditStore, () => now)
    remoteWorks = new RemoteWorkService(worksStore, peerStore, auditStore, { now: () => now })
    // The ceiling is 2 per minute: two calls pass, the third is refused.
    guard = new PeerConnectionGuard(peerStore, auditStore, { now: () => now, rateLimit: 2 })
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
    // The declared project a dispatch may take (HC-02): a git checkout this node has offered via
    // projects.list, so the executor infers it when the dispatch names no repository.
    const repo = path.join(root, 'declared')
    mkdirSync(repo, { recursive: true })
    await new Promise<void>((done, fail) => execFile('git', ['init', '-q', repo], (error) => error ? fail(error) : done()))
    projects.remember([repo])

    // One paired peer to call from.
    const peer = peers.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    peers.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    peerId = peer.id
  })

  afterEach(async () => {
    forgetTestChats(chats)
    await squads.close()
    peerStore.close()
    worksStore.close()
    auditStore.close()
    projects.close()
    chatsStore.close()
    tasks.close()
    rmSync(root, { recursive: true, force: true })
  })

  // Positional args in createRpcHandlers order: 1–10 required, 11–24 optional-but-dereferenced,
  // 25–58 the 34 optional params from squads to configTransfer, then the cross-host tail
  // peers(59), remoteWorks(60), teamSync(61), pluginParts(62), webhooks(63), forward(64) — and the
  // guard is the 65th (peerGuard), which does not exist yet: that is the failing part.
  const handlers = (withGuard: boolean): RpcHandlers => createRpcHandlers(
    // 1–10: service, conversations, projects, gitFavorites, sessions, usage, sources, attachments, terminals, worktrees
    taskService, chats, projects,
    undefined!, undefined!, undefined!, sources, { store: attachments, uploads: undefined! }, undefined!, worktrees,
    // 11–24: browser … wire, gitChanged
    undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
    undefined!, undefined!, undefined!, undefined!,
    // 25–58: squads(25) … configTransfer(58), 33 more optional params after squads
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined,
    // 59–64: peers, remoteWorks, teamSync, pluginParts, webhooks, forward
    peers, remoteWorks, undefined, undefined, undefined, undefined,
    // 65: peerGuard — the failing part: the parameter does not exist yet
    withGuard ? guard : undefined
  )

  // A connection claimed as the paired peer's (system.hello ran claim already): the guard reads
  // peerId and direction from it. Built per call so it reads the peerId the beforeEach set.
  const claimedConnection = () => ({
    attached: new Set<string>(), watching: new Set<string>(), browsing: new Set<string>(),
    wiring: new Set<string>(), usageKinds: new Set<string>(),
    peer: { peerId, direction: 'initiator' as const, nodeId: 'node-b' },
    notify() {}, onClose: () => () => {}
  }) as never

  // A dispatch call from the paired peer's side (initiator pushing work in). Refs are distinct so
  // the replay guard and the rate ceiling are tested separately.
  const dispatch = async (h: RpcHandlers, ref = 'r-1') => h['remoteWorks.dispatch'](
    { squadRunId: id(1), memberId: id(2), peerId, ref, instruction: 'go', capability: 'develop' },
    claimedConnection()
  )

  it('runs the guard on a cross-host call and lets a paired peer through', async () => {
    const h = handlers(true)
    await expect(dispatch(h)).resolves.toMatchObject({ state: 'running' })
    // The guard saw the call; a clean call leaves no guard-specific record (the dispatch itself
    // trails remote_work_dispatched, which is the service's, not the guard's).
    expect(auditStore.list({ peerId, kind: 'rate_limited' })).toHaveLength(0)
    expect(auditStore.list({ peerId, kind: 'replay_refused' })).toHaveLength(0)
  })

  it('refuses a call past the per-minute ceiling and records it (FR-10)', async () => {
    const h = handlers(true)
    // The ceiling is 2 per minute: two calls pass, the third is refused.
    await expect(dispatch(h, 'r-1')).resolves.toMatchObject({ state: 'running' })
    await expect(dispatch(h, 'r-2')).resolves.toMatchObject({ state: 'running' })
    await expect(dispatch(h, 'r-3')).rejects.toMatchObject({ reason: 'rate-limited' })
    expect(auditStore.list({ kind: 'rate_limited', peerId })).toHaveLength(1)
  })

  it('lets a call through when no guard is wired, as before the mount', async () => {
    const h = handlers(false)
    // Without a guard the call path never touches the ceiling: three calls pass.
    await expect(dispatch(h, 'r-1')).resolves.toMatchObject({ state: 'running' })
    await expect(dispatch(h, 'r-2')).resolves.toMatchObject({ state: 'running' })
    await expect(dispatch(h, 'r-3')).resolves.toMatchObject({ state: 'running' })
    expect(auditStore.list({ peerId, kind: 'rate_limited' })).toHaveLength(0)
    expect(auditStore.list({ peerId, kind: 'replay_refused' })).toHaveLength(0)
  })

  it('rejects a channel whose claimed node id differs from the pairing record (FR-10)', async () => {
    const h = handlers(true)
    const wrongNode = {
      attached: new Set<string>(), watching: new Set<string>(), browsing: new Set<string>(),
      wiring: new Set<string>(), usageKinds: new Set<string>(),
      peer: { peerId, direction: 'initiator' as const, nodeId: 'node-intruder' },
      notify() {}, onClose: () => () => {}
    } as never
    await expect(h['remoteWorks.dispatch'](
      { squadRunId: id(1), memberId: id(2), peerId, ref: 'r-1', instruction: 'go', capability: 'develop' },
      wrongNode
    )).rejects.toMatchObject({ reason: 'node-id-mismatch' })
    expect(auditStore.list({ peerId, kind: 'node_id_mismatch' })).toHaveLength(1)
  })
})