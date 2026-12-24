import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncedTeam } from '@antumi/protocol'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { fakeChatDaemon, forgetTestChats } from './fake-chat-agent'
import { PeerAuditStore } from './peer-audit-store'
import { PeerConnectionGuard } from './peer-connection-guard'
import { PeerService } from './peer-service'
import { PeerStore } from './peer-store'
import { ProjectRegistry } from './project-registry'
import { RemoteConfigPermissionStore } from './remote-config-permission-store'
import { SourceService } from './source-service'
import { createRpcHandlers } from './rpc-handlers'
import type { Connection } from './rpc-server'
import { SquadService } from './squad-service'
import { SquadStore } from './squad-store'
import { SyncedTeamStore } from './synced-team-store'
import { TeamSyncService } from './team-sync-service'
import { teamSyncCleanupTargets } from './team-sync-push'
import { TaskService } from './task-service'
import { TaskStore } from './task-store'
import { WorktreeService } from './worktree-service'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

function connection(peer?: { peerId: string; nodeId: string; direction: 'initiator' | 'executor' }): Connection {
  return { attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(), notify() {}, onClose: () => () => {}, peer }
}

describe('synced team copy lifecycle (FR-09/MC-04)', () => {
  let root: string
  let now: number
  let tasks: TaskStore
  let chatsStore: ConversationStore
  let projects: ProjectRegistry
  let taskService: TaskService
  let chats: ConversationService
  let worktrees: WorktreeService
  let sources: SourceService
  let attachments: AttachmentStore
  let peers: PeerStore
  let peerService: PeerService
  let audit: PeerAuditStore
  let teams: SyncedTeamStore
  let permissions: RemoteConfigPermissionStore
  let teamSync: TeamSyncService
  let guard: PeerConnectionGuard
  let onPeerRemoved: ReturnType<typeof vi.fn<(peerId: string, nodeId: string | null) => Promise<void>>>
  let onOwnerRoleSync: ReturnType<typeof vi.fn<(fields: { squadId: string; memberId: string; role: string }, peerId: string) => void>>
  const daemon = fakeChatDaemon()

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-team-lifecycle-')))
    const file = path.join(root, 'antumi.db')
    now = 1_700_000_000_000
    mkdirSync(path.join(root, 'attachments'), { recursive: true })
    tasks = new TaskStore(file)
    chatsStore = new ConversationStore(file)
    projects = new ProjectRegistry(file)
    attachments = new AttachmentStore(path.join(root, 'attachments'))
    daemon.reply = () => {}
    daemon.deliver = () => {}
    chats = new ConversationService(chatsStore, daemon, path.join(root, 'sessions'), () => {}, projects, attachments)
    taskService = new TaskService(tasks, projects, path.join(root, 'worktrees'), () => {}, attachments, chats)
    worktrees = new WorktreeService(path.join(root, 'worktrees'), taskService, () => {})
    sources = new SourceService([], undefined!, undefined!, undefined!, taskService, tasks, attachments, undefined!)
    peers = new PeerStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    teams = new SyncedTeamStore(file, () => now)
    permissions = new RemoteConfigPermissionStore(file, () => now)
    peerService = new PeerService(peers, audit, () => now)
    teamSync = new TeamSyncService(teams, permissions, audit, { now: () => now })
    guard = new PeerConnectionGuard(peers, audit, { now: () => now })
    onPeerRemoved = vi.fn(async () => {})
    onOwnerRoleSync = vi.fn(() => {})
  })

  afterEach(() => {
    forgetTestChats(chats)
    tasks.close()
    chatsStore.close()
    projects.close()
    peers.close()
    audit.close()
    teams.close()
    permissions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const handlers = (squads?: SquadService, onRemoteEditChanged?: (memberId: string) => void) => createRpcHandlers(
    taskService, chats, projects, undefined!, undefined!, undefined!, sources, { store: attachments, uploads: undefined! }, undefined!, worktrees,
    undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
    undefined, squads, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, peerService,
    undefined, teamSync, undefined, undefined, undefined, guard,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, onPeerRemoved,
    undefined, onOwnerRoleSync, undefined, undefined, onRemoteEditChanged
  )

  const team = (fields: Partial<SyncedTeam> = {}): SyncedTeam => SyncedTeam.parse({
    id: id(1), name: 'Delivery', description: '', instructions: '',
    members: [
      { id: id(2), name: 'Lead', agent: 'claude', capability: 'readOnly', nodeId: null },
      { id: id(3), name: 'Build', agent: 'claude', capability: 'develop', nodeId: id(8) }
    ],
    leaderId: id(2), originPeerId: id(4), version: 3, syncedAt: 0, ...fields
  })

  it('names exactly the peers that stopped participating (MC-04)', () => {
    expect(teamSyncCleanupTargets([id(8), id(9), id(9)], [id(8)])).toEqual([id(9)])
    expect(teamSyncCleanupTargets([id(8)], [])).toEqual([id(8)])
    expect(teamSyncCleanupTargets([], [id(8)])).toEqual([])
  })

  it('drops a copy when the origin peer orders cleanup, and refuses another peer', () => {
    const live = peerService.add({ name: 'Origin', target: 'dev@origin', autoAccept: false })
    peerService.confirm({ requestId: live.id, nodeId: id(4), publicKeyFingerprint: 'fp-origin' })
    const other = peerService.add({ name: 'Other', target: 'dev@other', autoAccept: false })
    peerService.confirm({ requestId: other.id, nodeId: id(5), publicKeyFingerprint: 'fp-other' })
    teamSync.push(team())

    const h = handlers()
    expect(() => h['teamSync.remove']({ squadId: id(1), version: 3 }, connection({ peerId: other.id, nodeId: id(5), direction: 'initiator' }))).toThrow(/不属于此节点/)
    expect(teamSync.get(id(1))).not.toBeNull()

    expect(h['teamSync.remove']({ squadId: id(1), version: 3 }, connection({ peerId: live.id, nodeId: id(4), direction: 'initiator' }))).toEqual({ ok: true })
    expect(teamSync.get(id(1))).toBeNull()
    expect(audit.list({ kind: 'synced_team_removed', peerId: live.id })).toHaveLength(1)
  })

  it('accepts teamSync.push only from the node named as originPeerId (FR-09)', async () => {
    const origin = peerService.add({ name: 'Origin', target: 'dev@origin', autoAccept: false })
    peerService.confirm({ requestId: origin.id, nodeId: id(4), publicKeyFingerprint: 'fp-origin' })
    const other = peerService.add({ name: 'Other', target: 'dev@other', autoAccept: false })
    peerService.confirm({ requestId: other.id, nodeId: id(5), publicKeyFingerprint: 'fp-other' })
    const h = handlers()
    expect(() => h['teamSync.push'](team(), connection({ peerId: other.id, nodeId: id(5), direction: 'initiator' }))).toThrow(/不属于此节点/)
    expect(teamSync.get(id(1))).toBeNull()
    const copy = await h['teamSync.push'](team(), connection({ peerId: origin.id, nodeId: id(4), direction: 'initiator' }))
    expect(copy.team.id).toBe(id(1))
  })

  it('accepts the owner role/SOP sync over a peer channel from either side (FR-09/D7)', () => {
    const origin = peerService.add({ name: 'Origin', target: 'dev@origin', autoAccept: false })
    peerService.confirm({ requestId: origin.id, nodeId: id(4), publicKeyFingerprint: 'fp-origin' })
    const h = handlers()
    const fields = { squadId: id(1), memberId: id(3), role: 'owner role and SOP' }
    // A local connection is not a cross-host channel; the whitelist is symmetric (FR-07), so the
    // role sync rides in either direction over a paired channel.
    expect(() => h['teamSync.ownerRoleSync'](fields, connection())).toThrow(/不属于跨机通道/)
    expect(onOwnerRoleSync).not.toHaveBeenCalled()
    expect(h['teamSync.ownerRoleSync'](fields, connection({ peerId: origin.id, nodeId: id(4), direction: 'initiator' }))).toEqual({ ok: true })
    expect(h['teamSync.ownerRoleSync'](fields, connection({ peerId: origin.id, nodeId: id(4), direction: 'executor' }))).toEqual({ ok: true })
    expect(onOwnerRoleSync).toHaveBeenCalledWith(fields, origin.id)
  })

  it('sets the per-member remote-edit switch and repushes the team (FR-09/D7)', async () => {
    const peer = peerService.add({ name: 'Executor', target: 'dev@exec', autoAccept: false })
    peerService.confirm({ requestId: peer.id, nodeId: id(4), publicKeyFingerprint: 'fp-exec' })
    const squadStore = new SquadStore(path.join(root, 'antumi.db'))
    const squads = new SquadService(squadStore, taskService, chats, { squad: () => {}, run: () => {} })
    await squads.create({
      name: 'Delivery', leaderId: id(2), instructions: '',
      members: [
        { id: id(2), name: 'Lead', agent: 'claude', capability: 'readOnly', role: 'coordinate' },
        { id: id(3), name: 'Build', agent: 'claude', capability: 'develop', role: 'implement', nodeId: peer.id }
      ]
    })
    const changed = vi.fn<(memberId: string) => void>()
    const h = handlers(squads, changed)
    expect(h['teamSync.permissions']({}, connection())).toEqual([])
    expect(() => h['teamSync.setRemoteEdit']({ memberId: id(3), peerId: id(9), agentId: null, allow: false }, connection({ peerId: peer.id, nodeId: id(4), direction: 'initiator' }))).toThrow(/不在此节点的团队中/)
    expect(h['teamSync.setRemoteEdit']({ memberId: id(3), peerId: peer.id, agentId: null, allow: false }, connection({ peerId: peer.id, nodeId: id(4), direction: 'initiator' }))).toEqual({ ok: true })
    expect(teamSync.canEditRemote(id(3))).toBe(false)
    expect(h['teamSync.permissions']({}, connection())).toEqual([expect.objectContaining({ memberId: id(3), peerId: peer.id, allowRemoteEdit: false })])
    expect(changed).toHaveBeenCalledWith(id(3))
    expect(audit.list({ kind: 'remote_config_edit', peerId: peer.id })).toHaveLength(1)
    await squads.close()
  })

  it('cleans copies before revoking a pairing (MC-04)', async () => {
    const peer = peerService.add({ name: 'Origin', target: 'dev@origin', autoAccept: false })
    peerService.confirm({ requestId: peer.id, nodeId: id(4), publicKeyFingerprint: 'fp-origin' })
    const h = handlers()
    await h['peers.remove']({ id: peer.id }, connection({ peerId: peer.id, nodeId: id(4), direction: 'initiator' }))
    expect(onPeerRemoved).toHaveBeenCalledWith(peer.id, id(4))
    expect(peers.get(peer.id).status).toBe('revoked')
  })
})
