import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Environment, type RemoteWork, type SquadRun, type SquadWork } from '@antumi/protocol'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { fakeChatDaemon, forgetTestChats } from './fake-chat-agent'
import { PeerAuditStore } from './peer-audit-store'
import { PeerConnectionGuard } from './peer-connection-guard'
import { PeerService } from './peer-service'
import { PeerStore } from './peer-store'
import { ProjectRegistry } from './project-registry'
import { PeerProjectStore } from './peer-projects'
import { Rejection } from './rejection'
import type { Connection } from './rpc-server'
import { RemoteWorkService } from './remote-work-service'
import { RemoteWorkStore } from './remote-work-store'
import type { RemoteWorkExecutorService } from './remote-work-executor-service'
import { createRpcHandlers, type CrossHostWaitHooks, type RemoteWorkForwarder } from './rpc-handlers'
import { RemoteWorkSettingsStore } from './remote-work-settings'
import { RemoteWorkWaitStore } from './remote-work-wait-store'
import { RemoteWorkWaitService } from './remote-work-wait-service'
import { SourceService } from './source-service'
import { SquadService } from './squad-service'
import { SquadStore } from './squad-store'
import { TaskService } from './task-service'
import { TaskStore } from './task-store'
import { WorktreeService } from './worktree-service'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`

// The squads.dispatch reroute (docs/PRD 跨主机智能体团队 §7, FR-02/FR-03): a member bound to
// another node never enters this node's local queue — its work leaves through the forwarder and the
// leader's RPC waits on the recorded cross-host work; a local member keeps the local path untouched.
describe('squads.dispatch cross-host reroute', () => {
  let root: string
  let db: string
  let now: number
  let tasks: TaskStore
  let chatsStore: ConversationStore
  let projects: ProjectRegistry
  let squads: SquadService
  let squadStore: SquadStore
  let taskService: TaskService
  let chats: ConversationService
  let worktrees: WorktreeService
  let peerStore: PeerStore
  let peerService: PeerService
  let peerGuard: PeerConnectionGuard
  let worksStore: RemoteWorkStore
  let auditStore: PeerAuditStore
  let remoteWorks: RemoteWorkService
  let forwarded: { peerId: string; fields: Record<string, unknown> }[]
  let forward: ReturnType<typeof vi.fn<RemoteWorkForwarder>>
  let taskId: string
  let attachments: AttachmentStore
  let sources: SourceService
  const daemon = fakeChatDaemon()
  const localDispatch = vi.spyOn(SquadService.prototype, 'dispatch')

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-rpc-remote-')))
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
    peerService = new PeerService(peerStore, auditStore, () => now)
    peerGuard = new PeerConnectionGuard(peerStore, auditStore, { now: () => now })
    remoteWorks = new RemoteWorkService(worksStore, peerStore, auditStore, { now: () => now })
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
    forwarded = []
    forward = vi.fn(async (peerId: string, fields: Record<string, unknown>) => {
      forwarded.push({ peerId, fields })
      // A real forwarder dials the peer and lets the executor record the work on ITS node. It must
      // not record here: the initiator records its own copy after the forward resolves. Returning
      // a RemoteWork shaped with the carried id mimics the executor echoing the shared work id.
      const at = now
      const echoed: RemoteWork = {
        id: fields.workId as string, squadRunId: fields.squadRunId as string,
        memberId: fields.memberId as string, peerId, ref: fields.ref as string,
        state: 'running', instruction: fields.instruction as string,
        capability: fields.capability as RemoteWork['capability'], agent: fields.agent as RemoteWork['agent'],
        retryOf: null, attempts: 1, result: null, error: null, git: null,
        delivered: false, createdAt: at, updatedAt: at
      }
      return echoed
    })
    // One paired peer to send to, one local member id.
    const peer = peerService.add({ name: 'Studio', target: 'dev@my-box', autoAccept: false })
    peerService.confirm({ requestId: peer.id, nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
    const squad = await squads.create({
      name: 'Delivery',
      leaderId: id(1),
      instructions: 'Review before submitting.',
      members: [
        { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly', role: 'coordinate' },
        { id: id(2), name: 'Remote build', agent: 'claude', capability: 'develop', role: 'implement', nodeId: peer.id },
        { id: id(3), name: 'Local build', agent: 'claude', capability: 'develop', role: 'implement' }
      ]
    })
    const repo = path.join(root, 'project')
    mkdirSync(repo)
    taskId = taskService.create({ title: 'Feature', details: 'Acceptance criteria', repos: [repo], squadId: squad.id }).id
    localDispatch.mockClear()
    await taskService.start(taskId, false, undefined, { permissionMode: 'ask' })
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
    localDispatch.mockClear()
  })

  const leaderId = (): string => taskService.get(taskId).conversationId!
  // Positional args in createRpcHandlers order: service, conversations, projects, gitFavorites,
  // sessions, usage, sources, attachments, terminals, worktrees(10), then browser..wire, gitChanged,
  // squads(24), ... the cross-host tail peers, remoteWorks, teamSync, pluginParts, webhooks, and the
  // forwarder (63rd, added in task #15).
  const handlers = (withForwarder: boolean, withGuard = false, cancelPusher?: (peerId: string, workId: string) => Promise<void>, waitHooks?: CrossHostWaitHooks, peerProjects?: (peerId: string) => Promise<string[]>, peerEnvironment?: (peerId: string) => Promise<Environment>, remoteExecutor?: RemoteWorkExecutorService, onPeerRemoved?: (peerId: string, nodeId: string | null) => Promise<void>, peerProjectStore?: PeerProjectStore, peerRepoClone?: (repo: { repoUrl: string; path: string }) => Promise<void>) => createRpcHandlers(
    taskService, chats, projects,
    undefined!, undefined!, undefined!, sources, { store: attachments, uploads: undefined! }, undefined!, worktrees,
    undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
    undefined!, undefined!, undefined!, undefined!, undefined!, squads,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, peerService,
    remoteWorks, undefined, undefined, undefined,
    withForwarder ? forward : undefined,
    withGuard ? peerGuard : undefined,
    remoteExecutor, undefined, undefined, undefined, undefined, cancelPusher,
    waitHooks, onPeerRemoved, undefined, undefined, peerProjects, peerEnvironment, undefined, undefined, undefined, peerProjectStore, peerRepoClone
  )
  const dispatch = async (memberId: string) => handlers(true)['squads.dispatch'](
    { id: leaderId(), memberId, instruction: 'Do this part and report validation', capability: 'develop' },
    { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} }
  )

  it('sends a remote member\'s work through the forwarder and never through the local queue', async () => {
    const run = squads.runs(taskId)[0]!
    const before = run.works.length
    const work = await dispatch(id(2))
    expect(forward).toHaveBeenCalledTimes(1)
    const [peerId, fields] = forward.mock.calls[0]!
    expect(peerId).toBe(squads.runs(taskId)[0]!.squad.members.find((member) => member.id === id(2))!.nodeId)
    expect(fields).toMatchObject({
      squadRunId: run.id,
      memberId: id(2),
      ref: expect.stringMatching(new RegExp(`^squad:${run.id}:${id(2)}:[0-9a-f]{8}$`)),
      instruction: 'Do this part and report validation',
      capability: 'develop'
    })
    // The local queue stays untouched: no member conversation, no local work record.
    expect(localDispatch).not.toHaveBeenCalled()
    expect(squads.runs(taskId)[0]!.works).toHaveLength(before)
    // The initiator records its own copy under the SAME id it handed the executor (FR-05), so the
    // executor's result — which names the work by id — finds this record on the way back.
    const recorded = worksStore.list(run.id)
    expect(recorded).toHaveLength(1)
    const workId = fields.workId as string
    expect(workId).toBeTruthy()
    expect(recorded[0]!.id).toBe(workId)
    expect(work).toMatchObject({ id: workId, memberId: id(2), delivered: false })
    // The executor settles under that id; deliverResult on the initiator must find and update it.
    const settled = remoteWorks.deliverResult({
      workId, state: 'completed', result: 'done', error: null, git: null
    })
    expect(settled.id).toBe(workId)
    expect(settled.state).toBe('completed')
    expect(settled.result).toBe('done')
  })

  it('sends only the executor-declared repoPath and echoes it back (FR-03/FR-05/HC-02)', async () => {
    const run = squads.runs(taskId)[0]!
    const remotePath = '/remote/node/checkout/project'
    const members = run.squad.members.map((member) => member.id === id(2) ? { ...member, repoPath: remotePath } : member)
    await squads.update(run.squad.id, { ...run.squad, members })
    // A run carries its own squad snapshot; editing the squad updates the run when it starts.
    squadStore.patchRun(run.id, { squad: { ...run.squad, members } })
    const base = forward.getMockImplementation()!
    forward.mockImplementationOnce(async (peerId, fields) => ({ ...(await base(peerId, fields)), repoPath: remotePath }))
    const work = await dispatch(id(2))
    expect(forwarded[0]!.fields.repoPath).toBe(remotePath)
    expect(forwarded[0]!.fields.repoPath).not.toBe(taskService.get(taskId).repos[0])
    // The initiator keeps the executor's path so its one-shot branch fetch reads the right checkout.
    expect(worksStore.get(work.id).repoPath).toBe(remotePath)
  })

  it('reads the paired node\'s declared project paths over projects.list (FR-03/HC-02)', async () => {
    const peerId = squads.runs(taskId)[0]!.squad.members.find((member) => member.id === id(2))!.nodeId!
    const remoteProjects = ['/remote/node/app', '/remote/node/lib']
    const h = handlers(true, false, undefined, undefined, async () => remoteProjects)
    expect(await h['peers.projects']({ peerId }, { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} })).toEqual(remoteProjects)
    await expect(handlers(true)['peers.projects']({ peerId }, { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} })).rejects.toThrow(/通道不可用/)
  })

  it('declares explicitly added project paths alongside recent ones over projects.list (FR-03/HC-02)', async () => {
    const store = new PeerProjectStore(path.join(root, 'peer-projects.json'))
    await store.load()
    const h = handlers(true, false, undefined, undefined, undefined, undefined, undefined, undefined, store)
    const connection = { attached: new Set<string>(), watching: new Set<string>(), browsing: new Set<string>(), wiring: new Set<string>(), usageKinds: new Set<string>(), notify() {}, onClose: () => () => {} }
    expect(await h['peers.declaredProjects']({}, connection)).toEqual([])
    expect(await h['peers.setDeclaredProjects']({ paths: ['/remote/declared'] }, connection)).toEqual(['/remote/declared'])
    expect(await h['projects.list']({}, connection)).toContain('/remote/declared')
    expect(await h['peers.declaredProjects']({}, connection)).toEqual(['/remote/declared'])
    expect(await h['peers.setDeclaredProjects']({ paths: [] }, connection)).toEqual([])
  })

  it('reads the paired node\'s agent CLIs over system.environment (FR-03)', async () => {
    const peerId = squads.runs(taskId)[0]!.squad.members.find((member) => member.id === id(2))!.nodeId!
    const remoteEnvironment = { checks: [{ tool: 'claude', status: 'ok', version: '1.0', path: null, signedIn: null }], searchPath: [], checkedAt: 0 }
    const h = handlers(true, false, undefined, undefined, undefined, async () => Environment.parse(remoteEnvironment))
    expect(await h['peers.environment']({ peerId }, { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} })).toHaveProperty('checks')
    await expect(handlers(true)['peers.environment']({ peerId }, { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} })).rejects.toThrow(/通道不可用/)
  })

  it('forwards a retry under a fresh ref so the executor rebuilds its session (FR-06)', async () => {
    const dispatched = await dispatch(id(2))
    const work = worksStore.get(dispatched.id)
    remoteWorks.fail(work.id, { reason: 'refused', detail: '拒绝' })
    forward.mockClear()
    const retry = await handlers(true)['remoteWorks.retry'](
      { id: work.id },
      { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} }
    )
    expect(forward).toHaveBeenCalledTimes(1)
    const [peerId, fields] = forward.mock.calls[0]!
    expect(peerId).toBe(work.peerId)
    expect(fields.ref).toBe(retry.ref)
    expect(fields.ref).not.toBe(work.ref)
    expect(fields.agent).toBe(work.agent)
    // A retry runs in a fresh session but keeps the work id, so its result also finds this record.
    expect(fields.workId).toBe(retry.id)
    expect(() => remoteWorks.deliverResult({
      workId: retry.id, state: 'completed', result: 'retried', error: null, git: null
    })).not.toThrow()
  })

  it('blocks a replayed ref on the wire and records it in the audit (M-2/FR-10)', async () => {
    const peer = peerStore.list().find((item) => item.status === 'paired')!
    const connection = {
      peer: { peerId: peer.id, direction: 'initiator' as const, nodeId: peer.nodeId ?? 'node-b' },
      attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(),
      usageKinds: new Set(), notify() {}, onClose: () => () => {}
    }
    const guarded = handlers(true, true)
    const fields = {
      squadRunId: id(9), memberId: id(2), peerId: peer.id,
      ref: 'guard-r-1', instruction: 'do it', capability: 'develop' as const
    }
    // A declared, clean checkout so the dispatch's repo checks are not what this test is about.
    const repo = path.join(root, 'replay-repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const recent = vi.spyOn(projects, 'recent').mockReturnValue([repo])
    try {
      await expect(guarded['remoteWorks.dispatch'](fields, connection as never)).resolves.toMatchObject({ ref: 'guard-r-1' })
      // The same ref again is refused by the guard reading the real work store — not dead code.
      await expect(guarded['remoteWorks.dispatch'](fields, connection as never)).rejects.toMatchObject({ reason: 'replay-refused' })
      expect(auditStore.list({ kind: 'replay_refused', peerId: peer.id })).toHaveLength(1)
    } finally {
      recent.mockRestore()
    }
  })

  it('keeps a local member on the local path, forwarder never called', async () => {
    const run = squads.runs(taskId)[0]!
    const before = run.works.length
    const work = await dispatch(id(3))
    expect(forward).not.toHaveBeenCalled()
    expect(localDispatch).toHaveBeenCalledTimes(1)
    expect(squads.runs(taskId)[0]!.works).toHaveLength(before + 1)
    expect(work).toMatchObject({ id: squads.runs(taskId)[0]!.works.at(-1)!.id, memberId: id(3), state: 'queued' })
  })

  it('returns the forwarder\'s refusal to the leader instead of queueing locally', async () => {
    forward.mockRejectedValueOnce(new Rejection('not-paired', '该节点未配对，不能派发工作'))
    const run = squads.runs(taskId)[0]!
    const before = run.works.length
    await expect(dispatch(id(2))).rejects.toMatchObject({ reason: 'not-paired' })
    expect(localDispatch).not.toHaveBeenCalled()
    expect(squads.runs(taskId)[0]!.works).toHaveLength(before)
    expect(worksStore.list(run.id)).toHaveLength(0)
  })

  it('gives each dispatch to the same remote member its own ref and work (FR-03)', async () => {
    const first = await dispatch(id(2))
    const second = await dispatch(id(2))
    expect(second.id).not.toBe(first.id)
    const [firstPeer, firstFields] = forward.mock.calls[0]!
    const [secondPeer, secondFields] = forward.mock.calls[1]!
    expect(firstPeer).toBe(secondPeer)
    expect(secondFields.ref).not.toBe(firstFields.ref)
    expect(worksStore.list()).toHaveLength(2)
  })

  it('carries an initiator cancel to the executor before settling locally (FR-06)', async () => {
    const dispatched = await dispatch(id(2))
    const cancelPusher = vi.fn(async () => {})
    const cancelled = await handlers(true, false, cancelPusher)['remoteWorks.cancel'](
      { id: dispatched.id },
      { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} }
    )
    expect(cancelPusher).toHaveBeenCalledWith(worksStore.get(dispatched.id).peerId, dispatched.id)
    expect(cancelled.state).toBe('cancelled')
  })

  it('stays on the local path when no forwarder is wired, even for a remote member', async () => {
    // A node without a channel hub (feature off, or hub not assembled) must not lose the dispatch:
    // the local queue takes it, as before the reroute existed.
    const run = squads.runs(taskId)[0]!
    const before = run.works.length
    const work = await handlers(false)['squads.dispatch'](
      { id: leaderId(), memberId: id(2), instruction: 'Do this part and report validation', capability: 'develop' },
      { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} }
    )
    expect(forward).not.toHaveBeenCalled()
    expect(localDispatch).toHaveBeenCalledTimes(1)
    expect(squads.runs(taskId)[0]!.works).toHaveLength(before + 1)
    expect(work).toMatchObject({ memberId: id(2), state: 'queued' })
  })

  it('queues an offline dispatch instead of rejecting it (FR-06)', async () => {
    const peer = peerService.list()[0]!
    peerStore.update(peer.id, { nodeId: 'node-b', publicKeyFingerprint: 'fp' })
    remoteWorks.setReachable(peer.id, false)
    forward.mockRejectedValueOnce(new Rejection('offline', '节点通道不可用，工作已排队'))
    const work = await dispatch(id(2))
    expect(work.state).toBe('queued')
    expect(worksStore.get(work.id).state).toBe('queued')
  })

  it('handles approvals, forwarded questions and settings through the local RPCs (FR-04/D8②/FR-06)', async () => {
    const peer = peerService.list()[0]!
    peerStore.update(peer.id, { nodeId: 'node-b', publicKeyFingerprint: 'fp' })
    const waitStore = new RemoteWorkWaitStore(db)
    const settingsStore = new RemoteWorkSettingsStore(db)
    const promptAnswer = vi.fn(async () => {})
    const waitPusher = vi.fn(async (_workId: string, _state: string, _wait?: unknown) => {})
    const questionAnswerPusher = vi.fn(async () => {})
    const waits = new RemoteWorkWaitService(worksStore, auditStore, {
      now: () => now, store: waitStore, waitLimit: () => settingsStore.get().approvalWaitTimeoutMs,
      onChanged: (wait) => {
        if (wait.side === 'executor') {
          const state = wait.state === 'waiting' ? 'awaiting' : (wait.state === 'handled' && wait.forwardedAt != null ? 'forwarded' : 'running')
          void waitPusher(wait.workId, state, wait)
        }
      }
    })
    const onWaitUpdate = vi.fn(async (update: Parameters<NonNullable<CrossHostWaitHooks['onWaitUpdate']>>[0]) => {
      if (update.state === 'forwarded') waits.receiveForward(update.workId, update)
    })
    const hooks: CrossHostWaitHooks = { waits, settings: settingsStore, promptAnswer, waitPusher, questionAnswerPusher, onWaitUpdate }
    const h = handlers(true, false, undefined, hooks)
    const local = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
    const peerConnection: Connection = { ...local, peer: { peerId: peer.id, direction: 'executor', nodeId: 'node-b' } }
    const work = remoteWorks.dispatch({ squadRunId: id(9), memberId: id(2), peerId: peer.id, ref: 'r-wait', instruction: 'do it', capability: 'develop' })

    try {
      waits.enter(work.id, 'question', 'wait', { requestId: 'ask-1', title: 'Which branch?', detail: 'main?' })
      expect(await h['remoteWaits.list']({}, local)).toHaveLength(1)
      expect(waitPusher).toHaveBeenCalledWith(work.id, 'awaiting', expect.objectContaining({ requestId: 'ask-1' }))
      await h['remoteWaits.handle']({ workId: work.id, message: 'main' }, local)
      expect(promptAnswer).toHaveBeenCalledWith(work.id, { kind: 'question', decision: 'allow', message: 'main' })
      expect(worksStore.get(work.id).state).toBe('running')
      expect(auditStore.list({ kind: 'question_answered' })).toHaveLength(1)
      expect(auditStore.list({ kind: 'question_forwarded' })).toHaveLength(0)

      waits.enter(work.id, 'question', 'wait', { requestId: 'ask-2', title: 'Which env?', detail: 'prod?' })
      await h['remoteWaits.forward']({ workId: work.id }, local)
      expect(waitPusher).toHaveBeenCalledWith(work.id, 'forwarded', expect.objectContaining({ forwardedAt: now }))
      const update = { workId: work.id, state: 'forwarded' as const, kind: 'question' as const, requestId: 'ask-2', title: 'Which env?' }
      await h['remoteWorks.waiting'](update, peerConnection)
      expect(onWaitUpdate).toHaveBeenCalledWith(update, peerConnection)
      await h['remoteWaits.answer']({ workId: work.id, text: 'staging' }, local)
      expect(questionAnswerPusher).toHaveBeenCalledWith(peer.id, { workId: work.id, requestId: 'ask-2', text: 'staging' })

      expect((await h['remoteSettings.save']({ waitMode: 'autoConfirm' }, local)).waitMode).toBe('autoConfirm')
      expect((await h['remoteSettings.get']({}, local)).waitMode).toBe('autoConfirm')
      remoteWorks.markUnreachable(work.id)
      const stopped = await h['remoteWorks.stopWaiting']({ id: work.id }, local)
      expect(stopped.state).toBe('failed')
    } finally {
      waitStore.close()
      settingsStore.close()
    }
  })

  it('refuses a paired node touching another pairing\'s work (FR-07/FR-10)', async () => {
    const peer = peerService.list()[0]!
    peerStore.update(peer.id, { nodeId: 'node-b', publicKeyFingerprint: 'fp' })
    const other = peerService.add({ name: 'Other', target: 'dev@other', autoAccept: true })
    peerStore.update(other.id, { nodeId: 'node-c', publicKeyFingerprint: 'fp-c' })
    const h = handlers(true, false, undefined, { waits: new RemoteWorkWaitService(worksStore, auditStore) })
    const local = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
    const otherConnection: Connection = { ...local, peer: { peerId: other.id, direction: 'executor', nodeId: 'node-c' } }
    const work = remoteWorks.dispatch({ squadRunId: id(9), memberId: id(2), peerId: peer.id, ref: 'r-other-peer', instruction: 'do it', capability: 'develop' })

    expect(() => h['remoteWorks.deliverResult']({ workId: work.id, state: 'completed', result: 'forged', error: null, git: null }, otherConnection))
      .toThrow(/不属于此节点/)
    await expect(h['remoteWorks.waiting']({ workId: work.id, state: 'awaiting' }, otherConnection))
      .rejects.toMatchObject({ reason: 'not-allowed' })
    await expect(h['remoteWorks.cancel']({ id: work.id }, otherConnection))
      .rejects.toMatchObject({ reason: 'not-allowed' })
    expect(() => h['remoteWorks.query']({ ref: work.ref }, otherConnection))
      .toThrow(/不属于此节点/)
    expect(worksStore.get(work.id).state).toBe('running')
    // The list a paired node reads holds its own pairing's works only.
    expect((await h['remoteWorks.list']({}, otherConnection)).map((item) => item.id)).not.toContain(work.id)
    expect((await h['remoteWorks.list']({}, local)).map((item) => item.id)).toContain(work.id)
  })

  it('never lets a paired node confirm or refuse a pairing for this owner (FR-07)', async () => {
    const peer = peerService.list()[0]!
    const connection = {
      peer: { peerId: peer.id, direction: 'initiator' as const, nodeId: peer.nodeId ?? 'node-b' },
      attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(),
      usageKinds: new Set(), notify() {}, onClose: () => () => {}
    } as unknown as Connection
    const h = handlers(true)
    const reasonOf = (call: () => unknown) => {
      try { call() } catch (error) { return (error as Rejection).reason }
      return null
    }
    expect(reasonOf(() => h['peers.confirm']({ requestId: peer.id, nodeId: 'node-x', publicKeyFingerprint: 'fp-x' }, connection))).toBe('not-allowed')
    expect(reasonOf(() => h['peers.refuse']({ requestId: peer.id }, connection))).toBe('not-allowed')
  })

  it('does not queue a dispatch whose channel setup is the problem (FR-01/FR-06)', async () => {
    const run = squads.runs(taskId)[0]!
    forward.mockRejectedValueOnce(new Rejection('peer-bridge-missing', '对端未安装 Antumi 后端'))
    await expect(dispatch(id(2))).rejects.toMatchObject({ reason: 'peer-bridge-missing' })
    expect(worksStore.list(run.id)).toHaveLength(0)
  })

  it('keeps a widened permission refusal distinct from a plain refusal on retry (FR-06/FR-07)', async () => {
    const dispatched = await dispatch(id(2))
    remoteWorks.fail(dispatched.id, { reason: 'refused', detail: '拒绝' })
    forward.mockRejectedValueOnce(new Rejection('permission-widened', '这项工作要求的权限超过本机智能体的权限上限'))
    await expect(handlers(true)['remoteWorks.retry'](
      { id: dispatched.id },
      { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} }
    )).rejects.toMatchObject({ reason: 'permission-widened' })
    const retried = worksStore.list().find((work) => work.retryOf === dispatched.id)
    expect(retried?.state).toBe('failed')
    expect(retried?.error?.reason).toBe('permission-widened')
  })

  it('keeps the git facts the executor read before cancelling its local work (FR-05/FR-06)', async () => {
    const peer = peerService.list()[0]!
    const work = remoteWorks.dispatch({ squadRunId: id(9), memberId: id(2), peerId: peer.id, ref: 'r-cancel-git', instruction: 'do it', capability: 'develop' })
    const facts = { branch: 'antumi/r', head: 'abc', commits: 1, changes: 0, error: null }
    const stopByWork = vi.fn(async () => facts)
    const executor = { stopByWork } as unknown as RemoteWorkExecutorService
    const connection = {
      peer: { peerId: peer.id, direction: 'initiator' as const, nodeId: peer.nodeId ?? 'node-b' },
      attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(),
      usageKinds: new Set(), notify() {}, onClose: () => () => {}
    } as unknown as Connection
    const cancelled = await handlers(true, false, undefined, undefined, undefined, undefined, executor)['remoteWorks.cancel']({ id: work.id }, connection)
    expect(stopByWork).toHaveBeenCalledWith(work.id)
    expect(cancelled.state).toBe('cancelled')
    expect(cancelled.git).toEqual(facts)
  })

  it('only clears cross-host sync state once when a revoked peer is removed again (FR-09/MC-04)', async () => {
    const peer = peerService.list()[0]!
    const onPeerRemoved = vi.fn(async () => {})
    const h = handlers(true, false, undefined, undefined, undefined, undefined, undefined, onPeerRemoved)
    const local = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
    await h['peers.remove']({ id: peer.id }, local)
    expect(peerStore.get(peer.id).status).toBe('revoked')
    expect(onPeerRemoved).toHaveBeenCalledTimes(1)
    await h['peers.remove']({ id: peer.id }, local)
    expect(onPeerRemoved).toHaveBeenCalledTimes(1)
  })

  it('switches a stuck cross-host work model in place without opening a new task', async () => {
    const conversationId = leaderId()
    const workId = id(5)
    const peer = peerService.list()[0]!
    remoteWorks.dispatch({ workId, squadRunId: randomUUID(), memberId: id(2), peerId: peer.id, ref: 'squad:switch-model', instruction: 'Do the part', capability: 'develop' })
    const beginModelSwitch = vi.fn()
    const endModelSwitch = vi.fn()
    const resume = vi.fn(async () => {})
    const executor = {
      workIdForConversation: (cid: string) => cid === conversationId ? workId : null,
      beginModelSwitch, endModelSwitch, resume
    } as unknown as RemoteWorkExecutorService
    const interrupt = vi.spyOn(chats, 'interrupt').mockResolvedValue()
    const setOption = vi.spyOn(chats, 'setOption').mockResolvedValue()
    try {
      const h = handlers(true, false, undefined, undefined, undefined, undefined, executor)
      const local = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
      expect(h['conversations.remoteWork']({ id: conversationId }, local)).toBe(true)
      expect(h['conversations.remoteWork']({ id: id(7) }, local)).toBe(false)
      await expect(h['remoteWorks.switchModel']({ conversationId: id(7), model: 'm2' }, local)).rejects.toMatchObject({ reason: 'session-gone' })
      await h['remoteWorks.switchModel']({ conversationId, model: 'm2' }, local)
      expect(beginModelSwitch).toHaveBeenCalledWith(conversationId)
      expect(interrupt).toHaveBeenCalledWith(conversationId)
      expect(setOption).toHaveBeenCalledWith(conversationId, 'model', 'm2')
      expect(resume).toHaveBeenCalledWith(conversationId, expect.stringContaining('继续完成'))
      expect(endModelSwitch).toHaveBeenCalledWith(conversationId)
      expect(executor.workIdForConversation(conversationId)).toBe(workId)
    } finally {
      interrupt.mockRestore()
      setOption.mockRestore()
    }
  })

  it('refuses to switch the model of a settled cross-host work so its result cannot ride back twice', async () => {
    const conversationId = leaderId()
    const workId = id(5)
    const peer = peerService.list()[0]!
    remoteWorks.dispatch({ workId, squadRunId: randomUUID(), memberId: id(2), peerId: peer.id, ref: 'squad:switch-settled', instruction: 'Do the part', capability: 'develop' })
    remoteWorks.deliverResult({ workId, state: 'completed', result: 'done', error: null, git: null })
    const beginModelSwitch = vi.fn()
    const executor = {
      workIdForConversation: (cid: string) => cid === conversationId ? workId : null,
      beginModelSwitch, endModelSwitch: vi.fn(), resume: vi.fn(async () => {})
    } as unknown as RemoteWorkExecutorService
    const h = handlers(true, false, undefined, undefined, undefined, undefined, executor)
    const local = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
    await expect(h['remoteWorks.switchModel']({ conversationId, model: 'm2' }, local)).rejects.toMatchObject({ reason: 'work-settled' })
    expect(beginModelSwitch).not.toHaveBeenCalled()
  })

  it('records the audit when the recovery after a failed model switch fails too', async () => {
    const conversationId = leaderId()
    const workId = id(5)
    const peer = peerService.list()[0]!
    remoteWorks.dispatch({ workId, squadRunId: randomUUID(), memberId: id(2), peerId: peer.id, ref: 'squad:switch-recovery', instruction: 'Do the part', capability: 'develop' })
    const resume = vi.fn(async () => { throw new Error('session gone for good') })
    const executor = {
      workIdForConversation: (cid: string) => cid === conversationId ? workId : null,
      beginModelSwitch: vi.fn(), endModelSwitch: vi.fn(), resume
    } as unknown as RemoteWorkExecutorService
    const interrupt = vi.spyOn(chats, 'interrupt').mockResolvedValue()
    const setOption = vi.spyOn(chats, 'setOption').mockRejectedValue(new Error('provider unreachable'))
    try {
      const h = handlers(true, false, undefined, undefined, undefined, undefined, executor)
      const local = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
      await expect(h['remoteWorks.switchModel']({ conversationId, model: 'm2' }, local)).rejects.toThrow('provider unreachable')
      expect(resume).toHaveBeenCalledWith(conversationId, expect.stringContaining('模型切换未成功'))
      const event = auditStore.list({ kind: 'remote_work_failed' }).find((entry) => (entry.data as { reason?: string }).reason === 'model-switch-recovery')
      expect(event).toMatchObject({ peerId: peer.id, data: { workId, reason: 'model-switch-recovery', detail: 'session gone for good' } })
    } finally {
      interrupt.mockRestore()
      setOption.mockRestore()
    }
  })

  it('declares a Git URL plus working directory without sending the URL to paired nodes (FR-03/HC-02)', async () => {
    const store = new PeerProjectStore(path.join(root, 'peer-repos.json'))
    await store.load()
    const cloned: Array<{ repoUrl: string; path: string }> = []
    const h = handlers(true, false, undefined, undefined, undefined, undefined, undefined, undefined, store, async (repo) => {
      cloned.push(repo)
      mkdirSync(repo.path, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: repo.path })
    })
    const connection = { attached: new Set<string>(), watching: new Set<string>(), browsing: new Set<string>(), wiring: new Set<string>(), usageKinds: new Set<string>(), notify() {}, onClose: () => () => {} }
    const workDir = path.join(root, 'auto-clone')
    await expect(h['peers.addDeclaredRepo']({ repoUrl: 'https://user:secret@example.com/org/repo.git', path: workDir }, connection))
      .rejects.toMatchObject({ reason: 'invalid-repo-url' })
    await expect(h['peers.addDeclaredRepo']({ repoUrl: 'git@host:org/repo.git', path: 'relative/dir' }, connection))
      .rejects.toMatchObject({ reason: 'invalid-work-dir' })
    const repos = await h['peers.addDeclaredRepo']({ repoUrl: 'git@host:org/repo.git', path: workDir }, connection)
    expect(repos).toEqual([{ repoUrl: 'git@host:org/repo.git', path: workDir, ready: true }])
    expect(cloned).toEqual([{ repoUrl: 'git@host:org/repo.git', path: workDir }])
    expect(await h['projects.list']({}, connection)).toContain(workDir)
    expect(await h['projects.list']({}, connection)).not.toContain('git@host:org/repo.git')
    expect(await h['peers.removeDeclaredRepo']({ path: workDir }, connection)).toEqual([])
    expect(await h['projects.list']({}, connection)).not.toContain(workDir)
  })

  it('clones a Git-backed declaration on first dispatch and refuses without leaking its path', async () => {
    const store = new PeerProjectStore(path.join(root, 'peer-repos.json'))
    await store.load()
    const workDir = path.join(root, 'dispatch-clone')
    await store.addRepo({ repoUrl: 'git@host:org/repo.git', path: workDir })
    let shouldFail = false
    const clone = vi.fn(async (repo: { repoUrl: string; path: string }) => {
      if (shouldFail) throw new Error(`fatal: could not read from ${repo.repoUrl}`)
      mkdirSync(repo.path, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: repo.path })
    })
    const h = handlers(true, false, undefined, undefined, undefined, undefined, undefined, undefined, store, clone)
    const peer = peerService.list()[0]!
    const connection = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
    const fields = { squadRunId: id(1), memberId: id(2), peerId: peer.id, ref: 'clone-r-1', instruction: 'go', capability: 'develop' as const, repoPath: workDir }
    await expect(h['remoteWorks.dispatch'](fields, connection)).resolves.toMatchObject({ ref: 'clone-r-1', state: 'running' })
    expect(clone).toHaveBeenCalledTimes(1)
    shouldFail = true
    const other = path.join(root, 'dispatch-clone-fail')
    await store.addRepo({ repoUrl: 'git@host:org/fail.git', path: other })
    await expect(h['remoteWorks.dispatch']({ ...fields, ref: 'clone-r-2', repoPath: other }, connection))
      .rejects.toMatchObject({ reason: 'project-missing' })
  })

  it('does not declare a recent directory that is not a Git checkout (FR-03/HC-02)', async () => {
    const empty = path.join(root, 'recent-empty')
    const repo = path.join(root, 'recent-git')
    mkdirSync(empty, { recursive: true })
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const recent = vi.spyOn(projects, 'recent').mockReturnValue([empty, repo])
    try {
      const h = handlers(true)
      const connection = { attached: new Set<string>(), watching: new Set<string>(), browsing: new Set<string>(), wiring: new Set<string>(), usageKinds: new Set<string>(), notify() {}, onClose: () => () => {} }
      const listed = await h['projects.list']({}, connection)
      expect(listed).toContain(repo)
      expect(listed).not.toContain(empty)
    } finally {
      recent.mockRestore()
    }
  })

  it('derives and clones a Git URL under the pre-authorized work root on prepareRepo (方案 A)', async () => {
    const store = new PeerProjectStore(path.join(root, 'work-root.json'))
    await store.load()
    const cloned: Array<{ repoUrl: string; path: string }> = []
    const clone = vi.fn(async (repo: { repoUrl: string; path: string }) => {
      cloned.push(repo)
      mkdirSync(repo.path, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: repo.path })
    })
    const h = handlers(true, false, undefined, undefined, undefined, undefined, undefined, undefined, store, clone)
    const peer = peerService.list()[0]!
    const connection = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
    const workRoot = path.join(root, 'TeamWork')

    // Without an authorized root, nothing may be cloned.
    await expect(h['remoteWorks.prepareRepo']({ peerId: peer.id, repoUrl: 'https://example.com/org/repo.git' }, connection))
      .rejects.toMatchObject({ reason: 'work-root-missing' })

    await h['peers.setWorkRoot']({ workRoot, allowedRepoUrls: ['https://example.com/org/repo.git', 'https://example.com/org/other2.git'] }, connection)
    await expect(h['remoteWorks.prepareRepo']({ peerId: peer.id, repoUrl: 'https://example.com/org/other.git' }, connection))
      .rejects.toMatchObject({ reason: 'repo-url-not-allowed' })
    await expect(h['remoteWorks.prepareRepo']({ peerId: peer.id, repoUrl: 'file:///C:/repo' }, connection))
      .rejects.toMatchObject({ reason: 'invalid-repo-url' })
    await expect(h['remoteWorks.prepareRepo']({ peerId: peer.id, repoUrl: 'https://example.com/org/repo.git', repoDir: '../escape' }, connection))
      .rejects.toMatchObject({ reason: 'invalid-repo-dir' })

    const derived = await h['remoteWorks.prepareRepo']({ peerId: peer.id, repoUrl: 'https://example.com/org/repo.git', repoDir: 'team/repo' }, connection)
    expect(derived).toBe(path.join(workRoot, 'team', 'repo'))
    expect(cloned).toEqual([{ repoUrl: 'https://example.com/org/repo.git', path: derived }])
    expect(await h['projects.list']({}, connection)).toContain(derived)
    // Reusing the same directory for a different URL is refused.
    await expect(h['remoteWorks.prepareRepo']({ peerId: peer.id, repoUrl: 'https://example.com/org/other2.git', repoDir: 'team/repo' }, connection))
      .rejects.toMatchObject({ reason: 'repo-url-conflict' })
    // A second call is idempotent: already a checkout, so no second clone.
    expect(await h['remoteWorks.prepareRepo']({ peerId: peer.id, repoUrl: 'https://example.com/org/repo.git', repoDir: 'team/repo' }, connection)).toBe(derived)
    expect(clone).toHaveBeenCalledTimes(1)
  })

  it('prepares a Git URL automatically on dispatch and echoes its derived path back (方案 A)', async () => {
    const store = new PeerProjectStore(path.join(root, 'dispatch-prepare.json'))
    await store.load()
    const workRoot = path.join(root, 'DispatchWork')
    await store.setWorkRoot(workRoot, [])
    const clone = vi.fn(async (repo: { repoUrl: string; path: string }) => {
      mkdirSync(repo.path, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: repo.path })
    })
    const h = handlers(true, false, undefined, undefined, undefined, undefined, undefined, undefined, store, clone)
    const peer = peerService.list()[0]!
    const connection = { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {} } as unknown as Connection
    const fields = {
      squadRunId: id(1), memberId: id(2), peerId: peer.id, ref: 'prepare-dispatch-1',
      instruction: 'go', capability: 'develop' as const,
      repoUrl: 'git@host:org/project.git'
    }
    const work = await h['remoteWorks.dispatch'](fields, connection)
    const derived = path.join(workRoot, 'project')
    expect(work.repoPath).toBe(derived)
    expect(clone).toHaveBeenCalledWith({ repoUrl: 'git@host:org/project.git', path: derived })
    expect(await h['projects.list']({}, connection)).toContain(derived)
  })
})